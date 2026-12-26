const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lyricApi", {
  onUpdate: (cb) => ipcRenderer.on("desktop-lyric:data", (_, data) => cb(data)),
  onConfig: (cb) => ipcRenderer.on("desktop-lyric:config", (_, cfg) => cb(cfg)),
  onHover: (cb) => ipcRenderer.on("desktop-lyric:hover", (_, hovered) => cb(hovered)),
  saveConfig: (patch) => ipcRenderer.send("desktop-lyric:save-config", patch),
  dragStart: () => ipcRenderer.send("desktop-lyric:drag-start"),
  dragEnd: () => ipcRenderer.send("desktop-lyric:drag-end"),
  setIgnoreMouse: (ignore) => ipcRenderer.send("desktop-lyric:ignore-mouse", Boolean(ignore)),
  close: () => ipcRenderer.send("desktop-lyric:close"),
});
