const { app, BrowserWindow, ipcMain, dialog, session, shell, screen, Tray, Menu, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const PluginManager = require("./plugin-manager");
const { LiveUpdater, compareVersions, DEFAULT_UPDATE_FEED_URL } = require("./updater");
const { AdminAuthGuard } = require("./admin-auth");

// 单实例保护：防止误双击打开多个窗口导致本地状态互相覆盖
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
}

// 解除帧率限制与垂直同步封顶，开启 GPU 硬件加速与 4K 高分屏点对点锐利渲染
app.commandLine.appendSwitch("disable-frame-rate-limit");
app.commandLine.appendSwitch("disable-gpu-vsync");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("high-dpi-support", "1");
app.commandLine.appendSwitch("enable-accelerated-video-decode");

let mainWindow = null;
let lyricWindow = null;
let taskbarLyricWindow = null;
let tray = null;
let isAppQuitting = false;
let lastLyricData = { current: "Sakura · 桌面歌词", next: "", title: "", artist: "", playing: false };
let pluginManager = null;
let liveUpdater = null;
let adminAuth = null;
let proxyServer = null;
let proxyPort = 0;

app.on("second-instance", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
});

const streamRegistry = new Map();
const localFileRegistry = new Map();

function sanitizeFileName(name) {
  return String(name || "untitled")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function guessExtFromUrlAndType(url, contentType = "") {
  const ct = String(contentType).toLowerCase();
  if (ct.includes("flac")) return ".flac";
  if (ct.includes("wav")) return ".wav";
  if (ct.includes("ogg")) return ".ogg";
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) return ".m4a";
  if (ct.includes("mpeg") || ct.includes("mp3")) return ".mp3";
  const m = String(url).split("?")[0].match(/\.(flac|mp3|m4a|wav|ogg|aac)$/i);
  return m ? `.${m[1].toLowerCase()}` : ".mp3";
}

function getMimeByExt(ext) {
  const e = String(ext).toLowerCase();
  if (e === ".flac") return "audio/flac";
  if (e === ".wav") return "audio/wav";
  if (e === ".m4a" || e === ".aac") return "audio/mp4";
  if (e === ".ogg") return "audio/ogg";
  if (e === ".mp4" || e === ".m4v") return "video/mp4";
  if (e === ".webm") return "video/webm";
  if (e === ".mov") return "video/quicktime";
  if (e === ".png") return "image/png";
  if (e === ".jpg" || e === ".jpeg") return "image/jpeg";
  if (e === ".webp") return "image/webp";
  if (e === ".gif") return "image/gif";
  if (e === ".avif") return "image/avif";
  return "audio/mpeg";
}

function registerStreamTarget(url, headers = {}) {
  const token = crypto.randomBytes(12).toString("hex");
  streamRegistry.set(token, { url, headers, createdAt: Date.now() });
  if (streamRegistry.size > 100) {
    const oldest = [...streamRegistry.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (let i = 0; i < 40; i++) streamRegistry.delete(oldest[i][0]);
  }
  return `http://127.0.0.1:${proxyPort}/stream/${token}`;
}

function registerLocalFile(filePath) {
  const token = crypto.createHash("md5").update(filePath).digest("hex").slice(0, 16);
  localFileRegistry.set(token, filePath);
  return `http://127.0.0.1:${proxyPort}/local/${token}`;
}

function pipeWithRedirects(targetUrl, reqHeaders, res, redirectsLeft = 5) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (_) {
    res.writeHead(400);
    res.end("Invalid URL");
    return;
  }

  const client = parsed.protocol === "https:" ? https : http;
  const upstreamReq = client.get(parsed, { headers: reqHeaders }, (upstreamRes) => {
    // 收到上游响应头后立即取消空闲超时，防止 <audio> 缓冲背压暂停读取超过 20s 被误掐断
    upstreamReq.setTimeout(0);
    const code = upstreamRes.statusCode || 200;
    if ([301, 302, 303, 307, 308].includes(code) && upstreamRes.headers.location && redirectsLeft > 0) {
      upstreamRes.resume();
      const nextUrl = new URL(upstreamRes.headers.location, targetUrl).toString();
      pipeWithRedirects(nextUrl, reqHeaders, res, redirectsLeft - 1);
      return;
    }

    const outHeaders = {};
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      if (upstreamRes.headers[h]) outHeaders[h] = upstreamRes.headers[h];
    }
    if (!outHeaders["accept-ranges"]) outHeaders["accept-ranges"] = "bytes";
    outHeaders["cache-control"] = "no-store";
    outHeaders["access-control-allow-origin"] = "*";
    outHeaders["access-control-expose-headers"] = "Content-Length, Content-Range, Content-Type";

    res.writeHead(code, outHeaders);
    upstreamRes.pipe(res);
    upstreamRes.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    res.on("close", () => upstreamRes.destroy());
  });

  // 仅对建连与首包响应设 20 秒超时
  upstreamReq.setTimeout(20000, () => {
    upstreamReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504);
      res.end("Upstream timeout");
    }
  });
  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end(err.message);
    } else {
      res.end();
    }
  });
}

function serveLocalFile(filePath, req, res) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Local file not found");
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    res.writeHead(404);
    res.end("Local file unreadable");
    return;
  }
  const total = stat.size;
  if (total <= 0) {
    res.writeHead(404);
    res.end("Empty file");
    return;
  }
  const mime = getMimeByExt(path.extname(filePath));
  const range = req.headers.range;

  const pipeStream = (rs) => {
    rs.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end();
    });
    res.on("close", () => rs.destroy());
    rs.pipe(res);
  };

  if (range) {
    const m = String(range).match(/^bytes=(\d*)-(\d*)$/i);
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : total - 1;
    if (!m[1] && m[2]) {
      // suffix-byte-range-spec: bytes=-500
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (isNaN(start) || isNaN(end) || start < 0 || start >= total || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunkSize,
      "Content-Type": mime,
      "Access-Control-Allow-Origin": "*",
    });
    pipeStream(fs.createReadStream(filePath, { start, end }));
  } else {
    res.writeHead(200, {
      "Content-Length": total,
      "Accept-Ranges": "bytes",
      "Content-Type": mime,
      "Access-Control-Allow-Origin": "*",
    });
    pipeStream(fs.createReadStream(filePath));
  }
}

