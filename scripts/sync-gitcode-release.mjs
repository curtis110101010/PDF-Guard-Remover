import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const DEFAULT_OWNER = "curtis110101010";
const DEFAULT_REPO = "pdf-guard-remover-released";
const DEFAULT_CHUNK_SIZE_BYTES = 48 * 1024 * 1024; // 48 MiB (< 100 MB GitCode single-file push limit)

function walkFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

export function discoverArtifacts(artifactsDir) {
  const allFiles = walkFiles(artifactsDir);
  const targets = {};
  const releaseAssets = [];
  const seenAssetNames = new Set();

  const addReleaseAsset = (filePath) => {
    const name = path.basename(filePath);
    if (seenAssetNames.has(name)) return;
    seenAssetNames.add(name);
    releaseAssets.push(filePath);
  };

  for (const filePath of allFiles) {
    const name = path.basename(filePath);
    const lower = name.toLowerCase();
    if (lower.endsWith(".blockmap") || lower.endsWith(".yml") || lower.endsWith(".yaml")) {
      continue;
    }

    if (lower.endsWith("-x64.exe")) {
      targets["win32-x64"] = filePath;
      addReleaseAsset(filePath);
    } else if (lower.endsWith("-ia32.exe")) {
      targets["win32-ia32"] = filePath;
      addReleaseAsset(filePath);
    } else if (lower.endsWith("-arm64.dmg")) {
      targets["darwin-arm64"] = filePath;
      addReleaseAsset(filePath);
    } else if (lower.endsWith("-x64.dmg")) {
      targets["darwin-x64"] = filePath;
      addReleaseAsset(filePath);
    } else if (lower.endsWith("-arm64.zip") || lower.endsWith("-x64.zip")) {
      addReleaseAsset(filePath);
    }
  }

  return { targets, releaseAssets };
}

export function splitFileIntoChunks(sourceFile, targetKey, outputRootDir, chunkSize = DEFAULT_CHUNK_SIZE_BYTES) {
  const filename = path.basename(sourceFile);
  const stat = fs.statSync(sourceFile);
  const totalSize = stat.size;
  const targetDir = path.join(outputRootDir, "packages", targetKey);
  fs.mkdirSync(targetDir, { recursive: true });

  const fullHash = crypto.createHash("sha256");
  const chunks = [];
  const fd = fs.openSync(sourceFile, "r");
  const buffer = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, totalSize)));

  try {
    let offset = 0;
    let index = 0;
    while (offset < totalSize) {
      const toRead = Math.min(chunkSize, totalSize - offset);
      let readTotal = 0;
      while (readTotal < toRead) {
        const bytesRead = fs.readSync(fd, buffer, readTotal, toRead - readTotal, offset + readTotal);
        if (bytesRead <= 0) break;
        readTotal += bytesRead;
      }
      if (readTotal <= 0) break;

      const slice = buffer.subarray(0, readTotal);
      fullHash.update(slice);
      const chunkHash = crypto.createHash("sha256").update(slice).digest("hex");
      const partName = `${filename}.part${String(index).padStart(3, "0")}`;
      const partPath = path.join(targetDir, partName);
      fs.writeFileSync(partPath, slice);

      chunks.push({
        path: `packages/${targetKey}/${partName}`,
        size: readTotal,
        sha256: chunkHash,
      });

      offset += readTotal;
      index += 1;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    filename,
    size: totalSize,
    sha256: fullHash.digest("hex"),
    chunkSize,
    chunks,
  };
}

function resolveReleaseNotes(version) {
  const envNotes = (process.env.RELEASE_NOTES || "").trim();
  if (envNotes) {
    try {
      const parsed = JSON.parse(envNotes);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean).slice(0, 30);
      }
    } catch {
      return envNotes.split(/\r?\n/).map((line) => line.replace(/^[-*•\d.]+\s*/, "").trim()).filter(Boolean).slice(0, 30);
    }
  }

  const localUpdateJson = path.join(ROOT_DIR, "update.json");
  if (fs.existsSync(localUpdateJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localUpdateJson, "utf8"));
      if (String(parsed.version || "").replace(/^v/i, "") === version && Array.isArray(parsed.releaseNotes)) {
        const notes = parsed.releaseNotes.map((item) => String(item).trim()).filter(Boolean);
        if (notes.length) return notes;
      }
    } catch {}
  }

  try {
    const prevTag = execFileSync("git", ["describe", "--tags", "--abbrev=0", "HEAD^"], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const logRange = prevTag ? `${prevTag}..HEAD` : "-n 10";
    const logs = execFileSync("git", ["log", logRange, "--pretty=format:%s"], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const notes = logs
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^merge\s/i.test(line) && !/^chore\b/i.test(line) && !/^ci\b/i.test(line))
      .slice(0, 15);
    if (notes.length) return notes;
  } catch {}

  return [`发布 v${version} 版本更新`];
}

