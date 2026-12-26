const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // 窗口控制
  winMinimize: () => ipcRenderer.send("win:minimize"),
  winMaximize: () => ipcRenderer.send("win:maximize"),
  winClose: () => ipcRenderer.send("win:close"),
  onWinMaximized: (cb) => ipcRenderer.on("win:maximized", (_, isMax) => cb(isMax)),

  // 桌面悬浮歌词 & 任务栏歌词
  toggleDesktopLyric: () => ipcRenderer.invoke("desktop-lyric:toggle"),
  toggleTaskbarLyric: () => ipcRenderer.invoke("taskbar-lyric:toggle"),
  unlockDesktopLyric: () => ipcRenderer.send("desktop-lyric:unlock"),
  unlockTaskbarLyric: () => ipcRenderer.send("taskbar-lyric:unlock"),
  updateDesktopLyric: (data) => ipcRenderer.send("desktop-lyric:update", data),
  onDesktopLyricState: (cb) => ipcRenderer.on("desktop-lyric:state", (_, open) => cb(open)),
  onTaskbarLyricState: (cb) => ipcRenderer.on("taskbar-lyric:state", (_, open) => cb(open)),
  onDesktopLyricControl: (cb) => ipcRenderer.on("desktop-lyric:control", (_, action) => cb(action)),

  // 音乐源脚本管理（普通用户隐藏，管理员暗号开启）
  listPlugins: () => ipcRenderer.invoke("plugins:list"),
  getManagedStatus: () => ipcRenderer.invoke("plugins:managed-status"),
  getSources: () => ipcRenderer.invoke("plugins:sources"),
  onManagedSourcesUpdated: (cb) => ipcRenderer.on("sources:managed-updated", (_, data) => cb(data)),
  importPluginFile: () => ipcRenderer.invoke("plugins:import-file"),
  importPluginUrl: (url) => ipcRenderer.invoke("plugins:import-url", url),
  removePlugin: (id) => ipcRenderer.invoke("plugins:remove", id),
  togglePlugin: (id, enabled) => ipcRenderer.invoke("plugins:toggle", id, enabled),
  updatePluginVars: (id, vars) => ipcRenderer.invoke("plugins:update-vars", id, vars),
  testPlugin: (id) => ipcRenderer.invoke("plugins:test", id),

  // 音乐播放与发现
  search: (sourceId, query, page) => ipcRenderer.invoke("music:search", sourceId, query, page),
  getPlayUrl: (musicItem, quality, opts) => ipcRenderer.invoke("music:play-url", musicItem, quality, opts),
  prefetchPlayUrl: (musicItem, quality) => ipcRenderer.invoke("music:prefetch-url", musicItem, quality),
  getLyric: (musicItem) => ipcRenderer.invoke("music:lyric", musicItem),
  getSongComments: (musicItem, page) => ipcRenderer.invoke("music:comments", musicItem, page),
  getDiscoverCharts: () => ipcRenderer.invoke("music:discover-charts"),
  getDiscoverChartSongs: (mode, pluginId, chartItem) =>
    ipcRenderer.invoke("music:discover-chart-songs", mode, pluginId, chartItem),
  getDailyRecommend: (seedArtists, refreshSalt) =>
    ipcRenderer.invoke("music:daily-recommend", seedArtists, refreshSalt),
  recognizeByLyric: (snippet) => ipcRenderer.invoke("music:recognize-lyric", snippet),
  recognizeByAudio: (base64Audio, token) => ipcRenderer.invoke("music:recognize-audio", base64Audio, token),
  importPlaylistFromUrl: (urlText) => ipcRenderer.invoke("music:import-playlist-url", urlText),
  replaceSongsSource: (songs, targetSourceId) =>
    ipcRenderer.invoke("music:replace-source", songs, targetSourceId),
  onReplaceSourceProgress: (cb) => ipcRenderer.on("playlist:replace-progress", (_, data) => cb(data)),

  // 音频下载管理
  startDownload: (musicItem, quality) => ipcRenderer.invoke("download:start", musicItem, quality),
  chooseDownloadDir: () => ipcRenderer.invoke("download:choose-dir"),
  openFolder: (targetPath) => ipcRenderer.invoke("download:open-folder", targetPath),
  deleteDownloadedFile: (filePath) => ipcRenderer.invoke("download:delete-file", filePath),
  onDownloadProgress: (cb) => ipcRenderer.on("download:progress", (_, data) => cb(data)),

  // 本地硬盘音乐导入
  importLocalFiles: () => ipcRenderer.invoke("local:import-files"),
  importLocalFolder: () => ipcRenderer.invoke("local:import-folder"),

  // 状态持久化
  loadState: () => ipcRenderer.invoke("state:load"),
  saveState: (patch) => ipcRenderer.invoke("state:save", patch),

  // 实时推送更新
  getUpdaterInfo: () => ipcRenderer.invoke("updater:get-info"),
  saveUpdaterConfig: (cfg) => ipcRenderer.invoke("updater:save-config", cfg),
  checkForUpdates: (feedUrl) => ipcRenderer.invoke("updater:check", feedUrl),
  downloadUpdate: () => ipcRenderer.invoke("updater:download"),
  installUpdateNow: () => ipcRenderer.invoke("updater:install"),
  onUpdaterStatus: (cb) => ipcRenderer.on("updater:status", (_, data) => cb(data)),
  onOpenUpdaterModal: (cb) => ipcRenderer.on("updater:open-modal", () => cb()),
});
