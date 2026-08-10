const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu } = require("electron");
const fs = require("fs");
const path = require("path");
const { DEFAULT_PRIVATE_KEY, generateLicense, normalizeMachineCode } = require("../activation-key-generator.cjs");

function createWindow() {
  const window = new BrowserWindow({
    width: 760,
    height: 620,
    minWidth: 680,
    minHeight: 560,
    useContentSize: true,
    title: "PDF Guard Remover 注册机",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  Menu.setApplicationMenu(null);
  window.loadFile(path.join(__dirname, "index.html"));
}

ipcMain.handle("keygen:get-default-private-key", () => ({
  privateKeyPath: DEFAULT_PRIVATE_KEY,
  privateKeyExists: fs.existsSync(DEFAULT_PRIVATE_KEY),
}));

ipcMain.handle("keygen:select-private-key", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择激活私钥",
    properties: ["openFile"],
    filters: [
      { name: "PEM 私钥", extensions: ["pem", "key"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});

ipcMain.handle("keygen:generate", async (_event, payload) => {
  const machineCode = normalizeMachineCode(payload?.machineCode);
  const privateKeyPath = String(payload?.privateKeyPath || DEFAULT_PRIVATE_KEY).trim();
  const licenseKey = generateLicense(machineCode, privateKeyPath);
  clipboard.writeText(licenseKey);
  return { machineCode, licenseKey };
});

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  app.quit();
});
