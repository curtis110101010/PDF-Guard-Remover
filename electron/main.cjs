const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net } = require("electron");
const path = require("path");
const { spawn } = require("child_process");
const fs = require("fs");

const isDev = !app.isPackaged;
let mainWindow;
let logPath;
const UPDATE_METADATA_URL = "https://curtis110101010.github.io/PDF-Guard-Remover-Update/update.json";
const UPDATE_METADATA_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function getLogPath() {
  if (!logPath) {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    logPath = path.join(logDir, "app.log");
  }
  return logPath;
}

function appendLog(scope, data) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    scope,
    data,
  });
  fs.appendFileSync(getLogPath(), `${line}\n`, "utf8");
}

function maskPayload(payload) {
  const sourcePasswords = payload.options?.sourcePasswords || {};
  return {
    ...payload,
    options: {
      ...(payload.options || {}),
      sourcePassword: payload.options?.sourcePassword ? "***" : "",
      sourcePasswords: Object.fromEntries(Object.keys(sourcePasswords).map((file) => [file, "***"])),
    },
  };
}

function getUpdateMetadataCachePath() {
  return path.join(app.getPath("userData"), "update-metadata-cache.json");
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

function normalizeUpdateMetadata(value) {
  if (!value || typeof value !== "object" || typeof value.version !== "string" || !value.version.trim()) {
    throw new Error("版本信息格式无效");
  }
  return {
    version: value.version.trim().replace(/^v/i, ""),
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : "",
    releaseNotes: Array.isArray(value.releaseNotes)
      ? value.releaseNotes.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean).slice(0, 30)
      : [],
  };
}

function readUpdateMetadataCache() {
  try {
    const cache = JSON.parse(fs.readFileSync(getUpdateMetadataCachePath(), "utf8"));
    if (!cache || typeof cache.checkedAt !== "number") return null;
    return { ...normalizeUpdateMetadata(cache), checkedAt: cache.checkedAt };
  } catch {
    return null;
  }
}

function writeUpdateMetadataCache(metadata) {
  fs.writeFileSync(getUpdateMetadataCachePath(), JSON.stringify(metadata), "utf8");
}

async function getUpdateMetadata(force = false) {
  const cached = readUpdateMetadataCache();
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < UPDATE_METADATA_MAX_AGE_MS) {
    return {
      ok: true,
      source: "cache",
      updateAvailable: compareVersions(cached.version, app.getVersion()) > 0,
      ...cached,
    };
  }

  try {
    const response = await net.fetch(UPDATE_METADATA_URL, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error(`更新服务未公开访问（${response.status}），请检查更新地址的访问权限`);
      }
      throw new Error(`更新服务器返回 ${response.status}`);
    }
    const metadata = normalizeUpdateMetadata(await response.json());
    const result = { ...metadata, checkedAt: now };
    writeUpdateMetadataCache(result);
    appendLog("update:metadata", { source: "network", version: metadata.version });
    return {
      ok: true,
      source: "network",
      updateAvailable: compareVersions(metadata.version, app.getVersion()) > 0,
      ...result,
    };
  } catch (error) {
    appendLog("update:metadata-error", { message: error.message });
    if (cached) {
      return {
        ok: true,
        source: "stale-cache",
        updateAvailable: compareVersions(cached.version, app.getVersion()) > 0,
        ...cached,
        message: "网络请求失败，已显示上次获取的更新信息",
      };
    }
    return { ok: false, message: error instanceof Error ? error.message : "暂时无法获取更新信息" };
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    useContentSize: true,
    minWidth: 960,
    minHeight: 720,
    title: "PDF Guard Remover",
    backgroundColor: "#101113",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (isDev) {
    win.loadURL("http://127.0.0.1:5173");
  } else {
    win.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow = win;
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

ipcMain.handle("dialog:select-pdfs", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const options = {
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "PDF files", extensions: ["pdf"] }],
  };
  appendLog("dialog:select-pdfs:start", { hasOwner: Boolean(owner) });
  try {
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    appendLog("dialog:select-pdfs:close", {
      canceled: result.canceled,
      fileCount: result.filePaths.length,
    });
    return result.canceled ? [] : result.filePaths;
  } catch (error) {
    appendLog("dialog:select-pdfs:error", { message: error.message });
    throw error;
  }
});

ipcMain.handle("dialog:select-folder", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? "" : result.filePaths[0];
});

ipcMain.handle("shell:open-path", async (_event, targetPath) => {
  if (targetPath && fs.existsSync(targetPath)) await shell.openPath(targetPath);
});

ipcMain.handle("shell:open-external", async (_event, targetUrl) => {
  if (typeof targetUrl === "string" && /^https?:\/\//i.test(targetUrl)) {
    await shell.openExternal(targetUrl);
    return { ok: true };
  }
  return { ok: false, message: "下载链接还没有配置" };
});

ipcMain.handle("logs:open", async () => {
  await shell.openPath(getLogPath());
  return getLogPath();
});

ipcMain.handle("logs:path", () => getLogPath());

ipcMain.handle("app:get-info", () => ({
  name: app.getName(),
  version: app.getVersion(),
}));

ipcMain.handle("update:metadata", async (_event, force) => getUpdateMetadata(Boolean(force)));

function parseWorkerResponse(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith("{")) continue;
    try {
      const candidate = JSON.parse(lines[index]);
      if (candidate?.type === "result" && candidate.payload && typeof candidate.payload.ok === "boolean") {
        return candidate.payload;
      }
      if (typeof candidate?.ok === "boolean") return candidate;
    } catch {
      // Third-party PDF libraries may write diagnostics around the JSON protocol.
    }
  }
  throw new Error("PDF worker 未返回有效的 JSON 结果");
}

