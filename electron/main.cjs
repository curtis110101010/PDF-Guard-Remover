const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net, clipboard } = require("electron");
const crypto = require("crypto");
const https = require("https");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const fs = require("fs");
const vm = require("vm");
const { createActivationManager, normalizeMachineCode } = require("./activation.cjs");
const { createCloudAuthManager } = require("./cloud-auth.cjs");
const { createAppUpdater } = require("./updater.cjs");

const isDev = !app.isPackaged;
let mainWindow;
let logPath;
const GITCODE_RAW_DIRECT_BASE = "https://raw.gitcode.com/curtis110101010/pdf-guard-remover/raw/main";
const GITCODE_RAW_API_BASE = "https://api.gitcode.com/api/v5/repos/curtis110101010/pdf-guard-remover/raw";

const ANNOUNCEMENT_URLS = [
  `${GITCODE_RAW_DIRECT_BASE}/announcement.json5`,
  `${GITCODE_RAW_API_BASE}/announcement.json5?ref=main`,
];
const MACHINE_BLACKLIST_URLS = (!app.isPackaged && process.env.PDF_GUARD_MACHINE_BLACKLIST_URL)
  ? [process.env.PDF_GUARD_MACHINE_BLACKLIST_URL]
  : [
      `${GITCODE_RAW_DIRECT_BASE}/machine-codes.txt`,
      `${GITCODE_RAW_API_BASE}/machine-codes.txt?ref=main`,
    ];
const WORKER_IPC_SECRET = "pdfgr-worker-ipc-hmac-2026-9f4c2b8e7a1d6035";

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
  allowOverrides: !app.isPackaged,
  log: appendLog,
});
let reservedTrialExports = 0;
let machineBlacklistState = {
  checkedAt: 0,
  source: "none",
  blacklisted: false,
  reason: "",
};

function notifyActivationStateChanged(state) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("activation:state-changed", state);
  }
}

function notifySessionEvent(event) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("auth:session-event", event);
  }
}

const cloudAuthManager = createCloudAuthManager({
  activationManager,
  getUserDataPath: () => app.getPath("userData"),
  allowOverrides: !app.isPackaged,
  fetchImpl: (...args) => net.fetch(...args),
  onSessionEvent: (event) => {
    notifySessionEvent(event);
  },
  onStateChanged: (state) => {
    notifyActivationStateChanged(enrichStateWithBlacklist(state));
  },
  log: appendLog,
});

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
  const masked = {
    ...payload,
    options: {
      ...(payload.options || {}),
      sourcePassword: payload.options?.sourcePassword ? "***" : "",
      sourcePasswords: Object.fromEntries(Object.keys(sourcePasswords).map((file) => [file, "***"])),
    },
  };
  if (payload._workerAuth) {
    masked._workerAuth = {
      proofType: payload._workerAuth.proofType || "unknown",
      masked: true,
    };
  }
  return masked;
}

function createWorkerIpcToken() {
  const ts = Date.now();
  const nonce = crypto.randomBytes(12).toString("hex");
  const sig = crypto
    .createHmac("sha256", WORKER_IPC_SECRET)
    .update(`pdfgr-ipc-v1|${ts}|${nonce}`)
    .digest("hex");
  return { ts, nonce, sig };
}

