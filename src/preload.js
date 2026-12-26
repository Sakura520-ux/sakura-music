const { contextBridge, ipcRenderer } = require("electron");

// 管理员会话令牌严格封存在隔离 preload 闭包内，渲染页面 JS 无法读取或伪造
let _adminSessionToken = "";

contextBridge.exposeInMainWorld("api", {
  // 窗口控制
  winMinimize: () => ipcRenderer.send("win:minimize"),
  winMaximize: () => ipcRenderer.send("win:maximize"),
  winClose: () => ipcRenderer.send("win:close"),
  onWinMaximized: (cb) => ipcRenderer.on("win:maximized", (_, isMax) => cb(isMax)),

  // 管理员高强度认证（主进程 PBKDF2 慢哈希 + 防爆破锁定 + 会话令牌隔离）
  adminUnlock: async (password) => {
    const res = await ipcRenderer.invoke("admin:unlock", String(password || ""));
    if (res && res.ok && res.token) {
      _adminSessionToken = res.token;
      return { ok: true };
    }
    _adminSessionToken = "";
    return {
      ok: false,
      error: (res && res.error) || "密码错误，请重新输入",
      lockedSeconds: (res && res.lockedSeconds) || 0,
    };
  },
  adminLock: async () => {
    _adminSessionToken = "";
    return ipcRenderer.invoke("admin:lock");
  },
  adminStatus: async () => {
    const ok = await ipcRenderer.invoke("admin:status", _adminSessionToken);
    if (!ok) _adminSessionToken = "";
    return Boolean(ok);
  },

  // 桌面悬浮歌词 & 任务栏歌词
  toggleDesktopLyric: () => ipcRenderer.invoke("desktop-lyric:toggle"),
  toggleTaskbarLyric: () => ipcRenderer.invoke("taskbar-lyric:toggle"),
  unlockDesktopLyric: () => ipcRenderer.send("desktop-lyric:unlock"),
  unlockTaskbarLyric: () => ipcRenderer.send("taskbar-lyric:unlock"),
  updateDesktopLyric: (data) => ipcRenderer.send("desktop-lyric:update", data),
  onDesktopLyricState: (cb) => ipcRenderer.on("desktop-lyric:state", (_, open) => cb(open)),
  onTaskbarLyricState: (cb) => ipcRenderer.on("taskbar-lyric:state", (_, open) => cb(open)),
  onDesktopLyricControl: (cb) => ipcRenderer.on("desktop-lyric:control", (_, action) => cb(action)),

  // 音乐源脚本管理（主进程强制校验管理员会话令牌）
  listPlugins: () => ipcRenderer.invoke("plugins:list", _adminSessionToken),
  getManagedStatus: () => ipcRenderer.invoke("plugins:managed-status"),
  getSources: () => ipcRenderer.invoke("plugins:sources"),
  onManagedSourcesUpdated: (cb) => ipcRenderer.on("sources:managed-updated", (_, data) => cb(data)),
  importPluginFile: () => ipcRenderer.invoke("plugins:import-file", _adminSessionToken),
  importPluginUrl: (url) => ipcRenderer.invoke("plugins:import-url", url, _adminSessionToken),
  removePlugin: (id) => ipcRenderer.invoke("plugins:remove", id, _adminSessionToken),
  togglePlugin: (id, enabled) => ipcRenderer.invoke("plugins:toggle", id, enabled, _adminSessionToken),
  updatePluginVars: (id, vars) => ipcRenderer.invoke("plugins:update-vars", id, vars, _adminSessionToken),
  testPlugin: (id) => ipcRenderer.invoke("plugins:test", id, _adminSessionToken),

  // 音乐播放与发现
  search: (sourceId, query, page) => ipcRenderer.invoke("music:search", sourceId, query, page),
  getPlayUrl: (musicItem, quality, opts) => ipcRenderer.invoke("music:play-url", musicItem, quality, opts),
  prefetchPlayUrl: (musicItem, quality) => ipcRenderer.invoke("music:prefetch-url", musicItem, quality),
  getLyric: (musicItem) => ipcRenderer.invoke("music:lyric", musicItem),
  getSongComments: (musicItem, page, opts) => ipcRenderer.invoke("music:comments", musicItem, page, opts),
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

  // 状态持久化、自定义 4K 壁纸与歌单备份
  loadState: () => ipcRenderer.invoke("state:load"),
  saveState: (patch) => ipcRenderer.invoke("state:save", patch),
  pickWallpaper: (kind) => ipcRenderer.invoke("wallpaper:pick", kind),
  clearWallpaper: () => ipcRenderer.invoke("wallpaper:clear"),
  exportBackup: () => ipcRenderer.invoke("backup:export"),
  importBackup: () => ipcRenderer.invoke("backup:import"),

  // 实时推送更新 & 应用内秒级热更新（OTA）
  getUpdaterInfo: () => ipcRenderer.invoke("updater:get-info", _adminSessionToken),
  saveUpdaterConfig: (cfg) => ipcRenderer.invoke("updater:save-config", cfg, _adminSessionToken),
  checkForUpdates: (feedUrl) => ipcRenderer.invoke("updater:check", feedUrl, _adminSessionToken),
  downloadUpdate: () => ipcRenderer.invoke("updater:download"),
  installUpdateNow: () => ipcRenderer.invoke("updater:install"),
  otaMarkReady: () => ipcRenderer.invoke("ota:mark-ready"),
  otaApplyNow: () => ipcRenderer.invoke("ota:apply-now"),
  onUpdaterStatus: (cb) => ipcRenderer.on("updater:status", (_, data) => cb(data)),
  onOpenUpdaterModal: (cb) => ipcRenderer.on("updater:open-modal", () => cb()),
});
