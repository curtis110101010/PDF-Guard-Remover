const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net, clipboard } = require("electron");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const fs = require("fs");
const vm = require("vm");
const { createActivationManager, normalizeMachineCode } = require("./activation.cjs");

const isDev = !app.isPackaged;
let mainWindow;
let logPath;
const GITCODE_RAW_API_BASE = "https://api.gitcode.com/api/v5/repos/curtis110101010/pdf-guard-remover/raw";
const UPDATE_METADATA_URL = `${GITCODE_RAW_API_BASE}/update.json?ref=main`;
const UPDATE_METADATA_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const ANNOUNCEMENT_URL = `${GITCODE_RAW_API_BASE}/announcement.json5?ref=main`;
const MACHINE_BLACKLIST_URL = process.env.PDF_GUARD_MACHINE_BLACKLIST_URL
  || `${GITCODE_RAW_API_BASE}/machine-codes.txt?ref=main`;

function cacheBustedUrl(url, timestamp = Date.now()) {
  return `${url}${url.includes("?") ? "&" : "?"}t=${timestamp}`;
}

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

const activationManager = createActivationManager({
  getUserDataPath: () => app.getPath("userData"),
  getInstallDir: () => app.isPackaged ? path.dirname(process.execPath) : "",
  log: appendLog,
});
let reservedTrialExports = 0;
let machineBlacklistState = {
  checkedAt: 0,
  source: "none",
  blacklisted: false,
  reason: "",
};

function uniqueFilePaths(paths) {
  const seen = new Set();
  return paths.filter((filePath) => {
    const normalized = path.normalize(filePath).toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function machineBlacklistCachePaths() {
  const fileName = "machine-blacklist-cache.json";
  const paths = [path.join(app.getPath("userData"), fileName)];
  if (process.platform === "win32") {
    const programData = process.env.ProgramData || path.join(process.env.SystemDrive || "C:", "ProgramData");
    paths.push(path.join(programData, "PDF Guard Remover", fileName));
  } else if (process.platform === "darwin") {
    paths.push(path.join("/", "Library", "Application Support", "PDF Guard Remover", fileName));
    paths.push(path.join(os.homedir(), "Library", "Application Support", "PDF Guard Remover", fileName));
  } else {
    paths.push(path.join("/", "var", "lib", "pdf-guard-remover", fileName));
  }
  paths.push(path.join(path.dirname(process.execPath), fileName));
  return uniqueFilePaths(paths);
}

function readMachineBlacklistCache() {
  const paths = machineBlacklistCachePaths();
  let bestValue = null;
  for (const filePath of paths) {
    try {
      const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!value || typeof value.blacklisted !== "boolean") continue;
      if (!bestValue || Number(value.checkedAt || 0) > Number(bestValue.checkedAt || 0)) {
        bestValue = value;
      }
    } catch {
      // Try the paired cache locations before treating the blacklist cache as absent.
    }
  }
  if (!bestValue) return null;
  for (const targetPath of paths) {
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, JSON.stringify(bestValue), "utf8");
    } catch {
      // Mirroring to a read-only location is optional; reads continue from any valid copy.
    }
  }
  return bestValue.blacklisted ? bestValue : null;
}

function writeMachineBlacklistCache(machineCode, checkedAt, blacklisted = true) {
  const value = { machineCode, checkedAt, blacklisted: Boolean(blacklisted) };
  let wroteAny = false;
  for (const filePath of machineBlacklistCachePaths()) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
      wroteAny = true;
    } catch (error) {
      appendLog("activation:blacklist-cache-write-error", { path: filePath, message: error.message });
    }
  }
  return wroteAny;
}


function applyCachedMachineBlacklist(machineCode) {
  const cached = readMachineBlacklistCache();
  if (cached && cached.machineCode === machineCode && cached.blacklisted) {
    machineBlacklistState = {
      checkedAt: Number(cached.checkedAt) || Date.now(),
      source: "cache",
      blacklisted: true,
      reason: "当前机器码已被远程封禁",
    };
  }
  return machineBlacklistState;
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

function normalizeBlacklistMachineCodes(value) {
  const codes = [];
  const addCode = (candidate) => {
    const normalized = normalizeMachineCode(candidate);
    if (/^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(normalized)) codes.push(normalized);
  };

  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") addCode(item);
      else if (item && typeof item === "object") addCode(item.machineCode || item.code || item.id);
    }
    return new Set(codes);
  }
  if (value && typeof value === "object") {
    const list = value.machineCodes || value.blacklist || value.blocked || value.codes;
    if (Array.isArray(list)) return normalizeBlacklistMachineCodes(list);
  }
  if (typeof value === "string") {
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.replace(/#.*/, "").trim();
      if (trimmed) addCode(trimmed);
    }
  }
  return new Set(codes);
}