async function buildWorkerAuthProof(activationState) {
  const base = {
    ipc: createWorkerIpcToken(),
    machineCode: activationState?.machineCode || "",
  };
  if (activationState?.activated && activationState?.authMode === "cloud") {
    const session = cloudAuthManager.readSession();
    return {
      ...base,
      proofType: "cloud_lease",
      leaseToken: typeof session?.offlineLease === "string" ? session.offlineLease : "",
    };
  }
  if (activationState?.activated && activationState?.authMode === "legacy_offline") {
    const legacyInfo = await activationManager.getLegacyLicenseInfo();
    return {
      ...base,
      proofType: "legacy_license",
      licenseKey: typeof legacyInfo?.licenseKey === "string" ? legacyInfo.licenseKey : "",
    };
  }
  return {
    ...base,
    proofType: "trial",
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

async function fetchTextWithFallback(urls, headers) {
  const now = Date.now();
  let lastError = null;
  for (const url of urls) {
    try {
      const response = await net.fetch(cacheBustedUrl(url, now), {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`服务返回 ${response.status}`);
      return {
        contentType: response.headers.get("content-type") || "",
        body: await response.text(),
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("网络请求失败");
}

async function fetchMachineBlacklist(machineCode) {
  const now = Date.now();
  try {
    const { contentType, body } = await fetchTextWithFallback(MACHINE_BLACKLIST_URLS, {
      Accept: "text/plain, application/json",
      "Cache-Control": "no-cache",
    });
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
let remoteOfflineGrantPromise = null;
let startupSyncAndClaimPromise = null;

async function tryAutoClaimRemoteOfflineGrant() {
  if (remoteOfflineGrantPromise) return remoteOfflineGrantPromise;
  remoteOfflineGrantPromise = (async () => {
    try {
      const currentState = await cloudAuthManager.getState();
      if (currentState?.loggedIn && currentState?.authMode === "cloud" && currentState?.activated && currentState?.permanent) {
        return false;
      }
      const legacyInfo = await activationManager.getLegacyLicenseInfo();
      if (legacyInfo.hasLegacyLicense) {
        return false;
      }
      const claimRes = await cloudAuthManager.claimRemoteOfflineGrant(legacyInfo.machineCode);
      if (!claimRes?.ok || !claimRes.granted || !claimRes.licenseKey) {
        return false;
      }
      const activateRes = await activationManager.activate(claimRes.licenseKey);
      if (!activateRes?.ok) {
        appendLog("activation:remote-offline-grant-verify-failed", {
          machineCode: legacyInfo.machineCode,
          error: activateRes?.error || "激活密钥验证失败",
        });
        return false;
      }
      appendLog("activation:remote-offline-grant-claimed", {
        machineCode: legacyInfo.machineCode,
        grantId: claimRes.grantId || "",
      });
      const updatedState = await getActivationStateWithBlacklist();
      notifyActivationStateChanged(updatedState);
      return true;
    } catch (error) {
      appendLog("activation:remote-offline-grant-error", { message: error?.message || String(error) });
      return false;
    }
  })().finally(() => {
    remoteOfflineGrantPromise = null;
  });
  return remoteOfflineGrantPromise;
}

function enrichStateWithBlacklist(state) {
  if (!state || typeof state !== "object") return state;
  if (!machineBlacklistState.checkedAt && state.machineCode) {
    applyCachedMachineBlacklist(state.machineCode);
  }
  return {
    ...state,
    blacklisted: machineBlacklistState.blacklisted,
    blacklistCheckedAt: machineBlacklistState.checkedAt,
    blacklistSource: machineBlacklistState.source,
    blacklistReason: machineBlacklistState.reason,
  };
}

async function getActivationStateWithBlacklist({ refreshBlacklist = false } = {}) {
  const state = await cloudAuthManager.getState();
  if (!machineBlacklistState.checkedAt) {
    applyCachedMachineBlacklist(state.machineCode);
  }
  if (refreshBlacklist || !machineBlacklistState.checkedAt) {
    void refreshMachineBlacklist();
  }
  return enrichStateWithBlacklist(state);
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

const appUpdater = createAppUpdater({
  getUserDataPath: () => app.getPath("userData"),
  getCurrentVersion: () => app.getVersion(),
  allowEnvOverrides: !app.isPackaged,
  fetchUpdateAnnouncement: () => cloudAuthManager.fetchUpdateAnnouncement(),
  openPath: (targetPath) => shell.openPath(targetPath),
  showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
  quitApp: () => app.quit(),
  log: appendLog,
});

function notifyUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update:status", payload);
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
  return cloudAuthManager.fetchAnnouncement({
    fallback: async () => {
      const { body: rawText } = await fetchTextWithFallback(ANNOUNCEMENT_URLS, {
        Accept: "text/plain, application/json, */*",
        "Cache-Control": "no-cache",
      });
      const announcement = normalizeAnnouncement(parseAnnouncementData(rawText));
      appendLog("announcement:fetch", { source: "gitcode-fallback", title: announcement.title });
      return { ok: true, enabled: true, ...announcement };
    },
  });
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

function runStartupSyncAndClaim() {
  if (startupSyncAndClaimPromise) return startupSyncAndClaimPromise;
  startupSyncAndClaimPromise = (async () => {
    try {
      await cloudAuthManager.startupSync();
    } catch {
      // Ignore startup sync errors; local cached state remains available
    }
    await tryAutoClaimRemoteOfflineGrant();
  })().finally(() => {
    startupSyncAndClaimPromise = null;
  });
  return startupSyncAndClaimPromise;
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  void refreshMachineBlacklist();
  void runStartupSyncAndClaim();
  appUpdater.cleanupOldUpdates();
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

ipcMain.handle("dialog:select-dictionary", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: "选择密码字典文件（每行一个候选密码）",
    properties: ["openFile"],
    filters: [
      { name: "文本字典", extensions: ["txt", "dic", "lst", "csv"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  };
  const result = owner
    ? await dialog.showOpenDialog(owner, options)
    : await dialog.showOpenDialog(options);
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

function is64BitRuntime() {
  return process.arch === "x64" || process.arch === "arm64";
}

const AI_UNSUPPORTED_32BIT_REASON =
  "硬水印 AI 修复清除仅支持 64 位系统，当前为 32 位版本，请使用色阶差或框选色阶模式，或在 64 位电脑上安装 64 位版本";

function getConfigPath() {
  if (app.isPackaged) {
    const portableDir = path.dirname(process.execPath);
    try {
      fs.accessSync(portableDir, fs.constants.W_OK);
      return path.join(portableDir, "config.json");
    } catch {
      // Fall back to userData if install directory is read-only (e.g. Program Files).
    }
  }
  return path.join(app.getPath("userData"), "config.json");
}

function sanitizeUserConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next = { ...raw };
  // 软水印 5 类清理目标为单批任务筛选状态，不从历史配置恢复，避免上次预览/任务残留导致后续导入文件全部未勾选
  delete next.removeTiledText;
  delete next.removeBackgroundImages;
  delete next.removeOcgLayers;
  delete next.removeFooterImages;
  delete next.removeWatermarkAnnots;
  delete next.softWatermarkCustomTargets;
  if (typeof next.outputDir === "string" && next.outputDir) {
    try {
      if (!fs.existsSync(next.outputDir) || !fs.statSync(next.outputDir).isDirectory()) {
        next.outputDir = "";
      }
    } catch {
      next.outputDir = "";
    }
  }
  if (typeof next.customLamaModelPath === "string" && next.customLamaModelPath) {
    try {
      const stat = fs.statSync(next.customLamaModelPath);
      if (!stat.isFile() || stat.size <= 50 * 1024 * 1024) {
        next.customLamaModelPath = "";
      }
    } catch {
      next.customLamaModelPath = "";
    }
  }
  return next;
}

function readUserConfig() {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return sanitizeUserConfig(parsed);
  } catch (error) {
    appendLog("config:read-error", { path: cfgPath, message: error.message });
    return {};
  }
}

function writeUserConfig(partial) {
  const cfgPath = getConfigPath();
  try {
    const current = readUserConfig();
    const merged = sanitizeUserConfig({ ...current, ...(partial && typeof partial === "object" ? partial : {}) });
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const tmpPath = `${cfgPath}.tmp_${process.pid}_${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), "utf8");
      fs.renameSync(tmpPath, cfgPath);
    } catch {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), "utf8");
    }
    return { ok: true, config: merged };
  } catch (error) {
    appendLog("config:write-error", { path: cfgPath, message: error.message });
    return { ok: false, error: error.message };
  }
}

ipcMain.handle("app:get-info", () => ({
  name: "PDF Guard Remover",
  version: app.getVersion(),
  arch: process.arch,
  is64Bit: is64BitRuntime(),
  aiSupported: is64BitRuntime(),
}));

ipcMain.handle("config:get", () => ({
  ok: true,
  config: readUserConfig(),
}));

ipcMain.handle("config:set", (_event, partial) => writeUserConfig(partial));

ipcMain.on("app:startup-ready", (event) => {
  revealWindow(BrowserWindow.fromWebContents(event.sender));
});

ipcMain.handle("activation:get-state", async () => {
  const pending = startupSyncAndClaimPromise || remoteOfflineGrantPromise;
  if (pending) {
    await Promise.race([
      pending.catch(() => false),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  }
  return getActivationStateWithBlacklist();
});

ipcMain.handle("activation:activate", async (_event, licenseKey) => {
  const response = await activationManager.activate(licenseKey);
  return {
    ...response,
    state: response.state ? await getActivationStateWithBlacklist() : response.state,
  };
});

ipcMain.handle("auth:register", async (_event, payload) => {
  const res = await cloudAuthManager.register(payload?.email, payload?.password);
  return {
    ...res,
    state: enrichStateWithBlacklist(res.state),
  };
});

ipcMain.handle("auth:login", async (_event, payload) => {
  const res = await cloudAuthManager.login(payload?.email, payload?.password);
  return {
    ...res,
    state: enrichStateWithBlacklist(res.state),
  };
});

ipcMain.handle("auth:logout", async () => {
  const res = await cloudAuthManager.logout();
  return {
    ...res,
    state: enrichStateWithBlacklist(res.state),
  };
});

ipcMain.handle("auth:send-reset-code", async (_event, payload) => {
  return cloudAuthManager.sendResetCode(payload?.email);
});

ipcMain.handle("auth:reset-password", async (_event, payload) => {
  return cloudAuthManager.resetPassword(payload?.email, payload?.code, payload?.newPassword);
});

ipcMain.handle("auth:redeem-card", async (_event, payload) => {
  const res = await cloudAuthManager.redeemCard(payload?.code);
  return {
    ...res,
    state: enrichStateWithBlacklist(res.state),
  };
});

ipcMain.handle("auth:migrate-legacy", async () => {
  const res = await cloudAuthManager.migrateLegacy();
  return {
    ...res,
    state: enrichStateWithBlacklist(res.state),
  };
});

ipcMain.handle("auth:refresh-state", async () => {
  const state = await cloudAuthManager.refreshState();
  const claimed = await tryAutoClaimRemoteOfflineGrant();
  if (claimed) {
    return getActivationStateWithBlacklist();
  }
  return enrichStateWithBlacklist(state);
});

ipcMain.handle("update:metadata", async (_event, force) => appUpdater.getUpdateMetadata(Boolean(force)));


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
  if (isDev) {
    return { command: getPythonCommand(), args: [path.join(__dirname, "../scripts/pdf_worker.py")] };
  }
  const onedirPath = path.join(process.resourcesPath, "pdf-worker", packagedWorkerName);
  if (fs.existsSync(onedirPath)) {
    return { command: onedirPath, args: [] };
  }
  return { command: path.join(process.resourcesPath, packagedWorkerName), args: [] };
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
      PDF_GUARD_WORKER_ENFORCE_AUTH: "1",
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
      const pid = currentBatchChild.pid;
      if (process.platform === "win32" && pid) {
        try {
          const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.on("error", () => {
            try { currentBatchChild?.kill("SIGTERM"); } catch {}
          });
        } catch {
          currentBatchChild.kill("SIGTERM");
        }
      } else {
        currentBatchChild.kill("SIGTERM");
      }
      appendLog("pdf:task-cancelled", { pid });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: false, error: "没有正在运行的任务" };
}

app.on("before-quit", () => {
  cloudAuthManager.stopHeartbeatTimer();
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
      PDF_GUARD_WORKER_ENFORCE_AUTH: "1",
    },
  });

  if (scope === "pdf" || scope === "pdf-recover") {
    // 密码找回与批处理都允许通过 cancelCurrentTask 终止，二者不会同时运行。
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

ipcMain.handle("pdf:encryption-info", async (_event, file) => runDaemonWorker({
  mode: "encryption-info",
  file,
}, "pdf-encryption-info"));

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
    excludeDarkText: payload?.excludeDarkText,
  },
}, "pdf-analyze-watermark-colors"));

ipcMain.handle("pdf:analyze-soft-watermark-targets", async (_event, payload) => runDaemonWorker({
  mode: "analyze-soft-watermark-targets",
  file: payload?.file,
  page: payload?.page,
  options: {
    sourcePassword: payload?.sourcePassword || "",
    softWatermarkKeywords: payload?.softWatermarkKeywords,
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

ipcMain.handle("pdf:preview-effect", async (_event, payload) => {
  const modelInfo = resolveLamaModel(payload?.options?.lamaModelPath);
  return runDaemonWorker({
    mode: "preview-effect",
    file: payload?.file,
    page: payload?.page,
    processMode: payload?.processMode,
    options: {
      ...(payload?.options || {}),
      lamaModelPath: modelInfo.exists ? modelInfo.path : (payload?.options?.lamaModelPath || ""),
      sourcePassword: payload?.sourcePassword || payload?.options?.sourcePassword || "",
      processMode: payload?.processMode,
    },
  }, "pdf-preview-effect");
});

ipcMain.handle("pdf:cancel-task", async () => cancelCurrentTask());

// 找回打开密码：不产生导出文件，独立于试用额度；进度走专用事件，避免污染任务列表进度。
// 未激活版本单次找回最长 300 秒，在此处强制收口，避免仅靠前端限制被绕过。
const RECOVER_TIME_LIMIT_ACTIVATED = 86400;
const RECOVER_TIME_LIMIT_TRIAL = 300;

ipcMain.handle("pdf:recover-password", async (_event, payload) => {
  const file = typeof payload?.file === "string" ? payload.file : "";
  if (!file) return { ok: false, error: "请先选择需要找回密码的 PDF 文件" };
  let activationState = null;
  let activated = false;
  try {
    activationState = await getActivationStateWithBlacklist();
    activated = Boolean(activationState?.activated);
  } catch {
    activated = false;
  }
  const ceiling = activated ? RECOVER_TIME_LIMIT_ACTIVATED : RECOVER_TIME_LIMIT_TRIAL;
  const requested = Number(payload?.options?.recoverTimeLimitSeconds);
  const timeLimit = Number.isFinite(requested) && requested > 0 ? requested : ceiling;
  const options = {
    ...(payload?.options || {}),
    recoverTimeLimitSeconds: Math.max(1, Math.min(ceiling, timeLimit)),
  };
  const workerAuth = await buildWorkerAuthProof(activationState);
  return runPdfWorker(
    {
      mode: "recover-password",
      file,
      options,
      streamProgress: true,
      _workerAuth: workerAuth,
    },
    "pdf-recover",
    (progress) => {
      if (!_event.sender.isDestroyed()) _event.sender.send("pdf:recover-progress", progress);
    },
    null,
  );
});

ipcMain.handle("pdf:cancel-recover", async () => cancelCurrentTask());

ipcMain.handle("pdf:process", async (_event, payload) => {
  await refreshMachineBlacklist();
  const exportAccess = await cloudAuthManager.checkExportAccess();
  const activationState = enrichStateWithBlacklist(exportAccess.state);
  if (activationState.blacklisted) {
    return {
      ok: false,
      error: activationState.blacklistReason || "当前设备已被封禁，无法继续处理 PDF",
      items: [],
      activationState,
    };
  }
  if (!exportAccess.allowed && !exportAccess.trialEligible) {
    return {
      ok: false,
      error: exportAccess.error || "无法连接激活服务器，请检查网络连接后重试",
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
          : `未激活版本的 ${activationState.trialLimit} 次试用导出额度已用完，请先登录账号并兑换卡密激活（可使用效果预览功能免费预览）`,
        items: [],
        activationState,
      };
    }
    reservation = requestedFiles.length;
    reservedTrialExports += reservation;
  }

  const workerAuth = await buildWorkerAuthProof(activationState);
  const modelInfo = resolveLamaModel(payload?.options?.lamaModelPath);
  try {
    const result = await runPdfWorker(
      {
        ...payload,
        streamProgress: true,
        _workerAuth: workerAuth,
        options: {
          ...(payload?.options || {}),
          lamaModelPath: modelInfo.exists ? modelInfo.path : (payload?.options?.lamaModelPath || ""),
        },
      },
      "pdf",
      (progress) => {
        if (!_event.sender.isDestroyed()) _event.sender.send("pdf:progress", progress);
      },
      (request) => requestProcessPassword(_event.sender, request),
    );
    const successfulExports = (result.items || []).filter((item) => item.ok && item.output).length;
    let nextActivationState = activationState;
    if (!activationState.activated && successfulExports > 0) {
      const refreshedBeforeRecord = await getActivationStateWithBlacklist();
      const targetTrialUsed = Math.min(
        activationState.trialLimit,
        activationState.trialUsed + successfulExports,
      );
      if (refreshedBeforeRecord.trialUsed < targetTrialUsed) {
        await activationManager.recordExports(targetTrialUsed - refreshedBeforeRecord.trialUsed);
        nextActivationState = await getActivationStateWithBlacklist();
      } else {
        nextActivationState = refreshedBeforeRecord;
      }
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
  return appUpdater.getUpdateMetadata(true);
});

ipcMain.handle("update:download", async () => {
  return appUpdater.downloadUpdate(notifyUpdateStatus);
});

ipcMain.handle("update:cancel", async () => {
  return appUpdater.cancelDownload();
});

ipcMain.handle("update:install", async () => {
  return appUpdater.installDownloadedUpdate();
});

let activeLamaDownload = null;

function getCandidateLamaModelPaths(customPath = "") {
  const candidates = [];
  if (customPath && typeof customPath === "string") {
    candidates.push(customPath);
  }
  const userDataDir = app.getPath("userData");
  candidates.push(
    path.join(userDataDir, "models", "lama_fp32.onnx"),
    path.join(userDataDir, "models", "big_lama.onnx"),
    path.join(userDataDir, "models", "lama.onnx")
  );
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, "PDF Guard Remover", "models", "lama_fp32.onnx"),
      path.join(process.env.LOCALAPPDATA, "PDF Guard Remover", "models", "big_lama.onnx"),
      path.join(process.env.LOCALAPPDATA, "PDF Guard Remover", "models", "lama.onnx")
    );
  }
  candidates.push(
    path.join(__dirname, "../models", "lama_fp32.onnx"),
    path.join(__dirname, "../models", "big_lama.onnx"),
    path.join(__dirname, "../models", "lama.onnx")
  );
  if (app.isPackaged) {
    candidates.push(
      path.join(process.resourcesPath, "models", "lama_fp32.onnx"),
      path.join(process.resourcesPath, "models", "big_lama.onnx")
    );
  }
  return candidates;
}

function resolveLamaModel(customPath = "") {
  const supported = is64BitRuntime();
  const unsupportedReason = supported ? "" : AI_UNSUPPORTED_32BIT_REASON;
  const effectiveCustomPath = (typeof customPath === "string" && customPath.trim())
    ? customPath.trim()
    : (readUserConfig().customLamaModelPath || "");
  const candidates = getCandidateLamaModelPaths(effectiveCustomPath);
  for (const cPath of candidates) {
    try {
      if (fs.existsSync(cPath)) {
        const stat = fs.statSync(cPath);
        if (stat.isFile() && stat.size > 50 * 1024 * 1024) {
          return {
            exists: true,
            path: cPath,
            size: stat.size,
            filename: path.basename(cPath),
            supported,
            unsupportedReason,
          };
        }
      }
    } catch {}
  }
  const defaultDir = path.join(app.getPath("userData"), "models");
  return {
    exists: false,
    path: path.join(defaultDir, "lama_fp32.onnx"),
    size: 0,
    filename: "lama_fp32.onnx",
    defaultDir,
    supported,
    unsupportedReason,
  };
}

function downloadFileWithRedirects(targetUrl, destPath, onProgress, maxRedirects = 6) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    let activeReq = null;
    let activeStream = null;
    let tmpPath = "";

    const cleanupTemp = () => {
      if (activeStream) {
        try { activeStream.destroy(); } catch {}
        activeStream = null;
      }
      if (tmpPath) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      }
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      activeLamaDownload = null;
      cleanupTemp();
      reject(err);
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      activeLamaDownload = null;
      resolve(value);
    };

    activeLamaDownload = {
      cancel: () => {
        cancelled = true;
        if (activeReq) {
          try { activeReq.destroy(); } catch {}
        }
        const cancelErr = new Error("已取消模型下载");
        cancelErr.code = "CANCELED";
        finishReject(cancelErr);
      },
    };

    function get(currentUrl, depth) {
      if (cancelled || settled) return;
      if (depth > maxRedirects) {
        return finishReject(new Error("重定向次数过多"));
      }
      const client = currentUrl.startsWith("https") ? https : http;
      const req = client.get(currentUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        timeout: 25000,
      }, (res) => {
        if (cancelled || settled) {
          res.resume();
          return;
        }
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, currentUrl).href;
          return get(nextUrl, depth + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finishReject(new Error(`下载响应失败: HTTP ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers["content-length"] || "0", 10);
        let downloadedBytes = 0;
        let lastReport = 0;
        const startTime = Date.now();

        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        tmpPath = `${destPath}.tmp_${Date.now()}`;
        const fileStream = fs.createWriteStream(tmpPath);
        activeStream = fileStream;

        fileStream.on("error", (err) => {
          finishReject(err);
        });

        res.on("data", (chunk) => {
          if (cancelled || settled) return;
          downloadedBytes += chunk.length;
          fileStream.write(chunk);
          const now = Date.now();
          if (now - lastReport >= 250 || (totalBytes > 0 && downloadedBytes === totalBytes)) {
            lastReport = now;
            const elapsed = Math.max(0.1, (now - startTime) / 1000);
            const speedMBs = parseFloat(((downloadedBytes / (1024 * 1024)) / elapsed).toFixed(2));
            const percent = totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0;
            if (onProgress) {
              onProgress({
                status: "downloading",
                percent,
                downloadedBytes,
                totalBytes,
                speedMBs,
              });
            }
          }
        });

        res.on("end", () => {
          if (cancelled || settled) return;
          fileStream.end(() => {
            activeStream = null;
            if (cancelled || settled) {
              cleanupTemp();
              return;
            }
            if ((totalBytes > 0 && downloadedBytes !== totalBytes) || downloadedBytes < 50 * 1024 * 1024) {
              return finishReject(new Error("模型文件下载不完整，请检查网络后重试"));
            }
            try {
              if (fs.existsSync(destPath)) {
                try { fs.unlinkSync(destPath); } catch {}
              }
              fs.renameSync(tmpPath, destPath);
              tmpPath = "";
              if (onProgress) {
                onProgress({
                  status: "completed",
                  percent: 100,
                  downloadedBytes,
                  totalBytes: downloadedBytes,
                  path: destPath,
                });
              }
              finishResolve({ ok: true, path: destPath });
            } catch (err) {
              finishReject(err);
            }
          });
        });

        res.on("error", (err) => {
          if (!cancelled) finishReject(err);
        });
      });

      activeReq = req;
      req.on("error", (err) => {
        if (!cancelled) finishReject(err);
      });
      req.on("timeout", () => {
        req.destroy();
        if (!cancelled) finishReject(new Error("网络连接超时"));
      });
    }
    get(targetUrl, 0);
  });
}

async function releaseDaemonLamaSession() {
  if (!daemonWorker || daemonWorker.killed || daemonWorker.exitCode !== null) {
    return;
  }
  try {
    await Promise.race([
      runDaemonWorker({ mode: "unload-lama" }, "unload-lama"),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), 3000)),
    ]);
  } catch {}
}

function forceStopDaemonWorker() {
  if (daemonWorker && !daemonWorker.killed && daemonWorker.exitCode === null) {
    try {
      daemonWorker.kill("SIGKILL");
    } catch {}
    daemonWorker = null;
  }
}

ipcMain.handle("lama:get-info", async (_event, customPath) => {
  return resolveLamaModel(customPath);
});

ipcMain.handle("lama:select-model-file", async () => {
  if (!is64BitRuntime()) {
    return null;
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择本地 LaMa ONNX 模型文件",
    filters: [
      { name: "ONNX 模型文件 (*.onnx)", extensions: ["onnx"] },
      { name: "所有文件 (*.*)", extensions: ["*"] },
    ],
    properties: ["openFile"],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle("lama:download-model", async () => {
  if (!is64BitRuntime()) {
    return { ok: false, error: AI_UNSUPPORTED_32BIT_REASON };
  }
  if (activeLamaDownload) {
    return { ok: false, error: "已有正在进行的模型下载任务" };
  }
  const targetDir = path.join(app.getPath("userData"), "models");
  const targetPath = path.join(targetDir, "lama_fp32.onnx");
  const mirrors = [
    "https://hf-mirror.com/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
    "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
  ];

  const onProgress = (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("lama:download-progress", payload);
    }
  };

  let lastError = null;
  for (const url of mirrors) {
    try {
      appendLog("lama:model-download-start", { url, targetPath });
      const res = await downloadFileWithRedirects(url, targetPath, onProgress);
      appendLog("lama:model-download-success", { targetPath });
      return res;
    } catch (err) {
      if (err && err.code === "CANCELED") {
        appendLog("lama:model-download-canceled", { url });
        onProgress({ status: "canceled", percent: 0, downloadedBytes: 0, totalBytes: 0 });
        return { ok: false, canceled: true, error: "已取消模型下载" };
      }
      lastError = err;
      appendLog("lama:model-download-mirror-failed", { url, error: err.message });
    }
  }

  onProgress({ status: "error", error: lastError?.message || "下载失败" });
  return { ok: false, error: lastError?.message || "模型下载失败，请稍后重试或手动指定模型" };
});

ipcMain.handle("lama:cancel-download", async () => {
  if (activeLamaDownload) {
    activeLamaDownload.cancel();
    return { ok: true };
  }
  return { ok: false, error: "当前没有正在进行的下载任务" };
});

ipcMain.handle("lama:delete-model", async (_event, targetPath) => {
  try {
    await releaseDaemonLamaSession();

    const deletedPaths = [];
    const failedFiles = [];
    const modelDirs = [
      path.join(app.getPath("userData"), "models"),
    ];
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      modelDirs.push(path.join(process.env.LOCALAPPDATA, "PDF Guard Remover", "models"));
    }

    const tryDeleteInternalFile = (fullPath) => {
      try {
        fs.unlinkSync(fullPath);
        if (!deletedPaths.includes(fullPath)) deletedPaths.push(fullPath);
        appendLog("lama:model-deleted", { path: fullPath });
        return true;
      } catch (e) {
        failedFiles.push(fullPath);
        appendLog("lama:model-delete-error", { path: fullPath, error: e.message });
        return false;
      }
    };

    for (const dir of modelDirs) {
      try {
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir);
          for (const f of files) {
            const lower = f.toLowerCase();
            if (lower.endsWith(".onnx") || lower.includes(".tmp_") || lower.includes("lama")) {
              tryDeleteInternalFile(path.join(dir, f));
            }
          }
        }
      } catch {}
    }

    let detachedCustomPath = false;
    if (targetPath && typeof targetPath === "string") {
      const resolvedTarget = path.resolve(targetPath);
      const lower = resolvedTarget.toLowerCase();
      const isInternal = modelDirs.some((d) => lower.startsWith(path.resolve(d).toLowerCase()));
      if (isInternal) {
        if (fs.existsSync(targetPath) && !deletedPaths.includes(targetPath)) {
          tryDeleteInternalFile(targetPath);
        }
      } else {
        detachedCustomPath = true;
      }
    }

    if (failedFiles.length > 0) {
      forceStopDaemonWorker();
      await new Promise((resolve) => setTimeout(resolve, 150));
      for (const fullPath of failedFiles) {
        if (fs.existsSync(fullPath)) {
          try {
            fs.unlinkSync(fullPath);
            if (!deletedPaths.includes(fullPath)) deletedPaths.push(fullPath);
            appendLog("lama:model-deleted-after-kill", { path: fullPath });
          } catch (e) {
            appendLog("lama:model-delete-retry-error", { path: fullPath, error: e.message });
          }
        }
      }
    }

    const cfg = readUserConfig();
    if (cfg.customLamaModelPath) {
      if (detachedCustomPath || !targetPath || path.resolve(cfg.customLamaModelPath).toLowerCase() === path.resolve(targetPath).toLowerCase() || !fs.existsSync(cfg.customLamaModelPath)) {
        writeUserConfig({ customLamaModelPath: "" });
        detachedCustomPath = true;
      }
    }

    return { ok: true, deletedPaths, detachedCustomPath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