function formatTodayUtc8() {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function formatSizeMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildSyncBundle({
  artifactsDir,
  stagingDir,
  owner = DEFAULT_OWNER,
  repo = DEFAULT_REPO,
  tag,
  version,
  publishedAt = formatTodayUtc8(),
  releaseNotes,
  chunkSize = DEFAULT_CHUNK_SIZE_BYTES,
}) {
  const cleanVersion = String(version || tag || "").replace(/^v/i, "");
  const effectiveTag = tag || `v${cleanVersion}`;
  const notes = Array.isArray(releaseNotes) && releaseNotes.length ? releaseNotes : resolveReleaseNotes(cleanVersion);
  const { targets: discoveredTargets, releaseAssets } = discoverArtifacts(artifactsDir);

  if (Object.keys(discoveredTargets).length === 0) {
    throw new Error(`No installer artifacts found under ${artifactsDir}`);
  }

  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const manifestTargets = {};
  for (const [targetKey, sourceFile] of Object.entries(discoveredTargets)) {
    console.log(`[chunk] Splitting ${targetKey}: ${path.basename(sourceFile)} (${formatSizeMB(fs.statSync(sourceFile).size)})`);
    const chunked = splitFileIntoChunks(sourceFile, targetKey, stagingDir, chunkSize);
    manifestTargets[targetKey] = {
      ...chunked,
      directUrl: `https://gitcode.com/${owner}/${repo}/releases/download/${encodeURIComponent(effectiveTag)}/${encodeURIComponent(chunked.filename)}`,
      releaseDownloadUrl: `https://gitcode.com/${owner}/${repo}/releases/tag/${encodeURIComponent(effectiveTag)}`,
    };
  }

  const updateJson = {
    version: cleanVersion,
    tag: effectiveTag,
    publishedAt,
    releaseNotes: notes,
  };

  const manifest = {
    schemaVersion: 1,
    version: cleanVersion,
    tag: effectiveTag,
    publishedAt,
    releaseNotes: notes,
    repo: `${owner}/${repo}`,
    rawBaseUrl: `https://raw.gitcode.com/${owner}/${repo}/raw/main`,
    targets: manifestTargets,
  };

  const targetRows = Object.entries(manifestTargets)
    .map(([key, info]) => `| \`${key}\` | \`${info.filename}\` | ${formatSizeMB(info.size)} | ${info.chunks.length} | \`${info.sha256}\` |`)
    .join("\n");

  const readme = [
    `# PDF Guard Remover 发布仓库 (${effectiveTag})`,
    "",
    `本仓库用于托管 **PDF Guard Remover** 最新版本的安装包分片与更新清单，供桌面客户端内置自动更新使用；完整单文件安装包同步发布在 [Releases 页面](https://gitcode.com/${owner}/${repo}/releases)。`,
    "",
    `- 最新版本：\`${effectiveTag}\``,
    `- 发布日期：${publishedAt}`,
    "",
    "## 更新说明",
    "",
    ...notes.map((line) => `- ${line}`),
    "",
    "## 当前同步安装包校验信息",
    "",
    "| 平台架构 | 文件名 | 大小 | 分片数 | SHA-256 |",
    "| --- | --- | --- | --- | --- |",
    targetRows,
    "",
  ].join("\n");

  fs.writeFileSync(path.join(stagingDir, "update.json"), `${JSON.stringify(updateJson, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(stagingDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(stagingDir, "README.md"), readme, "utf8");

  return {
    version: cleanVersion,
    tag: effectiveTag,
    publishedAt,
    releaseNotes: notes,
    manifest,
    updateJson,
    readme,
    releaseAssets,
  };
}

function createGitAuthEnv(token, workRoot) {
  const askpassPath = path.join(workRoot, "git-askpass.sh");
  fs.writeFileSync(
    askpassPath,
    `#!/bin/sh\ncase "$1" in\n  *Username*) echo "oauth2" ;;\n  *) printf '%s\\n' "$GITCODE_TOKEN_VALUE" ;;\nesac\n`,
    { mode: 0o700 },
  );
  return {
    ...process.env,
    GIT_ASKPASS: askpassPath,
    GIT_TERMINAL_PROMPT: "0",
    GITCODE_TOKEN_VALUE: token,
  };
}

function runGit(cwd, args, env) {
  const result = spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    const stdout = (result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${result.status}): ${stderr || stdout}`);
  }
  return (result.stdout || "").trim();
}

function pushToGitCodeRepo({ stagingDir, metadataOnlyDir, owner, repo, tag, token, workRoot }) {
  const remoteUrl = `https://gitcode.com/${owner}/${repo}.git`;
  const gitEnv = createGitAuthEnv(token, workRoot);

  // 1. Push lightweight metadata-only commit for the release tag so historical tags
  //    never pin old ~600MB chunk blobs in Git object storage.
  fs.mkdirSync(metadataOnlyDir, { recursive: true });
  for (const metaFile of ["README.md", "update.json", "manifest.json"]) {
    fs.copyFileSync(path.join(stagingDir, metaFile), path.join(metadataOnlyDir, metaFile));
  }
  runGit(metadataOnlyDir, ["init", "-b", "release-tags"], gitEnv);
  runGit(metadataOnlyDir, ["config", "user.name", "github-actions[bot]"], gitEnv);
  runGit(metadataOnlyDir, ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], gitEnv);
  runGit(metadataOnlyDir, ["add", "-A"], gitEnv);
  runGit(metadataOnlyDir, ["commit", "-m", `release metadata: ${tag}`], gitEnv);
  const tagCommitSha = runGit(metadataOnlyDir, ["rev-parse", "HEAD"], gitEnv);
  runGit(metadataOnlyDir, ["tag", "-f", tag], gitEnv);
  runGit(metadataOnlyDir, ["remote", "add", "origin", remoteUrl], gitEnv);
  runGit(metadataOnlyDir, ["push", "--force", "origin", `refs/tags/${tag}`], gitEnv);
  console.log(`[gitcode] Pushed lightweight tag ${tag} (${tagCommitSha.slice(0, 8)})`);

  // 2. Force-push single orphan commit on main containing latest chunked installers.
  runGit(stagingDir, ["init", "-b", "main"], gitEnv);
  runGit(stagingDir, ["config", "user.name", "github-actions[bot]"], gitEnv);
  runGit(stagingDir, ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], gitEnv);
  runGit(stagingDir, ["config", "http.postBuffer", "524288000"], gitEnv);
  runGit(stagingDir, ["add", "-A"], gitEnv);
  runGit(stagingDir, ["commit", "-m", `release: ${tag}`], gitEnv);
  runGit(stagingDir, ["remote", "add", "origin", remoteUrl], gitEnv);
  runGit(stagingDir, ["push", "--force", "origin", "HEAD:refs/heads/main"], gitEnv);
  console.log(`[gitcode] Force-pushed latest installers to ${owner}/${repo} main`);

  return tagCommitSha;
}