async function fetchMachineBlacklist(machineCode) {
  const now = Date.now();
  try {
    const response = await net.fetch(cacheBustedUrl(MACHINE_BLACKLIST_URL, now), {
      headers: { Accept: "text/plain, application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`黑名单服务返回 ${response.status}`);
    const contentType = response.headers.get("content-type") || "";
    const body = await response.text();
    let parsed = body;
    if (contentType.includes("json") || body.trim().startsWith("{") || body.trim().startsWith("[")) {
      parsed = JSON.parse(body);
    }
    const blacklist = normalizeBlacklistMachineCodes(parsed);
    machineBlacklistState = {
      checkedAt: now,
      source: "network",
      blacklisted: blacklist.has(machineCode),
      reason: blacklist.has(machineCode) ? "当前机器码已被远程封禁" : "",
    };
    if (machineBlacklistState.blacklisted) {
      writeMachineBlacklistCache(machineCode, now);
    } else {
      writeMachineBlacklistCache(machineCode, now, false);
    }
    appendLog("activation:blacklist", {
      source: "network",
      blacklisted: machineBlacklistState.blacklisted,
      count: blacklist.size,
    });
  } catch (error) {
    machineBlacklistState = {
      checkedAt: now,
      source: "error",
      blacklisted: applyCachedMachineBlacklist(machineCode).blacklisted,
      reason: applyCachedMachineBlacklist(machineCode).blacklisted ? "当前机器码已被远程封禁" : "",
    };
    appendLog("activation:blacklist-error", { message: error.message });
  }
  return machineBlacklistState;
}

let blacklistRefreshPromise = null;

async function getActivationStateWithBlacklist({ refreshBlacklist = false } = {}) {
  const state = await activationManager.getState();
  if (!machineBlacklistState.checkedAt) {
    applyCachedMachineBlacklist(state.machineCode);
  }
  if (refreshBlacklist || !machineBlacklistState.checkedAt) {
    void refreshMachineBlacklist();
  }
  return {
    ...state,
    blacklisted: machineBlacklistState.blacklisted,
    blacklistCheckedAt: machineBlacklistState.checkedAt,
    blacklistSource: machineBlacklistState.source,
    blacklistReason: machineBlacklistState.reason,
  };
}

function refreshMachineBlacklist() {
  if (blacklistRefreshPromise) return blacklistRefreshPromise;
  blacklistRefreshPromise = (async () => {
    const state = await activationManager.getState();
    await fetchMachineBlacklist(state.machineCode);
    const refreshed = await getActivationStateWithBlacklist();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("activation:state-changed", refreshed);
    }
  })().finally(() => {
    blacklistRefreshPromise = null;
  });
  return blacklistRefreshPromise;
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
    const response = await net.fetch(cacheBustedUrl(UPDATE_METADATA_URL, now), {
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

function parseAnnouncementData(rawText) {
  const trimmed = typeof rawText === "string" ? rawText.trim() : "";
  if (!trimmed) throw new Error("公告内容为空");
  try {
    return JSON.parse(trimmed);
  } catch {
    const sandbox = Object.create(null);
    return vm.runInNewContext(`(${trimmed})`, sandbox, { timeout: 1000 });
  }
}

function normalizeAnnouncement(value) {
  if (!value || typeof value !== "object") throw new Error("公告格式无效");
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const content = typeof value.content === "string" ? value.content.trim() : "";
  if (!title || !content) throw new Error("公告内容不完整");
  return {
    title,
    content,
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : "",
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
  };
}

async function getAnnouncement() {
  try {
    const response = await net.fetch(cacheBustedUrl(ANNOUNCEMENT_URL), {
      headers: { Accept: "text/plain, application/json, */*", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`公告服务返回 ${response.status}`);
    const rawText = await response.text();
    const announcement = normalizeAnnouncement(parseAnnouncementData(rawText));
    appendLog("announcement:fetch", { title: announcement.title });
    return { ok: true, ...announcement };
  } catch (error) {
    appendLog("announcement:fetch-error", { message: error.message });
    return { ok: false, message: "暂时无法获取公告" };
  }
}

function announcementDismissPath() {
  return path.join(app.getPath("userData"), "announcement-dismiss.json");
}

function getAnnouncementDismissal() {
  try {
    const value = JSON.parse(fs.readFileSync(announcementDismissPath(), "utf8"));
    if (value && typeof value.dismissedUntil === "string") {
      return { ok: true, dismissedUntil: value.dismissedUntil };
    }
  } catch {
    // Missing or invalid dismissal data means auto-show is allowed.
  }
  return { ok: true, dismissedUntil: "" };
}

function setAnnouncementDismissal(_event, dismissedUntil) {
  const normalized = typeof dismissedUntil === "string" ? dismissedUntil : "";
  try {
    const targetPath = announcementDismissPath();
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(
      targetPath,
      JSON.stringify({ dismissedUntil: normalized, updatedAt: new Date().toISOString() }, null, 2),
      "utf8",
    );
    return { ok: true, dismissedUntil: normalized };
  } catch (error) {
    appendLog("announcement:dismiss-write-error", { message: error.message });
    return { ok: false, message: "保存公告显示设置失败" };
  }
}

function revealWindow(win) {
  if (!win || win.isDestroyed() || win.isVisible()) return;
  if (win.startupRevealTimer) {
    clearTimeout(win.startupRevealTimer);
    win.startupRevealTimer = null;
  }
  win.show();
}

function getAppIconPath() {
  const candidates = [
    path.join(__dirname, "icon.ico"),
    path.join(__dirname, "icon.png"),
    path.join(__dirname, "../build/icon.ico"),
    path.join(__dirname, "../build/icon.png"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function createWindow() {
  const appIcon = getAppIconPath();
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    useContentSize: true,
    minWidth: 960,
    minHeight: 720,
    show: false,
    title: "PDF Guard Remover",
    backgroundColor: "#070a0c",
    ...(appIcon ? { icon: appIcon } : {}),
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
  win.startupRevealTimer = setTimeout(() => revealWindow(win), 10000);
  win.once("closed", () => {
    if (win.startupRevealTimer) clearTimeout(win.startupRevealTimer);
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  void refreshMachineBlacklist();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

function scanPdfFilesRecursively(targetPath, maxDepth = 25) {
  const results = [];
  function traverse(currentDir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      try {
        if (entry.isDirectory()) {
          traverse(fullPath, depth + 1);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) {
          results.push(fullPath);
        }
      } catch {
        // Skip inaccessible entries
      }
    }
  }

  try {
    if (!fs.existsSync(targetPath)) return results;
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      traverse(targetPath, 0);
    } else if (stat.isFile() && targetPath.toLowerCase().endsWith(".pdf")) {
      results.push(targetPath);
    }
  } catch {}
  return results;
}

function expandPdfPaths(rawPaths) {
  const allPdfs = [];
  const seen = new Set();
  for (const rawPath of rawPaths || []) {
    if (!rawPath || typeof rawPath !== "string") continue;
    const found = scanPdfFilesRecursively(rawPath);
    for (const file of found) {
      const norm = path.normalize(file).toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        allPdfs.push(path.normalize(file));
      }
    }
  }
  return allPdfs;
}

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

ipcMain.handle("dialog:select-pdf-folders", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: "选择包含 PDF 文件的文件夹",
    properties: ["openDirectory", "multiSelections"],
  };
  appendLog("dialog:select-pdf-folders:start", { hasOwner: Boolean(owner) });
  try {
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) {
      return { canceled: true, files: [], folderCount: 0 };
    }
    const files = expandPdfPaths(result.filePaths);
    appendLog("dialog:select-pdf-folders:close", {
      canceled: false,
      folderCount: result.filePaths.length,
      fileCount: files.length,
    });
    return {
      canceled: false,
      files,
      folderCount: result.filePaths.length,
    };
  } catch (error) {
    appendLog("dialog:select-pdf-folders:error", { message: error.message });
    throw error;
  }
});

ipcMain.handle("pdf:expand-paths", async (_event, paths) => {
  return expandPdfPaths(paths);
});

ipcMain.handle("dialog:save-pdf", async (event, defaultName = "output.pdf") => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: "导出 PDF 文件",
    defaultPath: defaultName,
    filters: [{ name: "PDF 文件 (*.pdf)", extensions: ["pdf"] }],
  };
  try {
    const result = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options);
    return {
      canceled: result.canceled,
      filePath: result.canceled ? undefined : result.filePath,
    };
  } catch (error) {
    appendLog("dialog:save-pdf:error", { message: error.message });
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

ipcMain.handle("shell:show-item-in-folder", async (_event, targetPath) => {
  if (targetPath && fs.existsSync(targetPath)) {
    shell.showItemInFolder(targetPath);
    return { ok: true };
  }
  return { ok: false, message: "文件不存在" };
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
  name: "PDF Guard Remover",
  version: app.getVersion(),
}));

ipcMain.on("app:startup-ready", (event) => {
  revealWindow(BrowserWindow.fromWebContents(event.sender));
});

ipcMain.handle("activation:get-state", async () => getActivationStateWithBlacklist());

ipcMain.handle("activation:activate", async (_event, licenseKey) => {
  const response = await activationManager.activate(licenseKey);
  return {
    ...response,
    state: response.state ? await getActivationStateWithBlacklist() : response.state,
  };
});

ipcMain.handle("update:metadata", async (_event, force) => getUpdateMetadata(Boolean(force)));


ipcMain.handle("announcement:get", getAnnouncement);
ipcMain.handle("announcement:dismissal:get", getAnnouncementDismissal);
ipcMain.handle("announcement:dismissal:set", setAnnouncementDismissal);
ipcMain.handle("clipboard:read-text", () => clipboard.readText());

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
  if (scope === "pdf-preview" || scope === "pdf-preview-effect") return `[preview response ${stdout.length} bytes]`;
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

let daemonWorker = null;
let daemonRequestId = 0;
const daemonPendingRequests = new Map();
let daemonBuffer = "";
let currentBatchChild = null;
let daemonWorkerScriptMtime = 0;

function getPythonCommand() {
  const venvPythonWin = path.join(__dirname, "../.venv/Scripts/python.exe");
  const venvPythonPosix = path.join(__dirname, "../.venv/bin/python");
  if (fs.existsSync(venvPythonWin)) return venvPythonWin;
  if (fs.existsSync(venvPythonPosix)) return venvPythonPosix;
  return "python";
}

function getWorkerPath() {
  const packagedWorkerName = process.platform === "win32" ? "pdf-worker.exe" : "pdf-worker";
  return isDev
    ? { command: getPythonCommand(), args: [path.join(__dirname, "../scripts/pdf_worker.py")] }
    : { command: path.join(process.resourcesPath, packagedWorkerName), args: [] };
}

function getDaemonWorker() {
  if (isDev) {
    const scriptPath = path.join(__dirname, "../scripts/pdf_worker.py");
    try {
      const mtime = fs.statSync(scriptPath).mtimeMs;
      if (daemonWorker && daemonWorkerScriptMtime && mtime > daemonWorkerScriptMtime) {
        appendLog("daemon-worker:restarting-due-to-script-change", { scriptPath });
        try {
          daemonWorker.kill();
        } catch {}
        daemonWorker = null;
      }
      daemonWorkerScriptMtime = mtime;
    } catch {}
  }
  if (daemonWorker && !daemonWorker.killed && daemonWorker.exitCode === null) {
    return daemonWorker;
  }
  const workerPath = getWorkerPath();
  const child = spawn(workerPath.command, [...workerPath.args, "--daemon"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
    },
  });

  daemonBuffer = "";
  child.stdout.on("data", (data) => {
    daemonBuffer += data.toString("utf8");
    const lines = daemonBuffer.split(/\r?\n/);
    daemonBuffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === "response" && msg.id && daemonPendingRequests.has(msg.id)) {
          const req = daemonPendingRequests.get(msg.id);
          daemonPendingRequests.delete(msg.id);
          req.resolve(msg.payload);
        }
      } catch (err) {
        appendLog("daemon-worker:stdout-parse-error", { error: err.message, line });
      }
    }
  });

  child.stderr.on("data", (data) => {
    appendLog("daemon-worker:stderr", { data: data.toString("utf8") });
  });

  child.on("error", (err) => {
    appendLog("daemon-worker:error", { error: err.message });
  });

  child.on("close", (code) => {
    appendLog("daemon-worker:close", { code });
    for (const [id, req] of daemonPendingRequests.entries()) {
      req.resolve({ ok: false, error: "Daemon worker 退出", items: [] });
    }
    daemonPendingRequests.clear();
    daemonWorker = null;
  });

  daemonWorker = child;
  return daemonWorker;
}

async function runDaemonWorker(payload, scope = "daemon-pdf") {
  const reqId = `req_${++daemonRequestId}_${Date.now()}`;
  return new Promise((resolve) => {
    try {
      const worker = getDaemonWorker();
      daemonPendingRequests.set(reqId, { resolve, scope });
      worker.stdin.write(`${JSON.stringify({ id: reqId, payload })}\n`);
    } catch (err) {
      daemonPendingRequests.delete(reqId);
      resolve({ ok: false, error: err.message, items: [] });
    }
  });
}

function cancelCurrentTask() {
  if (currentBatchChild && !currentBatchChild.killed) {
    try {
      currentBatchChild.kill("SIGTERM");
      appendLog("pdf:task-cancelled", { pid: currentBatchChild.pid });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: false, error: "没有正在运行的任务" };
}

app.on("before-quit", () => {
  if (daemonWorker && !daemonWorker.killed) {
    try {
      daemonWorker.kill("SIGKILL");
    } catch {}
  }
});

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
  const workerPath = getWorkerPath();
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

  if (scope === "pdf") {
    currentBatchChild = child;
  }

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
      if (currentBatchChild === child) currentBatchChild = null;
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
          error: stderr.trim() || "PDF 处理进程已结束或被取消",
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

ipcMain.handle("pdf:preview", async (_event, payload) => runDaemonWorker({
  mode: "preview",
  file: payload?.file,
  page: payload?.page,
  options: { sourcePassword: payload?.sourcePassword || "" },
}, "pdf-preview"));

ipcMain.handle("pdf:check-password", async (_event, payload) => runDaemonWorker({
  mode: "check-password",
  file: payload?.file,
  options: { sourcePassword: payload?.sourcePassword || "" },
}, "pdf-check-password"));

ipcMain.handle("pdf:preview-region", async (_event, payload) => runDaemonWorker({
  mode: "preview-region",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
    scale: payload?.scale,
    clip: payload?.clip,
  },
}, "pdf-preview-region"));

ipcMain.handle("pdf:analyze-watermark-colors", async (_event, payload) => runDaemonWorker({
  mode: "analyze-watermark-colors",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
    clip: payload?.clip,
    tolerance: payload?.tolerance,
    hardWatermarkQuality: payload?.quality,
  },
}, "pdf-analyze-watermark-colors"));

ipcMain.handle("pdf:analyze-soft-watermark-targets", async (_event, payload) => runDaemonWorker({
  mode: "analyze-soft-watermark-targets",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
  },
}, "pdf-analyze-soft-watermark-targets"));

