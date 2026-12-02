import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const DEFAULT_OWNER = "curtis110101010";
const DEFAULT_REPO = "pdf-guard-remover-released";
const DEFAULT_CHUNK_SIZE_BYTES = 48 * 1024 * 1024; // 48 MiB (< 100 MB GitCode single-file push limit)
const DEFAULT_GIT_BATCH_BYTES = 100 * 1024 * 1024; // Push <= ~100 MiB per staging commit to avoid huge HTTP POST hangs
const DEFAULT_GIT_TIMEOUT_MS = 120 * 1000;
const DEFAULT_GIT_PUSH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_API_TIMEOUT_MS = 30 * 1000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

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
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };
  if (token) {
    const askpassPath = path.join(workRoot, "git-askpass.sh");
    fs.writeFileSync(
      askpassPath,
      `#!/bin/sh\ncase "$1" in\n  *Username*) echo "oauth2" ;;\n  *) printf '%s\\n' "$GITCODE_TOKEN_VALUE" ;;\nesac\n`,
      { mode: 0o700 },
    );
    env.GIT_ASKPASS = askpassPath;
    env.GITCODE_TOKEN_VALUE = token;
  }
  return env;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runGit(cwd, args, env, { timeoutMs = DEFAULT_GIT_TIMEOUT_MS, streamOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let killTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 5000);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
      if (streamOutput) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
      if (streamOutput) process.stderr.write(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (timedOut) {
        reject(new Error(`git ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s: ${stderr || stdout}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`git ${args.join(" ")} failed (exit ${code ?? signal}): ${stderr || stdout}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function runGitWithRetry(cwd, args, env, {
  timeoutMs = DEFAULT_GIT_PUSH_TIMEOUT_MS,
  retries = 3,
  streamOutput = true,
  label = args.join(" "),
} = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await runGit(cwd, args, env, { timeoutMs, streamOutput });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delayMs = attempt * 5000;
        console.warn(`[warn] ${label} failed (attempt ${attempt}/${retries}): ${err.message}; retrying in ${delayMs / 1000}s...`);
        await sleep(delayMs);
      }
    }
  }
  throw lastErr;
}

async function configureGitRepo(repoDir, branchName, remoteUrl, gitEnv) {
  await runGit(repoDir, ["init", "-b", branchName], gitEnv);
  await runGit(repoDir, ["config", "user.name", "github-actions[bot]"], gitEnv);
  await runGit(repoDir, ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], gitEnv);
  await runGit(repoDir, ["config", "http.version", "HTTP/1.1"], gitEnv);
  await runGit(repoDir, ["config", "http.postBuffer", "524288000"], gitEnv);
  await runGit(repoDir, ["config", "http.lowSpeedLimit", "10240"], gitEnv);
  await runGit(repoDir, ["config", "http.lowSpeedTime", "45"], gitEnv);
  await runGit(repoDir, ["remote", "add", "origin", remoteUrl], gitEnv);
}

function groupPackageBatches(stagingDir, maxBatchBytes = DEFAULT_GIT_BATCH_BYTES) {
  const packagesDir = path.join(stagingDir, "packages");
  const files = walkFiles(packagesDir)
    .sort((a, b) => a.localeCompare(b))
    .map((filePath) => ({
      relPath: path.relative(stagingDir, filePath).replace(/\\/g, "/"),
      size: fs.statSync(filePath).size,
    }));

  const batches = [];
  let currentFiles = [];
  let currentBytes = 0;

  for (const file of files) {
    if (currentFiles.length > 0 && currentBytes + file.size > maxBatchBytes) {
      batches.push({ files: currentFiles, bytes: currentBytes });
      currentFiles = [];
      currentBytes = 0;
    }
    currentFiles.push(file.relPath);
    currentBytes += file.size;
  }
  if (currentFiles.length > 0) {
    batches.push({ files: currentFiles, bytes: currentBytes });
  }
  return batches;
}

export async function pushToGitCodeRepo({
  stagingDir,
  metadataOnlyDir,
  owner,
  repo,
  tag,
  token,
  workRoot,
  remoteUrlOverride = "",
  batchBytes = DEFAULT_GIT_BATCH_BYTES,
}) {
  const remoteUrl = remoteUrlOverride || `https://gitcode.com/${owner}/${repo}.git`;
  const gitEnv = createGitAuthEnv(token, workRoot);

  // 1. Push lightweight metadata-only commit for the release tag so historical tags
  //    never pin old ~600MB chunk blobs in Git object storage.
  fs.mkdirSync(metadataOnlyDir, { recursive: true });
  for (const metaFile of ["README.md", "update.json", "manifest.json"]) {
    fs.copyFileSync(path.join(stagingDir, metaFile), path.join(metadataOnlyDir, metaFile));
  }
  await configureGitRepo(metadataOnlyDir, "release-tags", remoteUrl, gitEnv);
  await runGit(metadataOnlyDir, ["add", "-A"], gitEnv);
  await runGit(metadataOnlyDir, ["commit", "-m", `release metadata: ${tag}`], gitEnv);
  const tagCommitSha = await runGit(metadataOnlyDir, ["rev-parse", "HEAD"], gitEnv);
  await runGit(metadataOnlyDir, ["tag", "-f", tag], gitEnv);
  await runGitWithRetry(
    metadataOnlyDir,
    ["push", "--force", "--progress", "origin", `refs/tags/${tag}`],
    gitEnv,
    { timeoutMs: DEFAULT_GIT_TIMEOUT_MS, label: `push tag ${tag}` },
  );
  console.log(`[gitcode] Pushed lightweight tag ${tag} (${tagCommitSha.slice(0, 8)})`);

  // 2. Push chunk blobs in <= ~100 MiB incremental batches to a temporary staging ref so
  //    cross-border HTTPS pushes never stall on one ~770 MiB packfile, then atomically
  //    publish a single clean orphan commit on main reusing those already-uploaded blobs.
  await configureGitRepo(stagingDir, "main", remoteUrl, gitEnv);
  const batches = groupPackageBatches(stagingDir, batchBytes);
  const stagingRef = "refs/heads/_sync-staging";

  if (batches.length > 0) {
    for (let i = 0; i < batches.length; i += 1) {
      const batch = batches[i];
      await runGit(stagingDir, ["add", "--", ...batch.files], gitEnv);
      await runGit(stagingDir, ["commit", "-m", `sync staging batch ${i + 1}/${batches.length}`], gitEnv);
      const pushArgs = i === 0
        ? ["push", "--force", "--progress", "origin", `HEAD:${stagingRef}`]
        : ["push", "--progress", "origin", `HEAD:${stagingRef}`];
      console.log(`[gitcode] Uploading chunk batch ${i + 1}/${batches.length} (${formatSizeMB(batch.bytes)})...`);
      await runGitWithRetry(stagingDir, pushArgs, gitEnv, {
        timeoutMs: DEFAULT_GIT_PUSH_TIMEOUT_MS,
        label: `push staging batch ${i + 1}/${batches.length}`,
      });
    }

    await runGit(stagingDir, ["add", "-A"], gitEnv);
    await runGit(stagingDir, ["commit", "-m", `release: ${tag}`], gitEnv);
    await runGitWithRetry(
      stagingDir,
      ["push", "--force", "--progress", "origin", "HEAD:refs/heads/main"],
      gitEnv,
      { timeoutMs: DEFAULT_GIT_PUSH_TIMEOUT_MS, label: "publish main branch" },
    );

    try {
      await runGit(stagingDir, ["push", "origin", `:${stagingRef}`], gitEnv, { timeoutMs: 30 * 1000 });
    } catch (cleanupErr) {
      console.warn(`[warn] Could not delete temporary staging ref ${stagingRef}: ${cleanupErr.message}`);
    }
  } else {
    await runGit(stagingDir, ["add", "-A"], gitEnv);
    await runGit(stagingDir, ["commit", "-m", `release: ${tag}`], gitEnv);
    await runGitWithRetry(
      stagingDir,
      ["push", "--force", "--progress", "origin", "HEAD:refs/heads/main"],
      gitEnv,
      { timeoutMs: DEFAULT_GIT_PUSH_TIMEOUT_MS, label: "publish main branch" },
    );
  }

  console.log(`[gitcode] Force-pushed latest installers to ${owner}/${repo} main`);

  return tagCommitSha;
}

async function fetchWithRetry(url, makeOptions, { timeoutMs = DEFAULT_API_TIMEOUT_MS, retries = 3, label = url } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let cleanup = null;
    try {
      const built = makeOptions ? makeOptions() : {};
      const { cleanup: optionCleanup, ...fetchOptions } = built;
      cleanup = optionCleanup || null;
      const response = await fetch(url, {
        ...fetchOptions,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        if (cleanup) cleanup();
        const errBody = await response.text().catch(() => "");
        const delayMs = attempt * 3000;
        console.warn(`[warn] ${label} returned HTTP ${response.status} (attempt ${attempt}/${retries}): ${errBody.slice(0, 200)}; retrying in ${delayMs / 1000}s...`);
        await sleep(delayMs);
        continue;
      }
      return { response, cleanup };
    } catch (err) {
      if (cleanup) cleanup();
      lastErr = err;
      if (attempt < retries) {
        const delayMs = attempt * 3000;
        console.warn(`[warn] ${label} failed (attempt ${attempt}/${retries}): ${err.message}; retrying in ${delayMs / 1000}s...`);
        await sleep(delayMs);
      }
    }
  }
  throw lastErr;
}

async function gitcodeApiJson(url, options = {}) {
  const { response } = await fetchWithRetry(url, () => options, {
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    retries: 3,
    label: `${options.method || "GET"} ${url.split("?")[0]}`,
  });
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

    let putResp;
    try {
      const result = await fetchWithRetry(
        uploadUrl,
        () => {
          const stream = fs.createReadStream(assetPath);
          return {
            method: "PUT",
            headers,
            body: stream,
            duplex: "half",
            cleanup: () => {
              if (!stream.destroyed) stream.destroy();
            },
          };
        },
        {
          timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
          retries: 3,
          label: `upload ${fileName}`,
        },
      );
      putResp = result.response;
    } catch (uploadErr) {
      console.warn(`[warn] Upload failed for ${fileName}: ${uploadErr.message}`);
      continue;
    }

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

    const tagCommitSha = await pushToGitCodeRepo({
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