function startStreamProxy() {
  return new Promise((resolve) => {
    proxyServer = http.createServer((req, res) => {
      const urlPath = req.url || "";
      const localMatch = urlPath.match(/^\/local\/([a-f0-9]+)/);
      if (localMatch) {
        serveLocalFile(localFileRegistry.get(localMatch[1]), req, res);
        return;
      }

      const match = urlPath.match(/^\/stream\/([a-f0-9]+)/);
      if (!match) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const entry = streamRegistry.get(match[1]);
      if (!entry) {
        res.writeHead(404);
        res.end("Stream expired");
        return;
      }

      const forwardHeaders = Object.assign(
        {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
        entry.headers || {}
      );
      if (req.headers.range) forwardHeaders.range = req.headers.range;
      pipeWithRedirects(entry.url, forwardHeaders, res);
    });

    proxyServer.listen(0, "127.0.0.1", () => {
      proxyPort = proxyServer.address().port;
      resolve(proxyPort);
    });
  });
}

function downloadWithRedirects(targetUrl, headers, destBasePath, onProgress, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_) {
      return reject(new Error("无效的音频下载地址"));
    }
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(
      parsed,
      {
        headers: Object.assign(
          { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
          headers || {}
        ),
      },
      (res) => {
        // 收到响应头后取消建连总超时，改为空闲流超时，防止大体积无损/Hi-Res 下载超过 25s 被误掐断
        req.setTimeout(0);
        const code = res.statusCode || 200;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          downloadWithRedirects(nextUrl, headers, destBasePath, onProgress, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return reject(new Error(`下载失败 (HTTP ${code})`));
        }

        const ext = guessExtFromUrlAndType(targetUrl, res.headers["content-type"]);
        let finalPath = `${destBasePath}${ext}`;
        let counter = 1;
        while (fs.existsSync(finalPath)) {
          finalPath = `${destBasePath} (${counter})${ext}`;
          counter += 1;
        }

        const total = parseInt(res.headers["content-length"] || "0", 10);
        let received = 0;
        let lastEmit = 0;
        let idleTimer = null;
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            res.destroy(new Error("下载流空闲超时"));
          }, 30000);
        };
        resetIdle();
        const ws = fs.createWriteStream(finalPath);

        res.on("data", (chunk) => {
          resetIdle();
          received += chunk.length;
          const now = Date.now();
          if (now - lastEmit > 160) {
            lastEmit = now;
            const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0;
            onProgress({ received, total, percent });
          }
        });

        res.pipe(ws);
        ws.on("finish", () => {
          clearTimeout(idleTimer);
          ws.close(() => {
            if (received < 1024) {
              try {
                fs.unlinkSync(finalPath);
              } catch (_) {}
              return reject(new Error("下载的文件为空或受版权限制"));
            }
            onProgress({ received, total: total || received, percent: 100 });
            resolve({ filePath: finalPath, size: received, ext });
          });
        });
        ws.on("error", (err) => {
          clearTimeout(idleTimer);
          try {
            fs.unlinkSync(finalPath);
          } catch (_) {}
          reject(err);
        });
        res.on("error", (err) => {
          clearTimeout(idleTimer);
          ws.destroy();
          reject(err);
        });
      }
    );
    req.setTimeout(25000, () => {
      req.destroy();
      reject(new Error("下载连接超时"));
    });
    req.on("error", reject);
  });
}

function getStateFilePath() {
  return path.join(app.getPath("userData"), "player-state.json");
}

function getDefaultDownloadDir() {
  return path.join(app.getPath("music"), "Sakura");
}

let cachedPlayerState = null;
let saveStateTimer = null;
let stateDirty = false;

function getDefaultPlayerState() {
  return {
    favorites: [],
    playlists: [],
    recent: [],
    downloads: [],
    localSongs: [],
    searchHistory: [],
    downloadDir: getDefaultDownloadDir(),
    volume: 0.85,
    playMode: "list",
    quality: "standard",
    theme: "dark",
    stageStyle: "mono",
    eqPreset: "flat",
    playbackRate: 1,
    crossfade: true,
    autoResume: true,
    closeToTray: false,
    wallpaperPath: "",
    wallpaperType: "",
    wallpaperScope: "stage",
    wallpaperDim: 0.32,
    glassOpacity: 0.88,
    auddToken: "",
    updateFeedUrl: DEFAULT_UPDATE_FEED_URL,
    autoCheckUpdate: true,
    userComments: {},
    likedCommentIds: [],
    desktopLyricOpen: false,
    taskbarLyricOpen: false,
    lastQueue: [],
    lastIndex: -1,
    lastTime: 0,
    desktopLyric: {
      fontSize: 26,
      color: "#ffffff",
      singleLine: false,
      align: "center",
      glassBg: false,
      locked: false,
      x: null,
      y: null,
    },
    taskbarLyric: {
      darkText: false,
      locked: false,
      x: null,
    },
  };
}

function readPlayerState() {
  if (cachedPlayerState) return cachedPlayerState;
  const defaults = getDefaultPlayerState();
  try {
    const f = getStateFilePath();
    if (fs.existsSync(f)) {
      const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
      cachedPlayerState = Object.assign({}, defaults, parsed);
      return cachedPlayerState;
    }
  } catch (_) {}
  cachedPlayerState = defaults;
  return cachedPlayerState;
}

function flushPlayerStateSync() {
  clearTimeout(saveStateTimer);
  saveStateTimer = null;
  if (!stateDirty || !cachedPlayerState) return;
  try {
    fs.writeFileSync(getStateFilePath(), JSON.stringify(cachedPlayerState, null, 2), "utf8");
    stateDirty = false;
  } catch (_) {}
}

function writePlayerState(patch) {
  const cur = readPlayerState();
  cachedPlayerState = Object.assign({}, cur, patch || {});
  stateDirty = true;
  clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    if (!stateDirty || !cachedPlayerState) return;
    const payload = JSON.stringify(cachedPlayerState, null, 2);
    stateDirty = false;
    fs.writeFile(getStateFilePath(), payload, "utf8", () => {});
  }, 260);
  return cachedPlayerState;
}

