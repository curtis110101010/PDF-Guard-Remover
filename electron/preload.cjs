const { contextBridge, ipcRenderer, webUtils } = require("electron");

window.addEventListener(
  "drop",
  (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    const paths = files
      .map((file) => {
        try {
          return webUtils.getPathForFile(file);
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    if (paths.length) {
      window.dispatchEvent(new CustomEvent("pdf-files-dropped", { detail: paths }));
    }
  },
  true,
);

contextBridge.exposeInMainWorld("pdfTool", {
  selectPdfs: () => ipcRenderer.invoke("dialog:select-pdfs"),
  selectPdfFolders: () => ipcRenderer.invoke("dialog:select-pdf-folders"),
  selectFolder: () => ipcRenderer.invoke("dialog:select-folder"),
  savePdfDialog: (defaultName) => ipcRenderer.invoke("dialog:save-pdf", defaultName),
  expandPaths: (paths) => ipcRenderer.invoke("pdf:expand-paths", paths),
  openPath: (targetPath) => ipcRenderer.invoke("shell:open-path", targetPath),
  showItemInFolder: (targetPath) => ipcRenderer.invoke("shell:show-item-in-folder", targetPath),
  openExternal: (targetUrl) => ipcRenderer.invoke("shell:open-external", targetUrl),
  openLog: () => ipcRenderer.invoke("logs:open"),
  getLogPath: () => ipcRenderer.invoke("logs:path"),
  getAppInfo: () => ipcRenderer.invoke("app:get-info"),
  getConfig: () => ipcRenderer.invoke("config:get"),
  saveConfig: (partial) => ipcRenderer.invoke("config:set", partial),
  notifyStartupReady: () => ipcRenderer.send("app:startup-ready"),
  getActivationState: () => ipcRenderer.invoke("activation:get-state"),
  activateLicense: (licenseKey) => ipcRenderer.invoke("activation:activate", licenseKey),
  authRegister: (email, password) => ipcRenderer.invoke("auth:register", { email, password }),
  authLogin: (email, password) => ipcRenderer.invoke("auth:login", { email, password }),
  authLogout: () => ipcRenderer.invoke("auth:logout"),
  authSendResetCode: (email) => ipcRenderer.invoke("auth:send-reset-code", { email }),
  authResetPassword: (email, code, newPassword) => ipcRenderer.invoke("auth:reset-password", { email, code, newPassword }),
  authRedeemCard: (code) => ipcRenderer.invoke("auth:redeem-card", { code }),
  authMigrateLegacy: () => ipcRenderer.invoke("auth:migrate-legacy"),
  authRefreshState: () => ipcRenderer.invoke("auth:refresh-state"),
  onSessionEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("auth:session-event", listener);
    return () => ipcRenderer.removeListener("auth:session-event", listener);
  },
  readClipboard: () => ipcRenderer.invoke("clipboard:read-text"),
  onActivationStateChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("activation:state-changed", listener);
    return () => ipcRenderer.removeListener("activation:state-changed", listener);
  },
  getUpdateMetadata: (force = false) => ipcRenderer.invoke("update:metadata", force),
  getAnnouncement: () => ipcRenderer.invoke("announcement:get"),
  getAnnouncementDismissal: () => ipcRenderer.invoke("announcement:dismissal:get"),
  setAnnouncementDismissal: (dismissedUntil) => ipcRenderer.invoke("announcement:dismissal:set", dismissedUntil),
  checkPdfPassword: (file, sourcePassword = "") => ipcRenderer.invoke("pdf:check-password", { file, sourcePassword }),
  getPdfEncryptionInfo: (file) => ipcRenderer.invoke("pdf:encryption-info", file),
  selectDictionaryFile: () => ipcRenderer.invoke("dialog:select-dictionary"),
  recoverPdfPassword: (file, options) => ipcRenderer.invoke("pdf:recover-password", { file, options }),
  cancelRecover: () => ipcRenderer.invoke("pdf:cancel-recover"),
  previewPdf: (file, sourcePassword, page = 0) => ipcRenderer.invoke("pdf:preview", { file, sourcePassword, page }),
  previewPdfRegion: (file, sourcePassword, page, scale, clip) => ipcRenderer.invoke("pdf:preview-region", {
    file,
    sourcePassword,
    page,
    scale,
    clip,
  }),
  analyzeWatermarkColors: (file, sourcePassword, page, clip, tolerance, quality, excludeDarkText) => ipcRenderer.invoke("pdf:analyze-watermark-colors", {
    file,
    sourcePassword,
    page,
    clip,
    tolerance,
    quality,
    excludeDarkText,
  }),
  analyzeSoftWatermarkTargets: (file, sourcePassword, page = 0, softWatermarkKeywords = []) => ipcRenderer.invoke("pdf:analyze-soft-watermark-targets", {
    file,
    sourcePassword,
    page,
    softWatermarkKeywords,
  }),
  extractNonPrimaryImages: (file, sourcePassword, page = 0) => ipcRenderer.invoke("pdf:extract-non-primary-images", {
    file,
    sourcePassword,
    page,
  }),
  previewPdfEffect: (file, sourcePassword, page, processMode, options) => ipcRenderer.invoke("pdf:preview-effect", {
    file,
    sourcePassword,
    page,
    processMode,
    options,
  }),
  process: (payload) => ipcRenderer.invoke("pdf:process", payload),
  cancelTask: () => ipcRenderer.invoke("pdf:cancel-task"),
  respondProcessPassword: (token, password = "", skip = false) => ipcRenderer.invoke("pdf:process-password-response", {
    token,
    password,
    skip,
  }),
  onProcessProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("pdf:progress", listener);
    return () => ipcRenderer.removeListener("pdf:progress", listener);
  },
  onRecoverProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("pdf:recover-progress", listener);
    return () => ipcRenderer.removeListener("pdf:recover-progress", listener);
  },
  onProcessPasswordRequired: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("pdf:password-required", listener);
    return () => ipcRenderer.removeListener("pdf:password-required", listener);
  },
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  cancelUpdateDownload: () => ipcRenderer.invoke("update:cancel"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onUpdateStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("update:status", listener);
    return () => ipcRenderer.removeListener("update:status", listener);
  },
  getLamaModelInfo: (customPath) => ipcRenderer.invoke("lama:get-info", customPath),
  selectLamaModelFile: () => ipcRenderer.invoke("lama:select-model-file"),
  downloadLamaModel: () => ipcRenderer.invoke("lama:download-model"),
  cancelLamaDownload: () => ipcRenderer.invoke("lama:cancel-download"),
  deleteLamaModel: (targetPath) => ipcRenderer.invoke("lama:delete-model", targetPath),
  onLamaDownloadProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("lama:download-progress", listener);
    return () => ipcRenderer.removeListener("lama:download-progress", listener);
  },
  onFilesDropped: (callback) => {
    const listener = (event) => callback(event.detail || []);
    window.addEventListener("pdf-files-dropped", listener);
    return () => window.removeEventListener("pdf-files-dropped", listener);
  },
});
