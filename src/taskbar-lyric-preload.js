const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("taskbarLyricApi", {
  onUpdate: (cb) => ipcRenderer.on("taskbar-lyric:data", (_, data) => cb(data)),
  onConfig: (cb) => ipcRenderer.on("taskbar-lyric:config", (_, cfg) => cb(cfg)),
  onHover: (cb) => ipcRenderer.on("taskbar-lyric:hover", (_, hovered) => cb(hovered)),
  saveConfig: (patch) => ipcRenderer.send("taskbar-lyric:save-config", patch),
  nudgeX: (dx) => ipcRenderer.send("taskbar-lyric:nudge-x", dx),
  dragStart: () => ipcRenderer.send("taskbar-lyric:drag-start"),
  dragEnd: () => ipcRenderer.send("taskbar-lyric:drag-end"),
  setIgnoreMouse: (ignore) => ipcRenderer.send("taskbar-lyric:ignore-mouse", Boolean(ignore)),
  close: () => ipcRenderer.send("taskbar-lyric:close"),
});