function parseLocalAudioFile(filePath) {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const parts = base.split(/\s*-\s*/);
  const artist = parts.length >= 2 ? parts[0].trim() : "本地音频";
  const title = parts.length >= 2 ? parts.slice(1).join(" - ").trim() : base;
  return {
    id: `local_${crypto.createHash("md5").update(filePath).digest("hex").slice(0, 12)}`,
    title,
    artist,
    album: ext.replace(".", "").toUpperCase() + " 本地",
    artwork: "",
    duration: 0,
    localPath: filePath,
    _platform: "本地音乐",
  };
}

function scanAudioFilesInDir(dirPath, depth = 0) {
  const exts = new Set([".mp3", ".flac", ".wav", ".m4a", ".ogg", ".aac"]);
  const found = [];
  if (depth > 4) return found;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
        found.push(parseLocalAudioFile(full));
      } else if (entry.isDirectory() && !entry.name.startsWith(".")) {
        found.push(...scanAudioFilesInDir(full, depth + 1));
      }
    }
  } catch (_) {}
  return found;
}

let otaWatchdogTimer = null;
let activeOtaWebVersion = "";

function getOtaPaths() {
  const dir = app.getPath("userData");
  return {
    otaDir: path.join(dir, "ota-renderer"),
    metaPath: path.join(dir, "ota-meta.json"),
    builtinDir: path.join(__dirname, "renderer"),
  };
}

function rollbackOtaRenderer() {
  const { otaDir, metaPath } = getOtaPaths();
  activeOtaWebVersion = "";
  try { fs.rmSync(otaDir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(metaPath, { force: true }); } catch (_) {}
}

function resolveRendererDir() {
  const { otaDir, metaPath, builtinDir } = getOtaPaths();
  try {
    if (!fs.existsSync(metaPath) || !fs.existsSync(path.join(otaDir, "index.html"))) {
      activeOtaWebVersion = "";
      return { dir: builtinDir, isOta: false, needWatchdog: false };
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    // 若用户安装了新版完整安装包（nativeVersion 变化），自动清除旧热更包优先用新壳内置界面
    if (!meta || meta.nativeVersion !== app.getVersion()) {
      rollbackOtaRenderer();
      return { dir: builtinDir, isOta: false, needWatchdog: false };
    }
    // 若上次启动热更包未上报 ready（崩溃/白屏），自动安全回滚至内置版
    if (meta.status === "booting") {
      rollbackOtaRenderer();
      return { dir: builtinDir, isOta: false, needWatchdog: false };
    }
    let needWatchdog = false;
    if (meta.status === "pending") {
      meta.status = "booting";
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
      needWatchdog = true;
    }
    activeOtaWebVersion = String(meta.webVersion || "");
    return { dir: otaDir, isOta: true, needWatchdog };
  } catch (_) {
    rollbackOtaRenderer();
    return { dir: builtinDir, isOta: false, needWatchdog: false };
  }
}

function loadMainRendererWithGuard() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(otaWatchdogTimer);
  otaWatchdogTimer = null;
  const resolved = resolveRendererDir();
  mainWindow.loadFile(path.join(resolved.dir, "index.html"));
  if (resolved.isOta && resolved.needWatchdog) {
    otaWatchdogTimer = setTimeout(() => {
      rollbackOtaRenderer();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
      }
    }, 8000);
  }
}

function getRendererHtmlPath(fileName) {
  const { otaDir, builtinDir } = getOtaPaths();
  const otaCandidate = path.join(otaDir, fileName);
  if (activeOtaWebVersion && fs.existsSync(otaCandidate)) return otaCandidate;
  return path.join(builtinDir, fileName);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    transparent: false,
    backgroundColor: "#09090b",
    icon: path.join(__dirname, "..", "assets", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
      backgroundThrottling: false,
    },
  });

  // 正式打包版彻底阻断 DevTools、源码查看快捷键与调试附加
  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
    mainWindow.webContents.on("devtools-opened", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.closeDevTools();
      }
    });
    mainWindow.webContents.on("before-input-event", (event, input) => {
      const k = String(input.key || "").toLowerCase();
      if (
        k === "f12" ||
        ((input.control || input.meta) && input.shift && (k === "i" || k === "j" || k === "c")) ||
        ((input.control || input.meta) && k === "u")
      ) {
        event.preventDefault();
      }
    });
  }

  mainWindow.on("maximize", () => mainWindow.webContents.send("win:maximized", true));
  mainWindow.on("unmaximize", () => mainWindow.webContents.send("win:maximized", false));
  // 解除软件级 60fps 封顶，解锁高刷显示器原生满帧（240Hz）
  try { mainWindow.webContents.setFrameRate(240); } catch (_) {}
  mainWindow.on("close", (e) => {
    if (!isAppQuitting && readPlayerState().closeToTray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", () => {
    isAppQuitting = true;
    if (hoverPollTimer) {
      clearInterval(hoverPollTimer);
      hoverPollTimer = null;
    }
    if (lyricWindow && !lyricWindow.isDestroyed()) {
      lyricWindow.close();
      lyricWindow = null;
    }
    if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) {
      taskbarLyricWindow.close();
      taskbarLyricWindow = null;
    }
  });

  loadMainRendererWithGuard();
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(__dirname, "..", "assets", "icon.ico");
  const fallbackPng = path.join(__dirname, "..", "assets", "icon.png");
  const img = nativeImage.createFromPath(fs.existsSync(iconPath) ? iconPath : fallbackPng);
  tray = new Tray(img);
  tray.setToolTip("Sakura 音乐播放器");
  const sendCtrl = (action) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop-lyric:control", action);
    }
  };
  const showMain = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };
  const rebuildMenu = () =>
    Menu.buildFromTemplate([
      { label: "显示 / 隐藏主窗口", click: () => (mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized() ? mainWindow.hide() : showMain()) },
      { type: "separator" },
      { label: "播放 / 暂停", click: () => sendCtrl("toggle") },
      { label: "上一首", click: () => sendCtrl("prev") },
      { label: "下一首", click: () => sendCtrl("next") },
      { type: "separator" },
      { label: "开关桌面歌词", click: () => toggleDesktopLyricWindow() },
      { label: "开关任务栏歌词", click: () => toggleTaskbarLyricWindow() },
      { type: "separator" },
      {
        label: "检查更新",
        click: () => {
          showMain();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("updater:open-modal");
          }
          if (liveUpdater) liveUpdater.check({ silent: false }).catch(() => {});
        },
      },
      { type: "separator" },
      {
        label: "退出 Sakura",
        click: () => {
          isAppQuitting = true;
          flushPlayerStateSync();
          app.quit();
        },
      },
    ]);
  tray.setContextMenu(rebuildMenu());
  tray.on("click", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
    else showMain();
  });
  tray.on("double-click", showMain);
}