ipcMain.handle("pdf:extract-non-primary-images", async (_event, payload) => runDaemonWorker({
  mode: "extract-non-primary-images",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
  },
}, "pdf-extract-non-primary-images"));

ipcMain.handle("pdf:preview-effect", async (_event, payload) => runDaemonWorker({
  mode: "preview-effect",
  file: payload?.file,
  page: payload?.page,
  processMode: payload?.processMode,
  options: {
    ...(payload?.options || {}),
    sourcePassword: payload?.sourcePassword || payload?.options?.sourcePassword || "",
    processMode: payload?.processMode,
  },
}, "pdf-preview-effect"));

ipcMain.handle("pdf:cancel-task", async () => cancelCurrentTask());

ipcMain.handle("pdf:process", async (_event, payload) => {
  await refreshMachineBlacklist();
  const activationState = await getActivationStateWithBlacklist();
  if (activationState.blacklisted) {
    return {
      ok: false,
      error: activationState.blacklistReason || "当前设备已被封禁，无法继续处理 PDF",
      items: [],
      activationState,
    };
  }
  const requestedFiles = Array.isArray(payload?.files) ? payload.files : [];
  let reservation = 0;
  if (!activationState.activated) {
    const available = Math.max(0, activationState.trialRemaining - reservedTrialExports);
    if (requestedFiles.length > available) {
      return {
        ok: false,
        error: available > 0
          ? `未激活版本还可试用导出 ${available} 个文件，请减少本次任务数量或先激活软件`
          : `未激活版本的 ${activationState.trialLimit} 次试用导出额度已用完，请先激活软件（可使用效果预览功能免费预览）`,
        items: [],
        activationState,
      };
    }
    reservation = requestedFiles.length;
    reservedTrialExports += reservation;
  }

  try {
    const result = await runPdfWorker(
      { ...payload, streamProgress: true },
      "pdf",
      (progress) => {
        if (!_event.sender.isDestroyed()) _event.sender.send("pdf:progress", progress);
      },
      (request) => requestProcessPassword(_event.sender, request),
    );
    const successfulExports = (result.items || []).filter((item) => item.ok && item.output).length;
    let nextActivationState = activationState;
    if (!activationState.activated && successfulExports > 0) {
      await activationManager.recordExports(successfulExports);
      nextActivationState = await getActivationStateWithBlacklist();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("activation:state-changed", nextActivationState);
      }
    }
    return { ...result, activationState: nextActivationState };
  } finally {
    reservedTrialExports = Math.max(0, reservedTrialExports - reservation);
  }
});

ipcMain.handle("update:check", async () => {
  return { ok: false, message: "已关闭在线更新，请使用更新下载" };
});

ipcMain.handle("update:download", async () => {
  return { ok: false, message: "已关闭在线下载更新，请使用更新下载" };
});

ipcMain.handle("update:install", () => {
  return { ok: false, message: "已关闭在线安装更新，请使用更新下载" };
});
