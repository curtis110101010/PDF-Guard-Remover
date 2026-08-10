const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("keygenApi", {
  defaultPrivateKey: () => ipcRenderer.invoke("keygen:get-default-private-key"),
  selectPrivateKey: () => ipcRenderer.invoke("keygen:select-private-key"),
  generate: (payload) => ipcRenderer.invoke("keygen:generate", payload),
});