let lyricDragTimer = null;
let taskbarDragTimer = null;
let hoverPollTimer = null;

function ensureHoverPoller() {
  if (hoverPollTimer) return;
  hoverPollTimer = setInterval(() => {
    const hasL = lyricWindow && !lyricWindow.isDestroyed();
    const hasT = taskbarLyricWindow && !taskbarLyricWindow.isDestroyed();
    if (!hasL && !hasT) {
      clearInterval(hoverPollTimer);
      hoverPollTimer = null;
      return;
    }
    const pt = screen.getCursorScreenPoint();
    if (hasL) {
      const b = lyricWindow.getBounds();
      const inside = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
      if (lyricWindow.__lastHover !== inside) {
        lyricWindow.__lastHover = inside;
        lyricWindow.webContents.send("desktop-lyric:hover", inside);
      }
    }
    if (hasT) {
      const b = taskbarLyricWindow.getBounds();
      const inside = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
      if (taskbarLyricWindow.__lastHover !== inside) {
        taskbarLyricWindow.__lastHover = inside;
        taskbarLyricWindow.webContents.send("taskbar-lyric:hover", inside);
      }
    }
  }, 90);
}

function toggleDesktopLyricWindow() {
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.close();
    lyricWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop-lyric:state", false);
    }
    return false;
  }

  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  const winW = 680;
  const winH = 108;
  const savedCfg = Object.assign(
    { fontSize: 26, color: "#ffffff", singleLine: false, align: "center", glassBg: false, x: null, y: null },
    readPlayerState().desktopLyric || {}
  );
  let startX = typeof savedCfg.x === "number" ? savedCfg.x : Math.round((width - winW) / 2);
  let startY = typeof savedCfg.y === "number" ? savedCfg.y : height - winH - 28;
  startX = Math.max(0, Math.min(width - winW, startX));
  startY = Math.max(0, Math.min(height - winH, startY));

  lyricWindow = new BrowserWindow({
    width: winW,
    height: winH,
    minWidth: winW,
    maxWidth: winW,
    minHeight: winH,
    maxHeight: winH,
    x: startX,
    y: startY,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "lyric-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  });
  lyricWindow.__fixedSize = { width: winW, height: winH };

  lyricWindow.setAlwaysOnTop(true, "screen-saver");
  lyricWindow.loadFile(getRendererHtmlPath("desktop-lyric.html"));
  lyricWindow.webContents.on("did-finish-load", () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) {
      lyricWindow.webContents.send("desktop-lyric:config", savedCfg);
      lyricWindow.webContents.send("desktop-lyric:data", lastLyricData);
    }
  });
  let savePosTimer = null;
  lyricWindow.on("moved", () => {
    clearTimeout(savePosTimer);
    savePosTimer = setTimeout(() => {
      if (!lyricWindow || lyricWindow.isDestroyed()) return;
      const [x, y] = lyricWindow.getPosition();
      const cur = readPlayerState().desktopLyric || {};
      writePlayerState({ desktopLyric: Object.assign({}, cur, { x, y }) });
    }, 300);
  });
  lyricWindow.on("closed", () => {
    if (lyricDragTimer) {
      clearInterval(lyricDragTimer);
      lyricDragTimer = null;
    }
    lyricWindow = null;
    if (!isAppQuitting) writePlayerState({ desktopLyricOpen: false });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop-lyric:state", false);
    }
  });
  ensureHoverPoller();
  writePlayerState({ desktopLyricOpen: true });

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop-lyric:state", true);
  }
  return true;
}

