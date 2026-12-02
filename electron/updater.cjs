const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");

const DEFAULT_RELEASE_REPO = "curtis110101010/pdf-guard-remover-released";
const DEFAULT_RELEASE_RAW_BASE = `https://raw.gitcode.com/${DEFAULT_RELEASE_REPO}/raw/main`;
const DEFAULT_LEGACY_META_RAW_URL = "https://raw.gitcode.com/curtis110101010/pdf-guard-remover/raw/main/update.json";
const DEFAULT_METADATA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_USER_AGENT = "PDF-Guard-Remover-Updater/1.0";

function cacheBustedUrl(url, timestamp = Date.now()) {
  return `${url}${url.includes("?") ? "&" : "?"}t=${timestamp}`;
}

function compareVersions(left, right) {
  const parse = (value) => String(value || "")
    .replace(/^v/i, "")
    .split("-")[0]
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  const leftParts = parse(left);
  const rightParts = parse(right);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length, 3); index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function getUpdateTargetKey(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    return arch === "ia32" ? "win32-ia32" : "win32-x64";
  }
  if (platform === "darwin") {
    return arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  }
  return `${platform}-${arch}`;
}

function sanitizeFilename(name) {
  return path.basename(String(name || "").trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

function normalizeChunkList(chunks) {
  if (!Array.isArray(chunks)) return [];
  return chunks
    .filter((item) => item && typeof item.path === "string" && item.path.trim())
    .map((item) => ({
      path: item.path.trim().replace(/^\/+/, ""),
      size: Number(item.size) > 0 ? Number(item.size) : 0,
      sha256: typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "",
    }));
}

function normalizeTargets(rawTargets) {
  if (!rawTargets || typeof rawTargets !== "object" || Array.isArray(rawTargets)) return {};
  const normalized = {};
  for (const [key, item] of Object.entries(rawTargets)) {
    if (!item || typeof item !== "object") continue;
    const filename = sanitizeFilename(item.filename || "");
    if (!filename) continue;
    const chunks = normalizeChunkList(item.chunks);
    const directUrl = typeof item.directUrl === "string" ? item.directUrl.trim() : "";
    const releaseDownloadUrl = typeof item.releaseDownloadUrl === "string" ? item.releaseDownloadUrl.trim() : "";
    normalized[key] = {
      filename,
      size: Number(item.size) > 0 ? Number(item.size) : 0,
      sha256: typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "",
      chunkSize: Number(item.chunkSize) > 0 ? Number(item.chunkSize) : 0,
      chunks,
      directUrl,
      releaseDownloadUrl,
    };
  }
  return normalized;
}

function normalizeUpdateMetadata(value) {
  if (!value || typeof value !== "object" || typeof value.version !== "string" || !value.version.trim()) {
    throw new Error("版本信息格式无效");
  }
  const version = value.version.trim().replace(/^v/i, "");
  return {
    version,
    tag: typeof value.tag === "string" && value.tag.trim() ? value.tag.trim() : `v${version}`,
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : "",
    releaseNotes: Array.isArray(value.releaseNotes)
      ? value.releaseNotes.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean).slice(0, 30)
      : [],
    rawBaseUrl: typeof value.rawBaseUrl === "string" ? value.rawBaseUrl.trim().replace(/\/+$/, "") : "",
    targets: normalizeTargets(value.targets),
  };
}

function summarizePackageInfo(target) {
  if (!target) return null;
  const hasChunks = Array.isArray(target.chunks) && target.chunks.length > 0;
  const hasDirectUrl = Boolean(target.directUrl);
  return {
    filename: target.filename,
    size: target.size,
    sha256: target.sha256,
    chunkCount: target.chunks.length,
    hasChunks,
    directUrl: target.directUrl || "",
    releaseDownloadUrl: target.releaseDownloadUrl || "",
    downloadSupported: hasChunks || hasDirectUrl,
  };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

function createHttpFetcher() {
  return function requestUrl(targetUrl, { timeoutMs = 15000, maxRedirects = 6, headers = {}, signal } = {}) {
    return new Promise((resolve, reject) => {
      let activeReq = null;
      let settled = false;

      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(error);
      };

      const onAbort = () => {
        if (activeReq) {
          try { activeReq.destroy(); } catch {}
        }
        const err = new Error("已取消更新下载");
        err.code = "CANCELED";
        finishReject(err);
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const send = (currentUrl, depth) => {
        if (settled) return;
        if (depth > maxRedirects) {
          return finishReject(new Error("更新服务器重定向次数过多"));
        }
        const client = currentUrl.startsWith("https:") ? https : http;
        const req = client.get(currentUrl, {
          headers: {
            "User-Agent": DEFAULT_USER_AGENT,
            ...headers,
          },
          timeout: timeoutMs,
        }, (res) => {
          if (settled) {
            res.resume();
            return;
          }
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            const nextUrl = new URL(res.headers.location, currentUrl).href;
            return send(nextUrl, depth + 1);
          }
          settled = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(res);
        });
        activeReq = req;
        req.on("error", (err) => finishReject(err));
        req.on("timeout", () => {
          req.destroy();
          finishReject(new Error("连接更新服务器超时，请检查网络后重试"));
        });
      };

      send(targetUrl, 0);
    });
  };
}

function createAppUpdater({
  getUserDataPath,
  getCurrentVersion,
  platform = process.platform,
  arch = process.arch,
  allowEnvOverrides = true,
  releaseRawBase,
  manifestUrl,
  updateJsonUrl,
  legacyUpdateJsonUrl,
  maxAgeMs = DEFAULT_METADATA_MAX_AGE_MS,
  openPath = async () => "",
  showItemInFolder = () => undefined,
  quitApp = () => undefined,
  spawnProcess = spawn,
  log = () => undefined,
} = {}) {
  const effectiveReleaseRawBase = releaseRawBase !== undefined
    ? releaseRawBase
    : ((allowEnvOverrides ? process.env.PDF_GUARD_UPDATE_RAW_BASE : "") || DEFAULT_RELEASE_RAW_BASE);
  const effectiveManifestOverride = manifestUrl !== undefined
    ? manifestUrl
    : (allowEnvOverrides ? (process.env.PDF_GUARD_UPDATE_MANIFEST_URL || "") : "");
  const effectiveUpdateJsonOverride = updateJsonUrl !== undefined
    ? updateJsonUrl
    : (allowEnvOverrides ? (process.env.PDF_GUARD_UPDATE_JSON_URL || "") : "");
  const effectiveLegacyUpdateUrl = legacyUpdateJsonUrl !== undefined
    ? legacyUpdateJsonUrl
    : ((allowEnvOverrides ? process.env.PDF_GUARD_LEGACY_UPDATE_URL : "") || DEFAULT_LEGACY_META_RAW_URL);
  const normalizedBase = String(effectiveReleaseRawBase || DEFAULT_RELEASE_RAW_BASE).trim().replace(/\/+$/, "");
  const effectiveManifestUrl = effectiveManifestOverride || `${normalizedBase}/manifest.json`;
  const effectiveUpdateJsonUrl = effectiveUpdateJsonOverride || `${normalizedBase}/update.json`;
  legacyUpdateJsonUrl = effectiveLegacyUpdateUrl;
  const requestStream = createHttpFetcher();
  const targetKey = getUpdateTargetKey(platform, arch);

  let activeDownload = null;
  let downloadedInstaller = null;

  function getMetadataCachePath() {
    return path.join(getUserDataPath(), "update-metadata-cache.json");
  }

  function getUpdatesDir() {
    return path.join(getUserDataPath(), "updates");
  }

  function readMetadataCache() {
    try {
      const cache = JSON.parse(fs.readFileSync(getMetadataCachePath(), "utf8"));
      if (!cache || typeof cache.checkedAt !== "number") return null;
      return { ...normalizeUpdateMetadata(cache), checkedAt: cache.checkedAt };
    } catch {
      return null;
    }
  }

  function writeMetadataCache(metadata) {
    try {
      const cachePath = getMetadataCachePath();
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(metadata), "utf8");
    } catch (error) {
      log("update:cache-write-error", { message: error.message });
    }
  }

  function isValidDownloadedInstaller(filePath, expectedSize = 0) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return false;
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) return false;
      if (expectedSize > 0 && stat.size !== expectedSize) return false;
      return true;
    } catch {
      return false;
    }
  }

  function buildMetadataResponse(metadata, extra = {}) {
    const currentVersion = getCurrentVersion();
    const updateAvailable = compareVersions(metadata.version, currentVersion) > 0;
    const target = metadata.targets?.[targetKey] || null;
    const packageInfo = summarizePackageInfo(target);
    const localInstallerPath = packageInfo
      ? path.join(getUpdatesDir(), packageInfo.filename)
      : "";
    const alreadyDownloaded = Boolean(
      updateAvailable
      && packageInfo
      && isValidDownloadedInstaller(localInstallerPath, packageInfo.size),
    );
    if (alreadyDownloaded && (!downloadedInstaller || downloadedInstaller.path !== localInstallerPath)) {
      downloadedInstaller = {
        path: localInstallerPath,
        version: metadata.version,
        filename: packageInfo.filename,
        sha256: packageInfo.sha256,
      };
    }

    return {
      ok: true,
      updateAvailable,
      version: metadata.version,
      tag: metadata.tag,
      publishedAt: metadata.publishedAt,
      releaseNotes: metadata.releaseNotes,
      checkedAt: metadata.checkedAt,
      targetKey,
      packageInfo,
      downloadSupported: Boolean(packageInfo?.downloadSupported),
      downloadedPath: alreadyDownloaded ? localInstallerPath : "",
      ...extra,
    };
  }

  async function fetchJson(url) {
    const res = await requestStream(url, {
      timeoutMs: 10000,
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
      },
    });
    const chunks = [];
    for await (const chunk of res) {
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const error = new Error(`更新服务器返回 ${res.statusCode}`);
      error.statusCode = res.statusCode;
      throw error;
    }
    return JSON.parse(text);
  }

  async function fetchLatestMetadata(now) {
    const candidates = [effectiveManifestUrl, effectiveUpdateJsonUrl];
    if (legacyUpdateJsonUrl && !candidates.includes(legacyUpdateJsonUrl)) {
      candidates.push(legacyUpdateJsonUrl);
    }
    let lastError = null;
    for (const candidateUrl of candidates) {
      try {
        const json = await fetchJson(cacheBustedUrl(candidateUrl, now));
        return normalizeUpdateMetadata(json);
      } catch (error) {
        lastError = error;
        log("update:metadata-source-failed", { url: candidateUrl, message: error.message });
      }
    }
    if (lastError?.statusCode === 401 || lastError?.statusCode === 403) {
      throw new Error(`更新仓库暂未公开访问（${lastError.statusCode}），请检查仓库权限设置`);
    }
    throw lastError || new Error("暂时无法获取更新信息");
  }

  async function getUpdateMetadata(force = false) {
    const cached = readMetadataCache();
    const now = Date.now();
    const hasCachedTargets = Boolean(cached?.targets && Object.keys(cached.targets).length > 0);
    if (!force && cached && hasCachedTargets && now - cached.checkedAt < maxAgeMs) {
      return buildMetadataResponse(cached, { source: "cache" });
    }

    try {
      const metadata = await fetchLatestMetadata(now);
      const result = { ...metadata, checkedAt: now };
      writeMetadataCache(result);
      log("update:metadata", {
        source: "network",
        version: metadata.version,
        targetKey,
        hasTarget: Boolean(metadata.targets?.[targetKey]),
      });
      return buildMetadataResponse(result, { source: "network" });
    } catch (error) {
      log("update:metadata-error", { message: error.message });
      if (cached) {
        return buildMetadataResponse(cached, {
          source: "stale-cache",
          message: "网络请求失败，已显示上次获取的更新信息",
        });
      }
      return {
        ok: false,
        targetKey,
        message: "暂时无法获取更新信息，请检查网络连接后重试",
      };
    }
  }

  async function downloadSingleFile(url, destPath, { expectedSize = 0, expectedSha256 = "", signal, onBytes } = {}) {
    const tmpPath = `${destPath}.downloading_${Date.now()}`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let fileStream = null;
    try {
      const res = await requestStream(url, {
        timeoutMs: 30000,
        headers: { "Cache-Control": "no-cache" },
        signal,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        throw new Error(`安装包下载失败（HTTP ${res.statusCode}）`);
      }

      fileStream = fs.createWriteStream(tmpPath);
      const hash = crypto.createHash("sha256");
      let received = 0;

      await new Promise((resolve, reject) => {
        const onAbort = () => {
          res.destroy();
          fileStream.destroy();
          const err = new Error("已取消更新下载");
          err.code = "CANCELED";
          reject(err);
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
        }

        const cleanupListeners = () => {
          if (signal) signal.removeEventListener("abort", onAbort);
        };

        res.on("data", (chunk) => {
          received += chunk.length;
          hash.update(chunk);
          if (!fileStream.write(chunk)) {
            res.pause();
            fileStream.once("drain", () => res.resume());
          }
          if (onBytes) onBytes(received);
        });

        res.on("error", (err) => {
          cleanupListeners();
          fileStream.destroy();
          reject(err);
        });

        fileStream.on("error", (err) => {
          cleanupListeners();
          res.destroy();
          reject(err);
        });

        res.on("end", () => {
          fileStream.end(() => {
            cleanupListeners();
            resolve();
          });
        });
      });

      if (expectedSize > 0 && received !== expectedSize) {
        throw new Error("安装包分片大小校验不匹配");
      }
      if (expectedSha256) {
        const actualSha256 = hash.digest("hex").toLowerCase();
        if (actualSha256 !== expectedSha256.toLowerCase()) {
          throw new Error("安装包校验未通过，文件可能已损坏");
        }
      }

      if (fs.existsSync(destPath)) {
        try { fs.unlinkSync(destPath); } catch {}
      }
      fs.renameSync(tmpPath, destPath);
      return received;
    } finally {
      if (fileStream && !fileStream.closed) {
        try { fileStream.destroy(); } catch {}
      }
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  }

  async function verifyExistingFile(filePath, expectedSize, expectedSha256) {
    try {
      if (!fs.existsSync(filePath)) return false;
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0) return false;
      if (expectedSize > 0 && stat.size !== expectedSize) return false;
      if (expectedSha256) {
        const digest = await sha256File(filePath);
        if (digest !== expectedSha256.toLowerCase()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function downloadWithRetry(url, destPath, options, maxAttempts = 3) {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options.signal?.aborted) {
        const cancelErr = new Error("已取消更新下载");
        cancelErr.code = "CANCELED";
        throw cancelErr;
      }
      try {
        return await downloadSingleFile(url, destPath, options);
      } catch (error) {
        if (error?.code === "CANCELED") throw error;
        lastError = error;
        log("update:chunk-retry", { url, attempt, message: error.message });
      }
    }
    throw lastError || new Error("安装包下载失败，请稍后重试");
  }

  async function assembleChunks(chunkPaths, destPath, expectedSize, expectedSha256) {
    const tmpOut = `${destPath}.assembling_${Date.now()}`;
    const hash = crypto.createHash("sha256");
    let totalWritten = 0;

    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(tmpOut);
        out.on("error", reject);

        let index = 0;
        const appendNext = () => {
          if (index >= chunkPaths.length) {
            out.end(resolve);
            return;
          }
          const chunkPath = chunkPaths[index];
          index += 1;
          const inp = fs.createReadStream(chunkPath);
          inp.on("data", (buf) => {
            totalWritten += buf.length;
            hash.update(buf);
          });
          inp.on("error", (err) => {
            out.destroy();
            reject(err);
          });
          inp.on("end", appendNext);
          inp.pipe(out, { end: false });
        };

        appendNext();
      });

      if (expectedSize > 0 && totalWritten !== expectedSize) {
        throw new Error("安装包合成后文件大小不一致，请重试下载");
      }
      if (expectedSha256) {
        const actualDigest = hash.digest("hex").toLowerCase();
        if (actualDigest !== expectedSha256.toLowerCase()) {
          throw new Error("安装包完整性校验失败，请重试下载");
        }
      }

      if (fs.existsSync(destPath)) {
        try { fs.unlinkSync(destPath); } catch {}
      }
      fs.renameSync(tmpOut, destPath);
    } finally {
      if (fs.existsSync(tmpOut)) {
        try { fs.unlinkSync(tmpOut); } catch {}
      }
    }
  }

  async function downloadUpdate(onStatus = () => undefined) {
    if (activeDownload) {
      return { ok: false, message: "已有正在进行的更新下载任务" };
    }

    const controller = new AbortController();
    activeDownload = { controller };

    const emit = (payload) => {
      try {
        onStatus(payload);
      } catch {}
    };

    try {
      emit({ status: "checking" });
      const metadata = await fetchLatestMetadata(Date.now());
      const resultWithTime = { ...metadata, checkedAt: Date.now() };
      writeMetadataCache(resultWithTime);

      const currentVersion = getCurrentVersion();
      if (compareVersions(metadata.version, currentVersion) <= 0) {
        emit({ status: "not-available", info: { version: metadata.version } });
        return { ok: false, message: `当前已是最新版本 v${currentVersion}` };
      }

      const target = metadata.targets?.[targetKey];
      if (!target || (!target.chunks.length && !target.directUrl)) {
        const message = "当前系统架构暂未配置自动更新包，请前往发行版页面手动获取";
        emit({ status: "error", message });
        return { ok: false, message };
      }

      const updatesDir = getUpdatesDir();
      fs.mkdirSync(updatesDir, { recursive: true });
      const destPath = path.join(updatesDir, target.filename);

      // Reuse already verified complete installer if present locally.
      if (await verifyExistingFile(destPath, target.size, target.sha256)) {
        downloadedInstaller = {
          path: destPath,
          version: metadata.version,
          filename: target.filename,
          sha256: target.sha256,
        };
        emit({
          status: "downloaded",
          info: { version: metadata.version, filename: target.filename, downloadedPath: destPath },
          progress: { percent: 100, downloadedBytes: target.size, totalBytes: target.size },
        });
        return { ok: true, version: metadata.version, filename: target.filename, path: destPath };
      }

      const baseRaw = metadata.rawBaseUrl || normalizedBase;
      const totalBytes = target.size || target.chunks.reduce((sum, item) => sum + item.size, 0);
      const startTime = Date.now();
      let completedBytes = 0;
      let lastReportTime = 0;

      const reportProgress = (currentChunkBytes, chunkIndex, chunkCount, forceEmit = false) => {
        const now = Date.now();
        const downloadedBytes = Math.min(totalBytes || Number.MAX_SAFE_INTEGER, completedBytes + currentChunkBytes);
        if (!forceEmit && now - lastReportTime < 180) return;
        lastReportTime = now;
        const elapsed = Math.max(0.2, (now - startTime) / 1000);
        const speedMBs = Number(((downloadedBytes / (1024 * 1024)) / elapsed).toFixed(2));
        const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
        emit({
          status: "downloading",
          info: { version: metadata.version, filename: target.filename },
          progress: {
            percent,
            downloadedBytes,
            totalBytes,
            speedMBs,
            chunkIndex,
            chunkCount,
          },
        });
      };

      if (target.chunks.length > 0) {
        const chunkTempPaths = [];
        const chunkCount = target.chunks.length;
        reportProgress(0, 1, chunkCount, true);

        for (let index = 0; index < chunkCount; index += 1) {
          const chunk = target.chunks[index];
          const chunkFile = path.join(updatesDir, `${target.filename}.part${String(index).padStart(3, "0")}`);
          chunkTempPaths.push(chunkFile);

          const reusable = await verifyExistingFile(chunkFile, chunk.size, chunk.sha256);
          if (reusable) {
            const existingSize = chunk.size || fs.statSync(chunkFile).size;
            completedBytes += existingSize;
            reportProgress(0, index + 1, chunkCount, true);
            continue;
          }

          const chunkUrl = `${baseRaw}/${chunk.path}?v=${encodeURIComponent(metadata.version)}`;
          const written = await downloadWithRetry(chunkUrl, chunkFile, {
            expectedSize: chunk.size,
            expectedSha256: chunk.sha256,
            signal: controller.signal,
            onBytes: (bytesInChunk) => reportProgress(bytesInChunk, index + 1, chunkCount, false),
          });
          completedBytes += written;
          reportProgress(0, index + 1, chunkCount, true);
        }

        emit({
          status: "downloading",
          info: { version: metadata.version, filename: target.filename, verifying: true },
          progress: {
            percent: 99,
            downloadedBytes: totalBytes || completedBytes,
            totalBytes: totalBytes || completedBytes,
            speedMBs: 0,
            chunkIndex: chunkCount,
            chunkCount,
          },
        });

        await assembleChunks(chunkTempPaths, destPath, target.size, target.sha256);
        for (const chunkFile of chunkTempPaths) {
          try { if (fs.existsSync(chunkFile)) fs.unlinkSync(chunkFile); } catch {}
        }
      } else {
        reportProgress(0, 1, 1, true);
        await downloadWithRetry(cacheBustedUrl(target.directUrl, Date.now()), destPath, {
          expectedSize: target.size,
          expectedSha256: target.sha256,
          signal: controller.signal,
          onBytes: (bytes) => reportProgress(bytes, 1, 1, false),
        });
      }

      downloadedInstaller = {
        path: destPath,
        version: metadata.version,
        filename: target.filename,
        sha256: target.sha256,
      };
      log("update:downloaded", { version: metadata.version, path: destPath });

      emit({
        status: "downloaded",
        info: {
          version: metadata.version,
          filename: target.filename,
          downloadedPath: destPath,
        },
        progress: {
          percent: 100,
          downloadedBytes: target.size || completedBytes,
          totalBytes: target.size || completedBytes,
          speedMBs: 0,
        },
      });

      return {
        ok: true,
        version: metadata.version,
        filename: target.filename,
        path: destPath,
      };
    } catch (error) {
      if (error?.code === "CANCELED" || controller.signal.aborted) {
        log("update:download-canceled");
        emit({ status: "canceled", message: "已取消更新下载" });
        return { ok: false, canceled: true, message: "已取消更新下载" };
      }
      const message = error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message)
        ? error.message
        : "安装包下载失败，请检查网络连接后重试";
      log("update:download-error", { message: error?.message || String(error) });
      emit({ status: "error", message });
      return { ok: false, message };
    } finally {
      activeDownload = null;
    }
  }

  function cancelDownload() {
    if (!activeDownload) {
      return { ok: false, message: "当前没有正在进行的更新下载" };
    }
    activeDownload.controller.abort();
    return { ok: true };
  }

  async function installDownloadedUpdate() {
    let targetPath = downloadedInstaller?.path || "";
    if (!targetPath || !fs.existsSync(targetPath)) {
      const metadata = readMetadataCache();
      const target = metadata?.targets?.[targetKey];
      if (target?.filename) {
        const candidate = path.join(getUpdatesDir(), target.filename);
        if (isValidDownloadedInstaller(candidate, target.size)) {
          targetPath = candidate;
        }
      }
    }

    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, message: "未找到已下载的安装包，请先点击下载更新" };
    }

    try {
      if (platform === "win32") {
        const child = spawnProcess(targetPath, ["/S", "--updated", "--force-run"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        if (typeof child?.unref === "function") child.unref();
        log("update:install-launch-win", { targetPath, silent: true });
        setTimeout(() => {
          try { quitApp(); } catch {}
        }, 300);
        return {
          ok: true,
          action: "launched-installer",
          path: targetPath,
          message: "正在自动静默安装更新并重启应用...",
        };
      }

      if (platform === "darwin") {
        const openError = await openPath(targetPath);
        if (openError) {
          showItemInFolder(targetPath);
        }
        log("update:install-open-mac", { targetPath, openError: openError || "" });
        return {
          ok: true,
          action: "opened-dmg",
          path: targetPath,
          message: "已打开安装包镜像，请将 PDF Guard Remover 拖入 Applications 文件夹覆盖更新",
        };
      }

      showItemInFolder(targetPath);
      return {
        ok: true,
        action: "revealed-file",
        path: targetPath,
        message: "已为您定位下载好的安装包，请手动运行安装",
      };
    } catch (error) {
      log("update:install-error", { targetPath, message: error.message });
      return {
        ok: false,
        message: "无法自动启动安装包，请点击「定位安装包」手动安装",
      };
    }
  }

  function cleanupOldUpdates() {
    if (activeDownload) return;
    const updatesDir = getUpdatesDir();
    if (!fs.existsSync(updatesDir)) return;
    const currentVersion = getCurrentVersion();
    const now = Date.now();
    try {
      for (const entry of fs.readdirSync(updatesDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(updatesDir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          if (/\.downloading_|\.assembling_/i.test(entry.name)) {
            if (now - stat.mtimeMs > 10 * 60 * 1000) fs.unlinkSync(fullPath);
            continue;
          }
          if (/\.part\d{3}$/i.test(entry.name)) {
            if (now - stat.mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(fullPath);
            continue;
          }
          const versionMatch = entry.name.match(/(\d+\.\d+\.\d+)/);
          if (versionMatch && compareVersions(versionMatch[1], currentVersion) <= 0) {
            fs.unlinkSync(fullPath);
          }
        } catch {}
      }
    } catch {}
  }

  return {
    getUpdateMetadata,
    downloadUpdate,
    cancelDownload,
    installDownloadedUpdate,
    cleanupOldUpdates,
    getTargetKey: () => targetKey,
  };
}

module.exports = {
  compareVersions,
  getUpdateTargetKey,
  normalizeUpdateMetadata,
  createAppUpdater,
};