function loggedWorkerStdout(stdout, scope) {
  if (scope === "pdf-preview") return `[preview response ${stdout.length} bytes]`;
  if (stdout.length <= 8000) return stdout.trim();
  return `${stdout.slice(0, 2000).trim()}\n...[省略 ${stdout.length - 6000} 字节诊断输出]...\n${stdout.slice(-4000).trim()}`;
}

const processPasswordWaiters = new Map();

function requestProcessPassword(sender, payload) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  sender.send("pdf:password-required", {
    token,
    file: payload.file,
    error: payload.error || "",
  });
  return new Promise((resolve) => {
    processPasswordWaiters.set(token, { resolve, sender });
  });
}

ipcMain.handle("pdf:process-password-response", async (_event, payload) => {
  const token = payload?.token;
  const waiter = token ? processPasswordWaiters.get(token) : null;
  if (!waiter) return { ok: false, error: "密码请求已失效" };
  processPasswordWaiters.delete(token);
  waiter.resolve({
    action: payload?.skip ? "skip" : "password",
    password: payload?.password || "",
  });
  return { ok: true };
});

async function runPdfWorker(payload, scope = "pdf", onProgress, onPasswordRequired) {
  const packagedWorkerName = process.platform === "win32" ? "pdf-worker.exe" : "pdf-worker";
  const workerPath = isDev
    ? { command: "python", args: [path.join(__dirname, "../scripts/pdf_worker.py")] }
    : { command: path.join(process.resourcesPath, packagedWorkerName), args: [] };
  appendLog(`${scope}:start`, {
    command: workerPath.command,
    args: workerPath.args,
    payload: maskPayload(payload),
  });
  const child = spawn(workerPath.command, workerPath.args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
    },
  });

  const stdoutChunks = [];
  const stderrChunks = [];
  let progressBuffer = "";
  child.stdout.on("data", (data) => {
    stdoutChunks.push(data);
    if (onProgress || onPasswordRequired) {
      progressBuffer += data.toString("utf8");
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.type === "progress" && message.payload && onProgress) onProgress(message.payload);
          if (message.type === "password-required" && message.payload && onPasswordRequired) {
            void onPasswordRequired(message.payload).then((response) => {
              if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(response)}\n`);
            });
          }
        } catch (error) {
          if (line.trim().startsWith("{")) {
            appendLog(`${scope}:progress-parse-error`, { message: error.message, line });
          }
        }
      }
    }
  });
  child.stderr.on("data", (data) => {
    stderrChunks.push(data);
  });
  child.on("error", (error) => {
    appendLog(`${scope}:spawn-error`, { message: error.message, stack: error.stack });
  });
  const interactive = Boolean(onPasswordRequired);
  child.stdin.write(`${JSON.stringify(payload)}\n`);
  if (!interactive) child.stdin.end();

  return await new Promise((resolve) => {
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      appendLog(`${scope}:close`, {
        code,
        stdout: loggedWorkerStdout(stdout, scope),
        stderr: stderr.trim(),
      });
      if (code !== 0) {
        resolve({
          ok: false,
          error: stderr.trim() || "PDF 处理进程异常退出",
          items: [],
        });
        return;
      }

      try {
        const parsed = parseWorkerResponse(stdout);
        appendLog(`${scope}:result`, scope.startsWith("pdf-preview") ? {
          ok: parsed.ok,
          page: parsed.page,
          pageCount: parsed.pageCount,
          width: parsed.width,
          height: parsed.height,
          renderScale: parsed.renderScale,
        } : parsed);
        resolve(parsed);
      } catch (error) {
        appendLog(`${scope}:parse-error`, { message: error.message, stdout: stdout.trim(), stderr: stderr.trim() });
        resolve({
          ok: false,
          error: `无法解析处理结果：${error.message}`,
          items: [],
        });
      }
    });
  });
}

ipcMain.handle("pdf:preview", async (_event, payload) => runPdfWorker({
  mode: "preview",
  file: payload?.file,
  page: payload?.page,
  options: { sourcePassword: payload?.sourcePassword || "" },
}, "pdf-preview"));

ipcMain.handle("pdf:check-password", async (_event, payload) => runPdfWorker({
  mode: "check-password",
  file: payload?.file,
  options: { sourcePassword: payload?.sourcePassword || "" },
}, "pdf-check-password"));

ipcMain.handle("pdf:preview-region", async (_event, payload) => runPdfWorker({
  mode: "preview-region",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
    scale: payload?.scale,
    clip: payload?.clip,
  },
}, "pdf-preview-region"));

ipcMain.handle("pdf:analyze-watermark-colors", async (_event, payload) => runPdfWorker({
  mode: "analyze-watermark-colors",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
    clip: payload?.clip,
    tolerance: payload?.tolerance,
  },
}, "pdf-analyze-watermark-colors"));

ipcMain.handle("pdf:process", async (_event, payload) => {
  return runPdfWorker(
    { ...payload, streamProgress: true },
    "pdf",
    (progress) => {
      if (!_event.sender.isDestroyed()) _event.sender.send("pdf:progress", progress);
    },
    (request) => requestProcessPassword(_event.sender, request),
  );
});

ipcMain.handle("update:check", async () => {
  return { ok: false, message: "已关闭在线更新，请使用网盘更新下载" };
});

ipcMain.handle("update:download", async () => {
  return { ok: false, message: "已关闭在线下载更新，请使用网盘更新下载" };
});

ipcMain.handle("update:install", () => {
  return { ok: false, message: "已关闭在线安装更新，请使用网盘更新下载" };
});