function toggleTaskbarLyricWindow() {
  if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) {
    taskbarLyricWindow.close();
    taskbarLyricWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("taskbar-lyric:state", false);
    }
    return false;
  }

  const display = screen.getPrimaryDisplay();
  const full = display.bounds;
  const work = display.workArea;
  const barH = Math.max(36, full.height - work.height);
  const winW = 400;
  const winH = Math.min(40, barH);
  const saved = Object.assign({ darkText: false, locked: false, x: null }, readPlayerState().taskbarLyric || {});
  let startX = typeof saved.x === "number" ? saved.x : 24;
  startX = Math.max(8, Math.min(full.width - winW - 8, startX));
  const startY = work.y + work.height + Math.max(0, Math.floor((barH - winH) / 2));

  taskbarLyricWindow = new BrowserWindow({
    width: winW,
    height: winH,
    minWidth: winW,
    maxWidth: winW,
    minHeight: winH,
    maxHeight: winH,
    x: startX,
    y: startY,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "taskbar-lyric-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  });
  taskbarLyricWindow.__fixedBounds = { y: startY, width: winW, height: winH, maxX: full.width - winW };
  taskbarLyricWindow.setAlwaysOnTop(true, "screen-saver");
  taskbarLyricWindow.loadFile(getRendererHtmlPath("taskbar-lyric.html"));
  taskbarLyricWindow.webContents.on("did-finish-load", () => {
    if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) {
      taskbarLyricWindow.webContents.send("taskbar-lyric:config", saved);
      taskbarLyricWindow.webContents.send("taskbar-lyric:data", lastLyricData);
    }
  });
  taskbarLyricWindow.on("closed", () => {
    if (taskbarDragTimer) {
      clearInterval(taskbarDragTimer);
      taskbarDragTimer = null;
    }
    taskbarLyricWindow = null;
    if (!isAppQuitting) writePlayerState({ taskbarLyricOpen: false });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("taskbar-lyric:state", false);
    }
  });
  ensureHoverPoller();
  writePlayerState({ taskbarLyricOpen: true });
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("taskbar-lyric:state", true);
  }
  return true;
}

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        "*://*.hdslb.com/*",
        "*://*.bilivideo.com/*",
        "*://*.gtimg.cn/*",
        "*://*.music.126.net/*",
        "*://*.kuwo.cn/*",
      ],
    },
    (details, callback) => {
      const headers = Object.assign({}, details.requestHeaders);
      if (details.url.includes("hdslb.com") || details.url.includes("bilivideo.com")) {
        headers.Referer = "https://www.bilibili.com/";
      } else if (details.url.includes("gtimg.cn")) {
        headers.Referer = "https://y.qq.com/";
      } else if (details.url.includes("music.126.net")) {
        headers.Referer = "https://music.163.com/";
      } else if (details.url.includes("kuwo.cn")) {
        headers.Referer = "https://www.kuwo.cn/";
      }
      callback({ requestHeaders: headers });
    }
  );

  await startStreamProxy();

  adminAuth = new AdminAuthGuard(app.getPath("userData"));
  pluginManager = new PluginManager(app.getPath("userData"));
  await pluginManager.init();

  // 管理员高强度认证（主进程 PBKDF2 慢哈希 + 防爆破锁定 + 反调试 + 闭环会话令牌）
  ipcMain.handle("admin:unlock", (_, rawPassword) => adminAuth.unlock(rawPassword));
  ipcMain.handle("admin:lock", () => adminAuth.lock());
  ipcMain.handle("admin:status", (_, token) => adminAuth.verifyToken(token));

  ipcMain.on("win:minimize", () => mainWindow && mainWindow.minimize());
  ipcMain.on("win:maximize", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on("win:close", () => mainWindow && mainWindow.close());

  // 独立置顶桌面悬浮歌词控制
  ipcMain.handle("desktop-lyric:toggle", () => toggleDesktopLyricWindow());
  ipcMain.on("desktop-lyric:update", (_, data) => {
    lastLyricData = Object.assign({}, lastLyricData, data || {});
    if (tray && lastLyricData.title) {
      const tip = lastLyricData.artist
        ? `Sakura · ${lastLyricData.title} - ${lastLyricData.artist}`
        : `Sakura · ${lastLyricData.title}`;
      tray.setToolTip(tip.slice(0, 120));
    }
    if (lyricWindow && !lyricWindow.isDestroyed()) {
      lyricWindow.webContents.send("desktop-lyric:data", lastLyricData);
    }
    if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) {
      taskbarLyricWindow.webContents.send("taskbar-lyric:data", lastLyricData);
    }
  });
  ipcMain.on("desktop-lyric:close", () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close();
  });
  ipcMain.on("desktop-lyric:drag-start", () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    if (lyricDragTimer) clearInterval(lyricDragTimer);
    const startCursor = screen.getCursorScreenPoint();
    const startBounds = lyricWindow.getBounds();
    const fixed = lyricWindow.__fixedSize || { width: 680, height: 108 };
    lyricDragTimer = setInterval(() => {
      if (!lyricWindow || lyricWindow.isDestroyed()) {
        clearInterval(lyricDragTimer);
        lyricDragTimer = null;
        return;
      }
      const pt = screen.getCursorScreenPoint();
      lyricWindow.setBounds({
        x: Math.round(startBounds.x + (pt.x - startCursor.x)),
        y: Math.round(startBounds.y + (pt.y - startCursor.y)),
        width: fixed.width,
        height: fixed.height,
      });
    }, 4);
  });
  ipcMain.on("desktop-lyric:drag-end", () => {
    if (lyricDragTimer) {
      clearInterval(lyricDragTimer);
      lyricDragTimer = null;
    }
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    const b = lyricWindow.getBounds();
    const cur = readPlayerState().desktopLyric || {};
    writePlayerState({ desktopLyric: Object.assign({}, cur, { x: b.x, y: b.y }) });
  });
  ipcMain.on("desktop-lyric:save-config", (_, patch) => {
    const cur = readPlayerState().desktopLyric || {};
    writePlayerState({ desktopLyric: Object.assign({}, cur, patch || {}) });
  });
  ipcMain.on("desktop-lyric:ignore-mouse", (_, ignore) => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    if (ignore) {
      lyricWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      lyricWindow.setIgnoreMouseEvents(false);
    }
  });
  ipcMain.on("desktop-lyric:unlock", () => {
    const cur = readPlayerState().desktopLyric || {};
    const next = Object.assign({}, cur, { locked: false });
    writePlayerState({ desktopLyric: next });
    if (lyricWindow && !lyricWindow.isDestroyed()) {
      lyricWindow.setIgnoreMouseEvents(false);
      lyricWindow.webContents.send("desktop-lyric:config", next);
    }
  });

  // 任务栏歌词控制（支持 ◀/▶ 按钮微调 + 60fps 水平自由拖动）
  ipcMain.handle("taskbar-lyric:toggle", () => toggleTaskbarLyricWindow());
  ipcMain.on("taskbar-lyric:close", () => {
    if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) taskbarLyricWindow.close();
  });
  ipcMain.on("taskbar-lyric:nudge-x", (_, dx) => {
    if (!taskbarLyricWindow || taskbarLyricWindow.isDestroyed()) return;
    const b = taskbarLyricWindow.getBounds();
    const fb = taskbarLyricWindow.__fixedBounds || { y: b.y, width: 400, height: 40, maxX: 1520 };
    const nextX = Math.max(0, Math.min(fb.maxX, Math.round(b.x + (dx || 0))));
    taskbarLyricWindow.setBounds({ x: nextX, y: fb.y, width: fb.width, height: fb.height });
    const cur = readPlayerState().taskbarLyric || {};
    writePlayerState({ taskbarLyric: Object.assign({}, cur, { x: nextX }) });
  });
  ipcMain.on("taskbar-lyric:drag-start", () => {
    if (!taskbarLyricWindow || taskbarLyricWindow.isDestroyed()) return;
    if (taskbarDragTimer) clearInterval(taskbarDragTimer);
    const startCursor = screen.getCursorScreenPoint();
    const startBounds = taskbarLyricWindow.getBounds();
    const fb = taskbarLyricWindow.__fixedBounds || { y: startBounds.y, width: 400, height: 40, maxX: 1520 };
    taskbarDragTimer = setInterval(() => {
      if (!taskbarLyricWindow || taskbarLyricWindow.isDestroyed()) {
        clearInterval(taskbarDragTimer);
        taskbarDragTimer = null;
        return;
      }
      const pt = screen.getCursorScreenPoint();
      const nextX = Math.max(0, Math.min(fb.maxX, Math.round(startBounds.x + (pt.x - startCursor.x))));
      taskbarLyricWindow.setBounds({ x: nextX, y: fb.y, width: fb.width, height: fb.height });
    }, 4);
  });
  ipcMain.on("taskbar-lyric:drag-end", () => {
    if (taskbarDragTimer) {
      clearInterval(taskbarDragTimer);
      taskbarDragTimer = null;
    }
    if (!taskbarLyricWindow || taskbarLyricWindow.isDestroyed()) return;
    const b = taskbarLyricWindow.getBounds();
    const cur = readPlayerState().taskbarLyric || {};
    writePlayerState({ taskbarLyric: Object.assign({}, cur, { x: b.x }) });
  });
  ipcMain.on("taskbar-lyric:save-config", (_, patch) => {
    const cur = readPlayerState().taskbarLyric || {};
    writePlayerState({ taskbarLyric: Object.assign({}, cur, patch || {}) });
  });
  ipcMain.on("taskbar-lyric:ignore-mouse", (_, ignore) => {
    if (!taskbarLyricWindow || taskbarLyricWindow.isDestroyed()) return;
    if (ignore) taskbarLyricWindow.setIgnoreMouseEvents(true, { forward: true });
    else taskbarLyricWindow.setIgnoreMouseEvents(false);
  });
  ipcMain.on("taskbar-lyric:unlock", () => {
    const cur = readPlayerState().taskbarLyric || {};
    const next = Object.assign({}, cur, { locked: false });
    writePlayerState({ taskbarLyric: next });
    if (taskbarLyricWindow && !taskbarLyricWindow.isDestroyed()) {
      taskbarLyricWindow.setIgnoreMouseEvents(false);
      taskbarLyricWindow.webContents.send("taskbar-lyric:config", next);
    }
  });
  ipcMain.on("desktop-lyric:control", (_, action) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop-lyric:control", action);
    }
  });

  // 音乐源脚本管理（主进程强制校验管理员会话令牌，未解锁一律拦截）
  ipcMain.handle("plugins:list", (_, token) => {
    if (!adminAuth.verifyToken(token)) return [];
    return pluginManager.listPlugins();
  });
  ipcMain.handle("plugins:managed-status", () => pluginManager.getManagedStatus());
  ipcMain.handle("plugins:sources", () => pluginManager.getSearchableSources());
  ipcMain.handle("plugins:import-file", async (_, token) => {
    adminAuth.assertAuthorized(token);
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择你的音乐源脚本（MusicFree / LX Music .js）",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "音乐源脚本", extensions: ["js"] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const results = [];
    for (const fp of res.filePaths) {
      try {
        const r = await pluginManager.installFromLocalFile(fp);
        results.push({ name: r.plugin.name, ok: true });
      } catch (e) {
        results.push({ name: path.basename(fp), ok: false, error: e.message });
      }
    }
    return { ok: true, results, plugins: pluginManager.listPlugins() };
  });
  ipcMain.handle("plugins:import-url", async (_, url, token) => {
    adminAuth.assertAuthorized(token);
    return pluginManager.installFromUrl(url);
  });
  ipcMain.handle("plugins:remove", (_, id, token) => {
    adminAuth.assertAuthorized(token);
    return pluginManager.removePlugin(id);
  });
  ipcMain.handle("plugins:toggle", (_, id, enabled, token) => {
    adminAuth.assertAuthorized(token);
    return pluginManager.togglePlugin(id, enabled);
  });
  ipcMain.handle("plugins:update-vars", (_, id, vars, token) => {
    adminAuth.assertAuthorized(token);
    return pluginManager.updatePluginVars(id, vars);
  });
  ipcMain.handle("plugins:test", async (_, id, token) => {
    adminAuth.assertAuthorized(token);
    return pluginManager.testPlugin(id);
  });

  // 搜索、播放、榜单、歌词
  ipcMain.handle("music:search", async (_, sourceId, query, page) =>
    pluginManager.search(sourceId, query, page)
  );
  ipcMain.handle("music:play-url", async (_, musicItem, quality, opts) => {
    // 优先播本地已存在文件（已下载或导入的本地音乐）
    if (musicItem.localPath && fs.existsSync(musicItem.localPath)) {
      return { url: registerLocalFile(musicItem.localPath), usedSource: "本地文件" };
    }
    const media = await pluginManager.getMediaSource(musicItem, quality, opts || {});
    const proxyUrl = registerStreamTarget(media.url, media.headers);
    return {
      url: proxyUrl,
      usedSource: media.usedSource || "",
      usedPluginId: media.usedPluginId || "",
      switchedTo: media.switchedTo || "",
    };
  });
  ipcMain.handle("music:prefetch-url", async (_, musicItem, quality) => {
    if (!musicItem || musicItem.localPath) return { ok: true };
    try {
      await pluginManager.getMediaSource(musicItem, quality);
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  });
  ipcMain.handle("music:lyric", async (_, musicItem) => pluginManager.getLyric(musicItem));
  ipcMain.handle("music:comments", async (_, musicItem, page, opts) =>
    pluginManager.getSongComments(musicItem, page || 1, 30, opts || {})
  );
  ipcMain.handle("music:discover-charts", () => pluginManager.getDiscoverCharts());
  ipcMain.handle("music:discover-chart-songs", (_, mode, pluginId, chartItem) =>
    pluginManager.getDiscoverChartSongs(mode, pluginId, chartItem)
  );
  ipcMain.handle("music:daily-recommend", (_, seedArtists, refreshSalt) =>
    pluginManager.getDailyRecommend(seedArtists, refreshSalt)
  );
  ipcMain.handle("music:recognize-lyric", (_, snippet) => pluginManager.recognizeByLyric(snippet));
  ipcMain.handle("music:recognize-audio", (_, base64Audio, token) =>
    pluginManager.recognizeByAudio(base64Audio, token)
  );
  ipcMain.handle("music:import-playlist-url", (_, urlText) =>
    pluginManager.importPlaylistFromUrl(urlText)
  );
  ipcMain.handle("music:replace-source", async (_, songs, targetSourceId) => {
    return await pluginManager.replaceSongsSource(songs, targetSourceId, (progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("playlist:replace-progress", progress);
      }
    });
  });

  // 音频高速下载管理
  ipcMain.handle("download:choose-dir", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择音频下载保存文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const dir = res.filePaths[0];
    writePlayerState({ downloadDir: dir });
    return { ok: true, dir };
  });

  ipcMain.handle("download:open-folder", (_, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      if (stat.isFile()) shell.showItemInFolder(targetPath);
      else shell.openPath(targetPath);
    } else {
      const dir = readPlayerState().downloadDir || getDefaultDownloadDir();
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
    }
  });

  ipcMain.handle("download:delete-file", (_, filePath) => {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {}
    return true;
  });

  ipcMain.handle("download:start", async (_, musicItem, quality) => {
    const st = readPlayerState();
    const saveDir = st.downloadDir || getDefaultDownloadDir();
    fs.mkdirSync(saveDir, { recursive: true });

    const taskId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const emit = (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("download:progress", Object.assign({ id: taskId }, payload));
      }
    };

    emit({
      title: musicItem.title,
      artist: musicItem.artist,
      artwork: musicItem.artwork || "",
      status: "resolving",
      percent: 0,
    });

    try {
      const media = await pluginManager.getMediaSource(musicItem, quality || st.quality || "standard");
      const fileBase = sanitizeFileName(
        musicItem.artist ? `${musicItem.artist} - ${musicItem.title}` : musicItem.title
      );
      const destBasePath = path.join(saveDir, fileBase);

      emit({ status: "downloading", percent: 2, usedSource: media.usedSource });
      const result = await downloadWithRedirects(media.url, media.headers, destBasePath, (p) => {
        emit({ status: "downloading", percent: p.percent, received: p.received, total: p.total });
      });

      const record = {
        id: taskId,
        title: musicItem.title,
        artist: musicItem.artist,
        album: musicItem.album || "",
        artwork: musicItem.artwork || "",
        duration: musicItem.duration || 0,
        localPath: result.filePath,
        size: result.size,
        ext: result.ext,
        usedSource: media.usedSource || "",
        downloadedAt: Date.now(),
        _platform: "已下载",
      };

      const cur = readPlayerState();
      const nextDownloads = [record, ...(cur.downloads || []).filter((d) => d.localPath !== record.localPath)];
      writePlayerState({ downloads: nextDownloads });

      emit({ status: "done", percent: 100, record });
      return { ok: true, record };
    } catch (err) {
      emit({ status: "error", error: err.message });
      throw err;
    }
  });

  // 导入本地音频文件/文件夹
  ipcMain.handle("local:import-files", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择本地音频文件",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "音频文件", extensions: ["mp3", "flac", "wav", "m4a", "ogg", "aac"] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const added = res.filePaths.map(parseLocalAudioFile);
    const cur = readPlayerState();
    const map = new Map((cur.localSongs || []).map((s) => [s.localPath, s]));
    added.forEach((s) => map.set(s.localPath, s));
    const merged = [...map.values()];
    writePlayerState({ localSongs: merged });
    return { ok: true, added: added.length, localSongs: merged };
  });

  ipcMain.handle("local:import-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择本地音乐文件夹",
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const added = scanAudioFilesInDir(res.filePaths[0]);
    const cur = readPlayerState();
    const map = new Map((cur.localSongs || []).map((s) => [s.localPath, s]));
    added.forEach((s) => map.set(s.localPath, s));
    const merged = [...map.values()];
    writePlayerState({ localSongs: merged });
    return { ok: true, added: added.length, localSongs: merged };
  });

  ipcMain.handle("state:load", () => {
    const st = Object.assign({}, readPlayerState());
    delete st.updateFeedUrl;
    if (st.wallpaperPath && fs.existsSync(st.wallpaperPath)) {
      st.wallpaperUrl = registerLocalFile(st.wallpaperPath);
    } else {
      st.wallpaperUrl = "";
      st.wallpaperPath = "";
      st.wallpaperType = "";
    }
    return st;
  });
  ipcMain.handle("state:save", (_, patch) => {
    const clean = Object.assign({}, patch || {});
    // 禁止通过普通状态写入接口篡改更新推送源地址
    delete clean.updateFeedUrl;
    delete clean.wallpaperUrl;
    return writePlayerState(clean);
  });

  // 自定义原画 4K 图片 / 动态视频壁纸（本地零压缩流代理直出）
  ipcMain.handle("wallpaper:pick", async (_, kind) => {
    const isVideo = kind === "video";
    const res = await dialog.showOpenDialog(mainWindow, {
      title: isVideo ? "选择动态视频壁纸（支持 4K MP4 / WebM）" : "选择高清静态壁纸（支持 4K/8K 原画图片）",
      properties: ["openFile"],
      filters: isVideo
        ? [{ name: "动态视频壁纸", extensions: ["mp4", "webm", "mov", "m4v"] }]
        : [{ name: "高清图片壁纸", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif"] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const fp = res.filePaths[0];
    const type = isVideo ? "video" : "image";
    writePlayerState({ wallpaperPath: fp, wallpaperType: type });
    return { ok: true, type, name: path.basename(fp), url: registerLocalFile(fp) };
  });
  ipcMain.handle("wallpaper:clear", () => {
    writePlayerState({ wallpaperPath: "", wallpaperType: "" });
    return { ok: true };
  });

  // 歌单与收藏数据本地备份 / 恢复（JSON 格式，电脑手机互通）
  ipcMain.handle("backup:export", async () => {
    const cur = readPlayerState();
    const res = await dialog.showSaveDialog(mainWindow, {
      title: "导出 Sakura 歌单与收藏备份",
      defaultPath: `Sakura-歌单备份-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON 备份文件", extensions: ["json"] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    const payload = {
      app: "Sakura",
      schema: 1,
      exportedAt: new Date().toISOString(),
      favorites: cur.favorites || [],
      playlists: cur.playlists || [],
    };
    fs.writeFileSync(res.filePath, JSON.stringify(payload, null, 2), "utf8");
    return {
      ok: true,
      filePath: res.filePath,
      favCount: payload.favorites.length,
      plCount: payload.playlists.length,
    };
  });
  ipcMain.handle("backup:import", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择 Sakura 歌单备份文件 (.json)",
      properties: ["openFile"],
      filters: [{ name: "JSON 备份文件", extensions: ["json"] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const parsed = JSON.parse(fs.readFileSync(res.filePaths[0], "utf8"));
    if (!parsed || (!Array.isArray(parsed.favorites) && !Array.isArray(parsed.playlists))) {
      throw new Error("备份文件格式不正确");
    }
    return {
      ok: true,
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
    };
  });

  // 实时推送更新引擎（支持：1. 应用内 ~150KB 秒级 OTA 热更新；2. 远端加密音源静默热推送；3. 大版本完整安装包升级）
  liveUpdater = new LiveUpdater({
    currentVersion: app.getVersion(),
    tempDir: app.getPath("temp"),
    userDataDir: app.getPath("userData"),
    getConfig: () => readPlayerState(),
    getActiveWebVersion: () => activeOtaWebVersion || app.getVersion(),
    onStatus: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("updater:status", payload);
      }
    },
    onSourcesPush: async (remoteSources, sourcesVersion) => {
      const res = await pluginManager.syncRemoteSources(remoteSources, sourcesVersion);
      if (res && res.updated && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("sources:managed-updated", res);
      }
      return res;
    },
  });

  ipcMain.handle("ota:mark-ready", () => {
    clearTimeout(otaWatchdogTimer);
    otaWatchdogTimer = null;
    try {
      const { metaPath } = getOtaPaths();
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (meta && meta.status !== "verified") {
          meta.status = "verified";
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
        }
      }
    } catch (_) {}
    const effVer = liveUpdater.getEffectiveVersion();
    if (liveUpdater.stagedOtaVersion && compareVersions(liveUpdater.stagedOtaVersion, effVer) <= 0) {
      liveUpdater.stagedOtaVersion = "";
    }
    return { ok: true, webVersion: effVer };
  });

  ipcMain.handle("ota:apply-now", () => {
    liveUpdater.stagedOtaVersion = "";
    loadMainRendererWithGuard();
    return { ok: true };
  });

  ipcMain.handle("updater:get-info", (_, token) => {
    const st = readPlayerState();
    const isAdmin = adminAuth.verifyToken(token);
    const effVer = liveUpdater.getEffectiveVersion();
    const stagedVer =
      liveUpdater.stagedOtaVersion && compareVersions(liveUpdater.stagedOtaVersion, effVer) > 0
        ? liveUpdater.stagedOtaVersion
        : "";
    return {
      version: effVer,
      nativeVersion: app.getVersion(),
      stagedOtaVersion: stagedVer,
      updateFeedUrl: isAdmin ? st.updateFeedUrl || DEFAULT_UPDATE_FEED_URL || "" : "",
      autoCheckUpdate: st.autoCheckUpdate !== false,
      latestInfo: liveUpdater.latestInfo,
      downloadedInstallerPath: liveUpdater.downloadedInstallerPath || "",
    };
  });
  ipcMain.handle("updater:save-config", (_, cfg, token) => {
    const patch = {
      autoCheckUpdate: cfg?.autoCheckUpdate !== false,
    };
    if (typeof cfg?.updateFeedUrl === "string") {
      adminAuth.assertAuthorized(token);
      patch.updateFeedUrl = cfg.updateFeedUrl.trim();
    }
    writePlayerState(patch);
    if (patch.autoCheckUpdate) liveUpdater.startAutoPolling();
    else liveUpdater.stopAutoPolling();
    return patch;
  });
  ipcMain.handle("updater:check", async (_, feedUrlOverride, token) => {
    const safeOverride = adminAuth.verifyToken(token) ? feedUrlOverride || "" : "";
    return await liveUpdater.check({ silent: false, feedUrlOverride: safeOverride });
  });
  ipcMain.handle("updater:download", async () => {
    return await liveUpdater.download();
  });
  ipcMain.handle("updater:install", () => {
    liveUpdater.launchInstaller();
    isAppQuitting = true;
    flushPlayerStateSync();
    setTimeout(() => app.quit(), 250);
    return { ok: true };
  });

  createWindow();
  createTray();

  // 启动时自动恢复上次开启的桌面歌词 / 任务栏歌词，并启动实时更新推送轮询
  const initSt = readPlayerState();
  mainWindow.webContents.once("did-finish-load", () => {
    if (initSt.desktopLyricOpen) toggleDesktopLyricWindow();
    if (initSt.taskbarLyricOpen) toggleTaskbarLyricWindow();
    if (initSt.autoCheckUpdate !== false) {
      liveUpdater.startAutoPolling();
    }
  });
});

app.on("before-quit", () => {
  isAppQuitting = true;
  if (liveUpdater) liveUpdater.stopAutoPolling();
  flushPlayerStateSync();
  if (tray) {
    try {
      tray.destroy();
    } catch (_) {}
    tray = null;
  }
});

app.on("window-all-closed", () => {
  flushPlayerStateSync();
  if (proxyServer) {
    try {
      proxyServer.close();
    } catch (_) {}
  }
  app.quit();
});