async function gitcodeApiJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, ok: response.ok, data, text };
}

export async function publishGitCodeRelease({
  owner,
  repo,
  tag,
  tagCommitSha,
  releaseNotes,
  releaseAssets,
  token,
  apiRoot = "https://api.gitcode.com/api/v5",
}) {
  const apiBase = `${apiRoot.replace(/\/+$/, "")}/repos/${owner}/${repo}`;
  const bodyMarkdown = [
    `## PDF Guard Remover ${tag}`,
    "",
    ...releaseNotes.map((line) => `- ${line}`),
  ].join("\n");

  const existing = await gitcodeApiJson(
    `${apiBase}/releases/tags/${encodeURIComponent(tag)}?access_token=${encodeURIComponent(token)}`,
    { headers: { Accept: "application/json" } },
  );

  let existingAssets = [];
  if (!existing.ok) {
    const created = await gitcodeApiJson(
      `${apiBase}/releases?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          tag_name: tag,
          name: tag,
          body: bodyMarkdown,
          target_commitish: tagCommitSha,
          prerelease: false,
          draft: false,
        }),
      },
    );
    if (!created.ok) {
      throw new Error(`Create GitCode release failed (HTTP ${created.status}): ${JSON.stringify(created.data)}`);
    }
    console.log(`[gitcode-release] Created release ${tag}`);
  } else {
    existingAssets = Array.isArray(existing.data?.assets) ? existing.data.assets : [];
    console.log(`[gitcode-release] Release ${tag} already exists (${existingAssets.length} existing assets), syncing assets`);
  }

  let uploadedCount = 0;
  for (const assetPath of releaseAssets) {
    const fileName = path.basename(assetPath);
    const stat = fs.statSync(assetPath);

    const duplicate = existingAssets.find((item) => item && item.name === fileName && item.id);
    if (duplicate) {
      const delResp = await gitcodeApiJson(
        `${apiBase}/releases/${encodeURIComponent(tag)}/attach_files/${encodeURIComponent(String(duplicate.id))}?access_token=${encodeURIComponent(token)}`,
        { method: "DELETE", headers: { Accept: "application/json" } },
      );
      if (delResp.ok) {
        console.log(`[gitcode-release] Removed previous asset ${fileName} (id=${duplicate.id})`);
      } else {
        console.warn(`[warn] Failed to delete previous asset ${fileName} (HTTP ${delResp.status})`);
      }
    }

    const uploadInfo = await gitcodeApiJson(
      `${apiBase}/releases/${encodeURIComponent(tag)}/upload_url?access_token=${encodeURIComponent(token)}&file_name=${encodeURIComponent(fileName)}`,
      { headers: { Accept: "application/json" } },
    );

    const uploadUrl = uploadInfo.data?.url || uploadInfo.data?.upload_url;
    if (!uploadInfo.ok || !uploadUrl) {
      console.warn(`[warn] Could not obtain upload URL for ${fileName} (HTTP ${uploadInfo.status}): ${JSON.stringify(uploadInfo.data)}`);
      continue;
    }

    const headers = { ...(uploadInfo.data?.headers || {}) };
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/octet-stream";
    }
    headers["Content-Length"] = String(stat.size);

    const stream = fs.createReadStream(assetPath);
    const putResp = await fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: stream,
      duplex: "half",
    });

    if (!putResp.ok) {
      const errBody = await putResp.text().catch(() => "");
      console.warn(`[warn] Upload failed for ${fileName} (HTTP ${putResp.status}): ${errBody}`);
      continue;
    }
    uploadedCount += 1;
    console.log(`[gitcode-release] Uploaded asset ${fileName} (${formatSizeMB(stat.size)})`);
  }

  return { uploadedCount, totalAssets: releaseAssets.length };
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const owner = process.env.GITCODE_OWNER || DEFAULT_OWNER;
  const repo = process.env.GITCODE_REPO || DEFAULT_REPO;
  const tag = (process.env.RELEASE_TAG || `v${pkg.version}`).trim();
  const version = tag.replace(/^v/i, "");
  const artifactsDir = path.resolve(process.env.ARTIFACTS_DIR || path.join(ROOT_DIR, "release"));
  const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
  const token = (process.env.GITCODE_TOKEN || "").trim();
  const chunkSize = Number(process.env.CHUNK_SIZE_MB || 48) * 1024 * 1024;

  if (!dryRun && !token) {
    throw new Error("GITCODE_TOKEN secret is required to sync installers to GitCode.");
  }

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gitcode-sync-"));
  const stagingDir = process.env.OUTPUT_STAGING_DIR
    ? path.resolve(process.env.OUTPUT_STAGING_DIR)
    : path.join(workRoot, "bundle");
  const metadataOnlyDir = path.join(workRoot, "meta-only");

  try {
    const bundle = buildSyncBundle({
      artifactsDir,
      stagingDir,
      owner,
      repo,
      tag,
      version,
      chunkSize,
    });

    if (dryRun) {
      console.log(`[dry-run] Prepared sync bundle at ${stagingDir}`);
      console.log(`[dry-run] Targets: ${Object.keys(bundle.manifest.targets).join(", ")}`);
      return;
    }

    const tagCommitSha = pushToGitCodeRepo({
      stagingDir,
      metadataOnlyDir,
      owner,
      repo,
      tag,
      token,
      workRoot,
    });

    try {
      await publishGitCodeRelease({
        owner,
        repo,
        tag,
        tagCommitSha,
        releaseNotes: bundle.releaseNotes,
        releaseAssets: bundle.releaseAssets,
        token,
      });
    } catch (releaseErr) {
      if (process.env.STRICT_GITCODE_RELEASE === "1") {
        throw releaseErr;
      }
      console.warn(`[warn] GitCode Release step encountered an error (main branch sync already succeeded): ${releaseErr.message}`);
    }

    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n### GitCode Sync Complete (${tag})\n\nSynced targets: ${Object.keys(bundle.manifest.targets).map((k) => `\`${k}\``).join(", ")}\n\nRepository: https://gitcode.com/${owner}/${repo}\n`,
        "utf8",
      );
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[error] ${err.message}`);
    process.exit(1);
  });
}
