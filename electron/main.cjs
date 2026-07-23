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
  return {
    ...payload,
    options: {
      ...(payload.options || {}),
      sourcePassword: payload.options?.sourcePassword ? "***" : "",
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
        throw new Error(`更新服务未公开访问（${response.status}），请检查 EdgeOne 项目的访问权限`);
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

ipcMain.handle("pdf:process", async (_event, payload) => {
  const packagedWorkerName = process.platform === "win32" ? "pdf-worker.exe" : "pdf-worker";
  const workerPath = isDev
    ? { command: "python", args: [path.join(__dirname, "../scripts/pdf_worker.py")] }
    : { command: path.join(process.resourcesPath, packagedWorkerName), args: [] };
  appendLog("pdf:start", {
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
  child.stdout.on("data", (data) => {
    stdoutChunks.push(data);
  });
  child.stderr.on("data", (data) => {
    stderrChunks.push(data);
  });
  child.on("error", (error) => {
    appendLog("pdf:spawn-error", { message: error.message, stack: error.stack });
  });
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();

  return await new Promise((resolve) => {
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      appendLog("pdf:close", {
        code,
        stdout: stdout.trim(),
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
        const parsed = JSON.parse(stdout);
        appendLog("pdf:result", parsed);
        resolve(parsed);
      } catch (error) {
        appendLog("pdf:parse-error", { message: error.message, stdout: stdout.trim(), stderr: stderr.trim() });
        resolve({
          ok: false,
          error: `无法解析处理结果：${error.message}`,
          items: [],
        });
      }
    });
  });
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
