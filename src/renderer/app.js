const QUALITY_LABELS = {
  low: "标准音质",
  standard: "高品音质",
  high: "无损音质",
  super: "Hi-Res音质",
};

const STAGE_STYLE_LABELS = {
  fluid: "流光流体",
  sakura: "落樱微风",
  rain: "胶片雨夜",
  vinyl: "黑胶留声",
  aurora: "极光律动",
};

const EQ_GAINS = {
  flat: [0, 0, 0, 0, 0],
  pop: [-1, 2, 4, 3, 1],
  rock: [5, 2, -1, 3, 5],
  electronic: [7, 4, 0, 2, 5],
  classical: [3, 1, 0, 3, 4],
  jazz: [3, 4, 1, -1, 2],
};

const state = {
  plugins: [],
  sources: [],
  queue: [],
  currentIndex: -1,
  currentSong: null,
  favorites: [],
  playlists: [],
  activePlaylistId: null,
  recent: [],
  downloads: [],
  activeDownloads: new Map(),
  localSongs: [],
  searchHistory: [],
  downloadDir: "",
  playMode: "list",
  quality: "standard",
  theme: "dark",
  stageStyle: "fluid",
  eqPreset: "flat",
  playbackRate: 1,
  crossfade: true,
  autoResume: true,
  closeToTray: false,
  sleepMode: "0",
  sleepEndAt: 0,
  volume: 0.85,
  muted: false,
  lyrics: [],
  activeLyricIdx: -1,
  searchQuery: "",
  searchSourceId: "",
  searchPage: 1,
  searchIsEnd: true,
  searchResults: [],
  discoverMode: "none",
  discoverPluginId: "",
  discoverCharts: [],
  activeChartId: "",
  discoverSongs: [],
  editingPluginId: null,
  pendingSongForPlaylist: null,
  promptCallback: null,
  filterFav: "",
  filterDl: "",
  filterLocal: "",
  filterPl: "",
  pluginTestStatus: {},
  currentView: "daily",
  prevViewBeforeSearch: "daily",
  dailySongs: [],
  dailySalt: 0,
  recognizeSongs: [],
  auddToken: "",
  isRecording: false,
  streamRetryCount: 0,
  consecutiveFailSkips: 0,
  prefetchedNextKey: "",
  pendingResumeTime: 0,
  adminUnlocked: false,
  userComments: {},
  likedCommentIds: new Set(),
  commentTab: "hot",
  commentHotPage: 1,
  commentNewPage: 1,
  commentSongKey: "",
  commentData: { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] },
};

const audio = document.getElementById("audio-el");
let playSessionId = 0;
let searchSessionId = 0;
let chartSessionId = 0;
let audioCtx = null;
let analyser = null;
let eqFilters = [];
let freqData = null;
let isSeeking = false;
let toastTimer = null;
let waveRafId = null;
let saveDebounceTimer = null;
let pendingStatePatch = {};
let lastSavedPlayTime = -1;
const downloadingSongKeys = new Set();

// 防抖合并保存，避免拖动音量条或进度记忆时高频写盘
function saveStateDebounced(patch, delay = 320) {
  Object.assign(pendingStatePatch, patch || {});
  clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    const out = pendingStatePatch;
    pendingStatePatch = {};
    window.api.saveState(out);
  }, delay);
}

// 接入 Windows 系统媒体键 & 锁屏/蓝牙耳机控制
function updateMediaSessionMeta(song) {
  if (!("mediaSession" in navigator) || !song) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title || "Sakura 音乐",
      artist: song.artist || "未知歌手",
      album: song.album || "",
      artwork: song.artwork ? [{ src: song.artwork, sizes: "500x500", type: "image/jpeg" }] : [],
    });
  } catch (_) {}
}

function initMediaSessionHandlers() {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.setActionHandler("play", () => {
      if (!audio.src && state.currentIndex >= 0) {
        playQueueIndex(state.currentIndex, state.pendingResumeTime || 0);
        state.pendingResumeTime = 0;
      } else {
        audio.play().catch(() => {});
      }
    });
    navigator.mediaSession.setActionHandler("pause", () => audio.pause());
    navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
    navigator.mediaSession.setActionHandler("nexttrack", () => playNext(false));
    navigator.mediaSession.setActionHandler("seekto", (d) => {
      if (d && typeof d.seekTime === "number" && audio.duration) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, d.seekTime));
      }
    });
  } catch (_) {}
}

function cleanError(err) {
  const raw = err && err.message ? String(err.message) : String(err || "未知错误");
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, "").trim();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function formatTime(sec) {
  if (!sec || isNaN(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function songKey(song) {
  if (!song) return "";
  if (song.localPath) return `local::${song.localPath}`;
  return `${song._lxSource || song._pluginId || ""}::${song.id || song.songmid || song.title}`;
}

function isFavorite(song) {
  if (!song) return false;
  const k = songKey(song);
  return state.favorites.some((f) => songKey(f) === k);
}

// 液态玻璃按钮：rAF 合批追踪鼠标高光（避免高回报率鼠标每像素触发同步回流）+ 点击水波纹
let pendingSpotEvent = null;
let spotRafId = null;
document.addEventListener(
  "pointermove",
  (e) => {
    const btn = e.target.closest(".glass-btn:not(.row-op-btn)");
    if (!btn) return;
    pendingSpotEvent = { btn, x: e.clientX, y: e.clientY };
    if (!spotRafId) {
      spotRafId = requestAnimationFrame(() => {
        spotRafId = null;
        const ev = pendingSpotEvent;
        pendingSpotEvent = null;
        if (!ev || !ev.btn.isConnected) return;
        const rect = ev.btn.getBoundingClientRect();
        ev.btn.style.setProperty("--mx", `${ev.x - rect.left}px`);
        ev.btn.style.setProperty("--my", `${ev.y - rect.top}px`);
      });
    }
  },
  { passive: true }
);

document.addEventListener("click", (e) => {
  // 关闭右键菜单
  if (!e.target.closest("#context-menu")) {
    document.getElementById("context-menu").classList.add("hidden");
  }
  // 关闭搜索历史
  if (!e.target.closest(".search-cluster")) {
    document.getElementById("search-history-pop").classList.add("hidden");
  }
  // 关闭音效、音质、风格浮层
  if (!e.target.closest("#eq-popover") && !e.target.closest("#eq-toggle-btn") && !e.target.closest("#mb-eq-btn")) {
    document.getElementById("eq-popover").classList.add("hidden");
    document.getElementById("eq-toggle-btn").classList.remove("active");
  }
  if (!e.target.closest("#quality-popover") && !e.target.closest("#quality-toggle-btn") && !e.target.closest("#mb-quality-btn")) {
    document.getElementById("quality-popover").classList.add("hidden");
    document.getElementById("quality-toggle-btn").classList.remove("active");
  }
  if (!e.target.closest("#stage-style-popover") && !e.target.closest("#stage-style-toggle-btn") && !e.target.closest("#mb-stage-style-pill")) {
    document.getElementById("stage-style-popover").classList.add("hidden");
    document.getElementById("stage-style-toggle-btn").classList.remove("active");
  }
  // 玻璃涟漪
  const btn = e.target.closest(".glass-btn");
  if (!btn) return;
  const rect = btn.getBoundingClientRect();
  const r = document.createElement("span");
  const size = Math.max(rect.width, rect.height);
  r.className = "ripple";
  r.style.width = `${size}px`;
  r.style.height = `${size}px`;
  r.style.left = `${e.clientX - rect.left - size / 2}px`;
  r.style.top = `${e.clientY - rect.top - size / 2}px`;
  btn.appendChild(r);
  setTimeout(() => r.remove(), 520);
});

// Web Audio 实时音频分析 + 5段均衡器
function ensureAudioGraph() {
  if (audioCtx) {
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return;
  }
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    const src = audioCtx.createMediaElementSource(audio);
    const freqs = [60, 230, 910, 3600, 14000];
    eqFilters = freqs.map((f, i) => {
      const flt = audioCtx.createBiquadFilter();
      flt.type = i === 0 ? "lowshelf" : i === freqs.length - 1 ? "highshelf" : "peaking";
      flt.frequency.value = f;
      flt.Q.value = 1.1;
      flt.gain.value = (EQ_GAINS[state.eqPreset] || EQ_GAINS.flat)[i];
      return flt;
    });
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.72;
    freqData = new Uint8Array(analyser.frequencyBinCount);

    let prev = src;
    for (const flt of eqFilters) {
      prev.connect(flt);
      prev = flt;
    }
    prev.connect(analyser);
    analyser.connect(audioCtx.destination);
  } catch (_) {}
}

// ==================== 动态氛围粒子 / 流体 / 极光 Canvas 引擎 ====================
// 仅在全屏播放页展开且窗口可见时按需运行，收起后立即停止渲染，零后台耗电
const ambientPools = {
  sakura: [],
  rainDrops: [],
  rainBeads: [],
  rainBokeh: [],
  vinylDust: [],
  auroraStars: [],
};
let ambientW = 0;
let ambientH = 0;
let ambientLastTs = 0;
let ambientPhase = 0;
let smoothBass = 0;

function ensureAmbientPools(w, h) {
  if (!w || !h) return;
  if (!ambientPools.sakura.length) {
    for (let i = 0; i < 38; i++) {
      ambientPools.sakura.push({
        x: Math.random() * w,
        y: Math.random() * h,
        size: 6 + Math.random() * 9,
        vx: 14 + Math.random() * 24,
        vy: 18 + Math.random() * 28,
        rot: Math.random() * Math.PI * 2,
        rotSpd: (Math.random() - 0.5) * 1.4,
        swayPhase: Math.random() * Math.PI * 2,
        swayAmp: 12 + Math.random() * 20,
        flip: Math.random() * Math.PI * 2,
        flipSpd: 0.8 + Math.random() * 1.4,
        alpha: 0.35 + Math.random() * 0.5,
      });
    }
  }
  if (!ambientPools.rainDrops.length) {
    for (let i = 0; i < 68; i++) {
      ambientPools.rainDrops.push({
        x: Math.random() * w,
        y: Math.random() * h,
        len: 18 + Math.random() * 34,
        spd: 380 + Math.random() * 340,
        alpha: 0.1 + Math.random() * 0.22,
      });
    }
    for (let i = 0; i < 16; i++) {
      ambientPools.rainBeads.push({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 1.8 + Math.random() * 2.8,
        spd: 8 + Math.random() * 24,
        pauseT: Math.random() * 2,
        alpha: 0.24 + Math.random() * 0.3,
      });
    }
    for (let i = 0; i < 5; i++) {
      ambientPools.rainBokeh.push({
        x: (0.1 + Math.random() * 0.8) * w,
        y: (0.12 + Math.random() * 0.72) * h,
        r: 48 + Math.random() * 75,
        warm: i % 2 === 0,
        phase: Math.random() * Math.PI * 2,
      });
    }
  }
  if (!ambientPools.vinylDust.length) {
    for (let i = 0; i < 30; i++) {
      ambientPools.vinylDust.push({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 0.9 + Math.random() * 1.8,
        vx: (Math.random() - 0.5) * 9,
        vy: -4 - Math.random() * 10,
        phase: Math.random() * Math.PI * 2,
      });
    }
  }
  if (!ambientPools.auroraStars.length) {
    for (let i = 0; i < 46; i++) {
      ambientPools.auroraStars.push({
        x: Math.random() * w,
        y: Math.random() * h * 0.78,
        r: 0.7 + Math.random() * 1.5,
        phase: Math.random() * Math.PI * 2,
        spd: 0.8 + Math.random() * 1.6,
      });
    }
  }
}

function shouldRunStageAmbient() {
  const stageEl = document.getElementById("stage-overlay");
  return Boolean(stageEl && !stageEl.classList.contains("hidden") && !document.hidden);
}

function syncStageWaveLoop() {
  if (shouldRunStageAmbient()) {
    if (!waveRafId) {
      ambientLastTs = performance.now();
      waveRafId = requestAnimationFrame(drawStageAmbient);
    }
  } else if (waveRafId) {
    cancelAnimationFrame(waveRafId);
    waveRafId = null;
  }
}

function drawStageAmbient(ts) {
  waveRafId = null;
  if (!shouldRunStageAmbient()) return;

  const canvas = document.getElementById("stage-ambient");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const targetW = Math.max(1, Math.round(rect.width * dpr));
  const targetH = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const w = rect.width;
  const h = rect.height;
  if (Math.abs(w - ambientW) > 60 || Math.abs(h - ambientH) > 60) {
    ambientW = w;
    ambientH = h;
    for (const k of Object.keys(ambientPools)) ambientPools[k].length = 0;
  }
  ensureAmbientPools(w, h);

  const dt = Math.min(0.05, Math.max(0.008, (ts - (ambientLastTs || ts)) / 1000));
  ambientLastTs = ts;
  ambientPhase += dt;

  // 采样音频低频能量（未播放或静音时平缓衰减）
  let rawBass = 0;
  if (analyser && freqData && !audio.paused) {
    analyser.getByteFrequencyData(freqData);
    let sum = 0;
    const bins = Math.min(14, freqData.length);
    for (let i = 0; i < bins; i++) sum += freqData[i];
    rawBass = sum / (bins * 255);
  }
  smoothBass += (rawBass - smoothBass) * Math.min(1, dt * 8);

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const isLight = state.theme === "light";
  const style = state.stageStyle;

  if (style === "fluid") {
    // 随低频呼吸游动的柔光雾团
    const orbs = [
      { cx: w * (0.28 + Math.sin(ambientPhase * 0.25) * 0.08), cy: h * (0.35 + Math.cos(ambientPhase * 0.2) * 0.08), r: Math.min(w, h) * (0.38 + smoothBass * 0.1), c: isLight ? "rgba(124,148,255,0.12)" : "rgba(255,255,255,0.09)" },
      { cx: w * (0.74 + Math.cos(ambientPhase * 0.22) * 0.09), cy: h * (0.64 + Math.sin(ambientPhase * 0.27) * 0.09), r: Math.min(w, h) * (0.34 + smoothBass * 0.12), c: isLight ? "rgba(255,158,196,0.13)" : "rgba(180,210,255,0.08)" },
    ];
    for (const o of orbs) {
      const g = ctx.createRadialGradient(o.cx, o.cy, 0, o.cx, o.cy, o.r);
      g.addColorStop(0, o.c);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(o.cx, o.cy, o.r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (style === "sakura") {
    // 物理飘落樱花花瓣
    const wind = 1 + smoothBass * 0.7;
    for (const p of ambientPools.sakura) {
      p.swayPhase += dt * 1.4;
      p.rot += p.rotSpd * dt;
      p.flip += p.flipSpd * dt;
      p.x += (p.vx * wind + Math.sin(p.swayPhase) * p.swayAmp) * dt;
      p.y += p.vy * (0.9 + smoothBass * 0.25) * dt;
      if (p.y > h + 24 || p.x > w + 32) {
        p.x = Math.random() * (w + 140) - 140;
        p.y = -18 - Math.random() * 40;
      }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      const scaleY = 0.45 + 0.55 * Math.abs(Math.cos(p.flip));
      ctx.scale(1, scaleY);
      const s = p.size;
      const g = ctx.createLinearGradient(-s, -s, s, s);
      if (isLight) {
        g.addColorStop(0, `rgba(244, 152, 184, ${p.alpha})`);
        g.addColorStop(1, `rgba(255, 214, 228, ${p.alpha * 0.85})`);
      } else {
        g.addColorStop(0, `rgba(255, 214, 232, ${p.alpha})`);
        g.addColorStop(1, `rgba(244, 143, 177, ${p.alpha * 0.65})`);
      }
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(0, -s * 0.75);
      ctx.bezierCurveTo(s * 0.85, -s * 0.95, s * 1.05, s * 0.35, 0, s * 0.9);
      ctx.bezierCurveTo(-s * 1.05, s * 0.35, -s * 0.85, -s * 0.95, 0, -s * 0.75);
      ctx.fill();
      ctx.restore();
    }
  } else if (style === "rain") {
    // 远景失焦光斑
    for (const bk of ambientPools.rainBokeh) {
      const pulse = 0.75 + 0.25 * Math.sin(ambientPhase * 0.6 + bk.phase) + smoothBass * 0.22;
      const g = ctx.createRadialGradient(bk.x, bk.y, 0, bk.x, bk.y, bk.r);
      const col = bk.warm
        ? isLight ? `rgba(218, 172, 126, ${0.1 * pulse})` : `rgba(226, 162, 96, ${0.09 * pulse})`
        : isLight ? `rgba(128, 162, 194, ${0.1 * pulse})` : `rgba(88, 152, 206, ${0.1 * pulse})`;
      g.addColorStop(0, col);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(bk.x, bk.y, bk.r, 0, Math.PI * 2);
      ctx.fill();
    }
    // 斜落细雨丝
    ctx.lineCap = "round";
    ctx.lineWidth = 1;
    for (const d of ambientPools.rainDrops) {
      d.x -= d.spd * 0.16 * dt;
      d.y += d.spd * dt;
      if (d.y > h + 40 || d.x < -30) {
        d.x = Math.random() * (w + 160);
        d.y = -30 - Math.random() * 80;
      }
      ctx.strokeStyle = isLight
        ? `rgba(74, 102, 128, ${d.alpha})`
        : `rgba(198, 224, 246, ${d.alpha})`;
      ctx.beginPath();
      ctx.moveTo(d.x, d.y);
      ctx.lineTo(d.x - d.len * 0.16, d.y + d.len);
      ctx.stroke();
    }
    // 玻璃窗面慢滑水珠
    for (const b of ambientPools.rainBeads) {
      b.pauseT -= dt;
      if (b.pauseT <= 0) {
        b.y += b.spd * dt;
        if (Math.random() < 0.015) b.pauseT = 0.6 + Math.random() * 1.4;
      }
      if (b.y > h + 16) {
        b.y = -10;
        b.x = Math.random() * w;
      }
      ctx.fillStyle = isLight
        ? `rgba(96, 124, 150, ${b.alpha * 0.75})`
        : `rgba(218, 236, 250, ${b.alpha})`;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (style === "vinyl") {
    // 暖金暗房聚光束与空气浮尘
    const beam = ctx.createRadialGradient(w * 0.26, 0, 10, w * 0.26, h * 0.45, Math.max(w, h) * 0.55);
    beam.addColorStop(0, isLight ? `rgba(218, 178, 118, ${0.14 + smoothBass * 0.06})` : `rgba(232, 188, 122, ${0.12 + smoothBass * 0.08})`);
    beam.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = beam;
    ctx.fillRect(0, 0, w, h);

    for (const pt of ambientPools.vinylDust) {
      pt.x += (pt.vx + Math.sin(ambientPhase * 0.7 + pt.phase) * 5) * dt;
      pt.y += pt.vy * dt;
      if (pt.y < -10) { pt.y = h + 8; pt.x = Math.random() * w; }
      if (pt.x < -10) pt.x = w + 8;
      if (pt.x > w + 10) pt.x = -8;
      const a = (0.16 + 0.24 * (0.5 + 0.5 * Math.sin(ambientPhase * 1.4 + pt.phase))) * (1 + smoothBass * 0.6);
      ctx.fillStyle = isLight ? `rgba(148, 114, 72, ${a})` : `rgba(246, 224, 182, ${a})`;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (style === "aurora") {
    // 极夜微闪星尘
    for (const st of ambientPools.auroraStars) {
      const tw = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(ambientPhase * st.spd + st.phase));
      ctx.fillStyle = isLight
        ? `rgba(74, 118, 168, ${tw * 0.28})`
        : `rgba(226, 244, 255, ${tw * 0.55})`;
      ctx.beginPath();
      ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
      ctx.fill();
    }
    // 三层音频共振极光丝绸帷幕
    const ribbons = isLight
      ? [
          { yBase: 0.3, amp: 34, freq: 0.0042, spd: 0.45, c1: "rgba(56, 189, 178, 0.22)", c2: "rgba(99, 102, 241, 0.04)" },
          { yBase: 0.46, amp: 42, freq: 0.0033, spd: -0.34, c1: "rgba(129, 140, 248, 0.2)", c2: "rgba(192, 132, 252, 0.03)" },
          { yBase: 0.62, amp: 28, freq: 0.005, spd: 0.55, c1: "rgba(56, 189, 248, 0.16)", c2: "rgba(56, 189, 178, 0.02)" },
        ]
      : [
          { yBase: 0.28, amp: 38, freq: 0.004, spd: 0.45, c1: "rgba(45, 212, 191, 0.26)", c2: "rgba(45, 212, 191, 0)" },
          { yBase: 0.45, amp: 46, freq: 0.0032, spd: -0.36, c1: "rgba(129, 140, 248, 0.24)", c2: "rgba(129, 140, 248, 0)" },
          { yBase: 0.6, amp: 34, freq: 0.0048, spd: 0.52, c1: "rgba(192, 132, 252, 0.2)", c2: "rgba(192, 132, 252, 0)" },
        ];
    const stepX = Math.max(18, Math.floor(w / 44));
    for (let rIdx = 0; rIdx < ribbons.length; rIdx++) {
      const rb = ribbons[rIdx];
      const baseY = h * rb.yBase;
      const bandH = h * (0.28 + smoothBass * 0.14);
      const grad = ctx.createLinearGradient(0, baseY - bandH * 0.5, 0, baseY + bandH);
      grad.addColorStop(0, "rgba(0,0,0,0)");
      grad.addColorStop(0.38, rb.c1);
      grad.addColorStop(1, rb.c2);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x <= w + stepX; x += stepX) {
        const binIdx = freqData ? Math.min(freqData.length - 1, Math.floor((x / Math.max(1, w)) * 28) + rIdx * 4) : 0;
        const spec = freqData && !audio.paused ? freqData[binIdx] / 255 : 0;
        const y =
          baseY +
          Math.sin(x * rb.freq + ambientPhase * rb.spd + rIdx * 1.4) * (rb.amp + smoothBass * 32) +
          Math.cos(x * rb.freq * 1.7 - ambientPhase * rb.spd * 0.8) * 14 -
          spec * 44;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();
    }
  }

  waveRafId = requestAnimationFrame(drawStageAmbient);
}

document.addEventListener("visibilitychange", syncStageWaveLoop);

// 主题 / 舞台风格 / 均衡器
function applyTheme(theme, persist = true) {
  state.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  const isLight = state.theme === "light";
  document.getElementById("icon-moon").classList.toggle("hidden", isLight);
  document.getElementById("icon-sun").classList.toggle("hidden", !isLight);
  document.getElementById("theme-label").textContent = isLight ? "白天" : "黑夜";
  document.querySelectorAll("[data-theme-pick]").forEach((el) => {
    el.classList.toggle("active", el.dataset.themePick === state.theme);
  });
  if (persist) window.api.saveState({ theme: state.theme });
}

function applyStageStyle(style, persist = true) {
  const valid = ["fluid", "sakura", "rain", "vinyl", "aurora"];
  state.stageStyle = valid.includes(style) ? style : "fluid";
  document.documentElement.setAttribute("data-stage-style", state.stageStyle);
  const nameText = STAGE_STYLE_LABELS[state.stageStyle] || "流光流体";
  const lbl = document.getElementById("stage-style-label");
  if (lbl) lbl.textContent = nameText;
  const mbLbl = document.getElementById("mb-stage-style-name");
  if (mbLbl) mbLbl.textContent = nameText;
  document.querySelectorAll("[data-stage-pick]").forEach((el) => {
    el.classList.toggle("active", el.dataset.stagePick === state.stageStyle);
  });
  syncStageWaveLoop();
  if (persist) window.api.saveState({ stageStyle: state.stageStyle });
}

let fadeRafId = 0;
let fadeSessionId = 0;
let isFadingOut = false;

function cancelAudioFade(restoreVolume = false) {
  fadeSessionId += 1;
  isFadingOut = false;
  if (fadeRafId) {
    cancelAnimationFrame(fadeRafId);
    fadeRafId = 0;
  }
  if (restoreVolume && !audio.muted) {
    audio.volume = state.volume;
  }
}
function fadeAudioTo(targetVol, durationMs = 260, onDone = null, fadingOut = false) {
  cancelAudioFade(false);
  const myFade = fadeSessionId;
  isFadingOut = Boolean(fadingOut);
  const clamped = Math.max(0, Math.min(1, Number(targetVol) || 0));
  if (!state.crossfade || audio.muted || durationMs <= 0) {
    isFadingOut = false;
    if (!audio.muted) audio.volume = clamped;
    if (onDone) onDone();
    return;
  }
  const startVol = audio.volume;
  const startTime = performance.now();
  const step = (now) => {
    if (myFade !== fadeSessionId) return;
    const t = Math.min(1, (now - startTime) / durationMs);
    audio.volume = Math.max(0, Math.min(1, startVol + (clamped - startVol) * t));
    if (t < 1) {
      fadeRafId = requestAnimationFrame(step);
    } else {
      fadeRafId = 0;
      isFadingOut = false;
      if (myFade === fadeSessionId && onDone) onDone();
    }
  };
  fadeRafId = requestAnimationFrame(step);
}

function applyPlaybackRate(rate, persist = true) {
  const allowed = [0.75, 1, 1.25, 1.5, 2];
  const r = allowed.includes(Number(rate)) ? Number(rate) : 1;
  state.playbackRate = r;
  audio.playbackRate = r;
  document.querySelectorAll("#set-rate-group [data-rate]").forEach((el) => {
    el.classList.toggle("active", Number(el.dataset.rate) === r);
  });
  if (persist) window.api.saveState({ playbackRate: r });
}

function applyEq(preset, persist = true) {
  state.eqPreset = EQ_GAINS[preset] ? preset : "flat";
  const gains = EQ_GAINS[state.eqPreset];
  eqFilters.forEach((flt, i) => {
    flt.gain.value = gains[i];
  });
  document.querySelectorAll(".eq-band-slider").forEach((inp, i) => {
    inp.value = String(gains[i] || 0);
  });
  document.querySelectorAll(".eq-chip").forEach((el) => {
    el.classList.toggle("active", el.dataset.eq === state.eqPreset);
  });
  if (persist) window.api.saveState({ eqPreset: state.eqPreset });
}

// 导航视图切换（切换页面时若全屏播放页处于展开态则自动收起，避免遮挡目标页面）
function switchView(name) {
  if (typeof window.setStageOverlayOpen === "function") {
    const stEl = document.getElementById("stage-overlay");
    if (stEl && !stEl.classList.contains("hidden")) {
      window.setStageOverlayOpen(false);
    }
  }
  if (name === "search" && state.currentView !== "search") {
    state.prevViewBeforeSearch = state.currentView || "daily";
  }
  state.currentView = name;
  document.querySelectorAll(".nav-item").forEach((n) => {
    const match =
      name === "playlist"
        ? n.dataset.playlistId === state.activePlaylistId
        : name === "search"
        ? false
        : n.dataset.view === name;
    n.classList.toggle("active", match);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${name}`);
  });
  // 切换视图时按需刷新当前页面表格，避免切歌时盲目重绘 8 张隐藏表格
  refreshAllTables(false);
}

function updateBadges() {
  document.getElementById("fav-count").textContent = String(state.favorites.length);
  document.getElementById("recent-count").textContent = String(state.recent.length);
  document.getElementById("download-count").textContent = String(state.downloads.length);
  document.getElementById("local-count").textContent = String(state.localSongs.length);
  document.getElementById("plugin-count").textContent = String(state.plugins.length);
  document.getElementById("fav-desc").textContent = `共 ${state.favorites.length} 首收藏曲目`;
  document.getElementById("download-dir-label").textContent = `保存位置：${state.downloadDir || "默认音乐目录"}`;
  const setDirEl = document.getElementById("set-download-dir-text");
  if (setDirEl) setDirEl.textContent = state.downloadDir || "默认音乐目录";
  const setHistEl = document.getElementById("set-history-stats");
  if (setHistEl) setHistEl.textContent = `搜索历史 ${state.searchHistory.length} 条 · 最近播放 ${state.recent.length} 首`;
}

// 歌词解析：完整支持复用多时间轴（如 [01:12.30][02:45.10]副歌歌词）与排序
function parseLrc(raw) {
  if (!raw) return [];
  const list = [];
  const tagReg = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const row of String(raw).split(/\r?\n/)) {
    const times = [];
    let m;
    tagReg.lastIndex = 0;
    while ((m = tagReg.exec(row)) !== null) {
      const t = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0);
      times.push(t);
    }
    if (!times.length) continue;
    const text = row.replace(tagReg, "").trim();
    if (!text) continue;
    for (const t of times) {
      list.push({ time: t, text });
    }
  }
  return list.sort((a, b) => a.time - b.time);
}

function renderLyrics() {
  const box = document.getElementById("lyric-scroll");
  if (!state.lyrics.length) {
    box.innerHTML = `<div class="lyric-empty">暂无同步歌词</div>`;
    return;
  }
  box.innerHTML = state.lyrics
    .map((l, i) => `<div class="lyric-line" data-idx="${i}" data-time="${l.time}">${escapeHtml(l.text)}</div>`)
    .join("");
  box.querySelectorAll(".lyric-line").forEach((el) => {
    el.addEventListener("click", () => {
      const t = Number(el.dataset.time);
      if (!isNaN(t) && audio.duration) {
        audio.currentTime = Math.min(t, audio.duration);
        if (audio.paused) audio.play().catch(() => {});
      }
    });
  });
}

function pushDesktopLyric(idx = state.activeLyricIdx) {
  const song = state.currentSong;
  const curLine = idx >= 0 && state.lyrics[idx] ? state.lyrics[idx].text : "";
  const nextLine = idx >= 0 && state.lyrics[idx + 1] ? state.lyrics[idx + 1].text : "";
  window.api.updateDesktopLyric({
    current: curLine || (song ? song.title : "Sakura · 桌面歌词"),
    next: nextLine || (song ? song.artist || "" : ""),
    title: song ? song.title : "",
    artist: song ? song.artist || "" : "",
    playing: !audio.paused,
  });
}

function scrollActiveLyricIntoView(smooth = true) {
  const stageEl = document.getElementById("stage-overlay");
  if (!stageEl || stageEl.classList.contains("hidden")) return;
  const box = document.getElementById("lyric-scroll");
  const act = box && box.querySelector(`.lyric-line[data-idx="${state.activeLyricIdx}"]`);
  if (act) act.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" });
}

function syncLyric(curTime) {
  const list = state.lyrics;
  if (!list.length) return;
  // 二分查找当前歌词句，时间复杂度 O(log n)
  let lo = 0;
  let hi = list.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (curTime >= list[mid].time) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx === state.activeLyricIdx) return;
  const prevIdx = state.activeLyricIdx;
  state.activeLyricIdx = idx;
  pushDesktopLyric(idx);
  const box = document.getElementById("lyric-scroll");
  if (box) {
    if (prevIdx >= 0) {
      const prevEl = box.querySelector(`.lyric-line[data-idx="${prevIdx}"]`);
      if (prevEl) prevEl.classList.remove("active");
    }
    if (idx >= 0) {
      const curEl = box.querySelector(`.lyric-line[data-idx="${idx}"]`);
      if (curEl) curEl.classList.add("active");
    }
  }
  // 全屏舞台隐藏时不触发 scrollIntoView，避免无谓布局计算
  scrollActiveLyricIntoView(true);
}

// 切歌时仅局部更新可见列表的播放高亮行（0ms 零 DOM 重建）
function updatePlayingRowHighlight() {
  const curKey = songKey(state.currentSong);
  document.querySelectorAll(".view.active .track-row.playing").forEach((row) => {
    if (row.dataset.key !== curKey) {
      row.classList.remove("playing");
      const idxEl = row.querySelector(".track-idx");
      if (idxEl) idxEl.textContent = String(Number(row.dataset.idx) + 1);
    }
  });
  if (!curKey) return;
  document.querySelectorAll(".view.active .track-row").forEach((row) => {
    if (row.dataset.key === curKey && !row.classList.contains("playing")) {
      row.classList.add("playing");
      const idxEl = row.querySelector(".track-idx");
      if (idxEl) idxEl.textContent = "▶";
    }
  });
}

// 通用表格式歌曲列表渲染（事件委托 + 图片懒加载 + 零冗余闭包）
function renderTrackTable(containerId, songs, opts = {}) {
  const el = document.getElementById(containerId);
  el._tableSongs = songs || [];
  el._tableOpts = opts || {};

  if (!el._delegated) {
    el._delegated = true;
    el.addEventListener("click", (e) => {
      const row = e.target.closest(".track-row");
      if (!row) return;
      const idx = Number(row.dataset.idx);
      const list = el._tableSongs || [];
      const curOpts = el._tableOpts || {};
      const song = list[idx];
      if (!song) return;

      if (e.target.closest(".op-fav")) {
        e.stopPropagation();
        toggleFavorite(song);
        return;
      }
      if (e.target.closest(".op-pl")) {
        e.stopPropagation();
        openPickPlaylistModal(song);
        return;
      }
      if (e.target.closest(".op-dl")) {
        e.stopPropagation();
        triggerDownload(song);
        return;
      }
      if (e.target.closest(".op-folder")) {
        e.stopPropagation();
        window.api.openFolder(song.localPath);
        return;
      }
      if (e.target.closest(".op-rm")) {
        e.stopPropagation();
        if (curOpts.onRemove) curOpts.onRemove(idx, song);
        return;
      }
      playListAt(list, idx);
    });

    el.addEventListener("contextmenu", (e) => {
      const row = e.target.closest(".track-row");
      if (!row) return;
      e.preventDefault();
      const idx = Number(row.dataset.idx);
      const list = el._tableSongs || [];
      const curOpts = el._tableOpts || {};
      const song = list[idx];
      if (song) showTrackContextMenu(e.clientX, e.clientY, song, list, idx, curOpts);
    });
  }

  if (!songs || !songs.length) {
    el.innerHTML = `<div class="empty-box">${escapeHtml(opts.emptyText || "暂无歌曲")}</div>`;
    return;
  }
  const curKey = songKey(state.currentSong);
  const svgHeartOn = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
  const svgHeartOff = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
  const svgPlus = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
  const svgDl = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
  const svgFolder = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  const svgTrash = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

  const rows = songs
    .map((s, i) => {
      const sk = songKey(s);
      const playing = sk === curKey;
      const liked = isFavorite(s);
      const isLocal = Boolean(s.localPath);
      const rawPlat = String(s._platform || "");
      const displaySource = isLocal
        ? rawPlat || "本地"
        : state.adminUnlocked
        ? rawPlat || "Sakura"
        : s._reason || (rawPlat === "已下载" ? "已下载" : "Sakura");
      const thumbHtml = s.artwork
        ? `<img class="track-thumb" loading="lazy" decoding="async" src="${escapeHtml(s.artwork)}" onerror="this.remove()" />`
        : "";
      return `
        <div class="track-row ${playing ? "playing" : ""}" data-idx="${i}" data-key="${escapeHtml(sk)}">
          <div class="track-idx">${playing ? "▶" : i + 1}</div>
          <div class="track-main">
            <div class="track-thumb-wrap">♪${thumbHtml}</div>
            <div class="track-text">
              <div class="track-name">${escapeHtml(s.title)}</div>
              <div class="track-artist">${escapeHtml(s.artist || "未知歌手")}</div>
            </div>
          </div>
          <div class="track-album">${escapeHtml(s.album || "—")}</div>
          <div class="track-source">${escapeHtml(displaySource)}</div>
          <div class="track-dur">${s.size ? formatBytes(s.size) : formatTime(s.duration)}</div>
          <div class="track-ops">
            <button class="glass-btn row-op-btn op-fav ${liked ? "liked" : ""}" title="${liked ? "取消收藏" : "收藏"}">${liked ? svgHeartOn : svgHeartOff}</button>
            <button class="glass-btn row-op-btn op-pl" title="添加到歌单">${svgPlus}</button>
            ${
              isLocal
                ? `<button class="glass-btn row-op-btn op-folder" title="打开文件位置">${svgFolder}</button>`
                : `<button class="glass-btn row-op-btn op-dl" title="下载音频">${svgDl}</button>`
            }
            ${opts.allowRemove ? `<button class="glass-btn row-op-btn op-rm" title="移除">${svgTrash}</button>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  el.innerHTML = `
    <div class="track-table-head">
      <div style="text-align:center">#</div>
      <div>歌曲 / 歌手</div>
      <div>专辑</div>
      <div style="text-align:center">来源</div>
      <div style="text-align:right">${opts.showSize ? "大小" : "时长"}</div>
      <div style="text-align:right">操作</div>
    </div>
    ${rows}
  `;
}

function showTrackContextMenu(x, y, song, songs, idx, opts) {
  const menu = document.getElementById("context-menu");
  const items = [
    { label: "立即播放", fn: () => playListAt(songs, idx) },
    { label: "下一首播放", fn: () => insertNextInQueue(song) },
    { sep: true },
    { label: isFavorite(song) ? "取消收藏" : "添加到我喜欢", fn: () => toggleFavorite(song) },
    { label: "添加到自建歌单...", fn: () => openPickPlaylistModal(song) },
    song.localPath
      ? { label: "在文件夹中显示", fn: () => window.api.openFolder(song.localPath) }
      : { label: "下载此音频", fn: () => triggerDownload(song) },
    !song.localPath ? { label: "切换播放线路", fn: () => window.switchSongNextScript(song) } : null,
    { label: "查看歌曲评论", fn: () => openCommentsForSong(song) },
    { sep: true },
    {
      label: "复制歌名与歌手",
      fn: () => {
        navigator.clipboard?.writeText(`${song.title} - ${song.artist || ""}`).catch(() => {});
        showToast("已复制到剪贴板");
      },
    },
  ].filter(Boolean);
  if (opts.allowRemove && opts.onRemove) {
    items.push({ sep: true });
    items.push({ label: "从此列表移除", fn: () => opts.onRemove(idx, song) });
  }

  menu.innerHTML = items
    .map((it, i) => (it.sep ? `<div class="ctx-sep"></div>` : `<button class="ctx-item" data-i="${i}">${escapeHtml(it.label)}</button>`))
    .join("");
  menu.classList.remove("hidden");

  const mw = menu.offsetWidth || 176;
  const mh = menu.offsetHeight || 220;
  menu.style.left = `${Math.min(x, window.innerWidth - mw - 10)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - mh - 10)}px`;

  menu.querySelectorAll(".ctx-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      menu.classList.add("hidden");
      items[Number(btn.dataset.i)].fn();
    });
  });
}

// 播放引擎（防切歌竞态 playSessionId）
function setPlayButtonState({ playing, loading }) {
  document.getElementById("play-ico").classList.toggle("hidden", playing || loading);
  document.getElementById("pause-ico").classList.toggle("hidden", !playing || loading);
  document.getElementById("loading-spinner").classList.toggle("hidden", !loading);
  document.getElementById("play-btn").classList.toggle("playing", playing && !loading);
  document.getElementById("disc-box").classList.toggle("spinning", playing && !loading);
  const mbPlay = document.getElementById("mb-play-ico");
  const mbPause = document.getElementById("mb-pause-ico");
  if (mbPlay) mbPlay.classList.toggle("hidden", playing);
  if (mbPause) mbPause.classList.toggle("hidden", !playing);
}

function syncStageBackdropArt(url) {
  const bgA = document.getElementById("stage-bg-a");
  const bgB = document.getElementById("stage-bg-b");
  const glow = document.querySelector(".disc-glow");
  if (url) {
    const cssUrl = `url("${String(url).replace(/"/g, '\\"')}")`;
    if (bgA) { bgA.style.backgroundImage = cssUrl; bgA.classList.add("has-art"); }
    if (bgB) { bgB.style.backgroundImage = cssUrl; bgB.classList.add("has-art"); }
    if (glow) { glow.style.backgroundImage = cssUrl; glow.classList.add("has-art"); }
  } else {
    if (bgA) { bgA.style.backgroundImage = ""; bgA.classList.remove("has-art"); }
    if (bgB) { bgB.style.backgroundImage = ""; bgB.classList.remove("has-art"); }
    if (glow) { glow.style.backgroundImage = ""; glow.classList.remove("has-art"); }
  }
}

function setCoverImg(imgEl, url) {
  if (url) {
    imgEl.onload = () => imgEl.classList.add("loaded");
    imgEl.onerror = () => imgEl.classList.remove("loaded");
    imgEl.src = url;
  } else {
    imgEl.removeAttribute("src");
    imgEl.classList.remove("loaded");
  }
  if (imgEl && imgEl.id === "stage-cover") {
    syncStageBackdropArt(url);
  }
}

function recordRecent(song) {
  const k = songKey(song);
  state.recent = [song, ...state.recent.filter((s) => songKey(s) !== k)].slice(0, 100);
  window.api.saveState({ recent: state.recent });
  updateBadges();
  renderRecent();
}

async function playListAt(list, idx) {
  if (!list || !list.length) {
    showToast("当前列表暂无可播放歌曲");
    return;
  }
  const safeIdx = list[idx] ? idx : 0;
  state.queue = list.slice();
  state.currentIndex = safeIdx;
  renderQueueDrawer();
  await playQueueIndex(safeIdx);
}

function insertNextInQueue(song) {
  if (!song) return;
  const pos = state.currentIndex >= 0 ? state.currentIndex + 1 : 0;
  state.queue.splice(pos, 0, song);
  renderQueueDrawer();
  showToast(`已设为下一首播放：《${song.title}》`);
}

function getNextQueueIndex() {
  if (!state.queue.length) return -1;
  if (state.currentIndex < 0) return 0;
  if (state.playMode === "random" && state.queue.length > 1) {
    let n;
    do {
      n = Math.floor(Math.random() * state.queue.length);
    } while (n === state.currentIndex);
    return n;
  }
  return (state.currentIndex + 1) % state.queue.length;
}

async function playQueueIndex(index, resumeTime = 0, isAutoRetry = false, fromAutoNext = false) {
  const song = state.queue[index];
  if (!song) return;
  const session = ++playSessionId;
  cancelAudioFade(true); // 切歌立即取消任何进行中的暂停淡出，防止误停新歌或拉低音量
  isSeeking = false; // 切歌立刻复位拖动锁，防止拖动中途切歌导致进度条永久卡死
  if (!isAutoRetry) state.streamRetryCount = 0;
  if (!fromAutoNext && !isAutoRetry) state.consecutiveFailSkips = 0;
  state.currentIndex = index;
  state.currentSong = song;
  state.prefetchedNextKey = "";
  state.pendingResumeTime = 0;

  document.getElementById("bar-title").textContent = song.title || "未知歌曲";
  document.getElementById("bar-artist").textContent = `${song.artist || "未知歌手"} · 正在加载音频...`;
  document.getElementById("stage-title").textContent = song.title || "未知歌曲";
  document.getElementById("stage-sub").textContent = song.artist || "未知歌手";
  document.getElementById("progress-slider").value = "0";
  document.getElementById("bar-progress-fill").style.width = "0%";
  document.getElementById("bar-progress-thumb").style.left = "0%";
  document.getElementById("time-cur").textContent = "00:00";
  document.getElementById("time-tot").textContent = formatTime(song.duration);
  setCoverImg(document.getElementById("bar-cover"), song.artwork);
  setCoverImg(document.getElementById("stage-cover"), song.artwork);
  document.getElementById("bar-fav-btn").classList.toggle("liked", isFavorite(song));
  const mbFavInit = document.getElementById("mb-fav-btn");
  if (mbFavInit) mbFavInit.classList.toggle("liked", isFavorite(song));
  const mbCur0 = document.getElementById("mb-time-cur");
  const mbTot0 = document.getElementById("mb-time-tot");
  const mbFill0 = document.getElementById("mb-prog-fill");
  const mbSld0 = document.getElementById("mb-prog-slider");
  if (mbCur0) mbCur0.textContent = "00:00";
  if (mbTot0) mbTot0.textContent = formatTime(song.duration);
  if (mbFill0) mbFill0.style.width = "0%";
  if (mbSld0) mbSld0.value = "0";
  setPlayButtonState({ playing: false, loading: true });
  updateMediaSessionMeta(song);
  updatePlayingRowHighlight();
  renderQueueDrawer();

  // 记忆当前播放队列与曲目，重启软件可一键续听
  saveStateDebounced({
    lastQueue: state.queue.slice(0, 120),
    lastIndex: Math.min(index, 119),
    lastTime: Math.floor(resumeTime || 0),
  });

  // 仅当评论抽屉处于展开状态时才立刻拉取新歌评论，避免后台切歌频繁请求触发接口限流
  state.commentSongKey = "";
  state.commentHotPage = 1;
  state.commentNewPage = 1;
  state.commentData = { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] };
  const cmtDrawerEl = document.getElementById("comments-drawer");
  if (cmtDrawerEl && !cmtDrawerEl.classList.contains("hidden") && typeof window.loadCommentsForSong === "function") {
    window.loadCommentsForSong(song, 1, false, "all");
  }

  // 异步拉取精准歌词并自动补全缺失的高清封面（同时回写到歌单与收藏）
  state.lyrics = [];
  state.activeLyricIdx = -1;
  renderLyrics();
  pushDesktopLyric(-1);
  window.api
    .getLyric(song)
    .then((res) => {
      if (session !== playSessionId) return;
      const raw = typeof res === "string" ? res : res?.rawLrc || "";
      const foundArtwork = typeof res === "object" && res?.artwork ? res.artwork : "";
      if (foundArtwork && !song.artwork) {
        song.artwork = foundArtwork;
        setCoverImg(document.getElementById("bar-cover"), foundArtwork);
        setCoverImg(document.getElementById("stage-cover"), foundArtwork);
        updateMediaSessionMeta(song);
        // 回写补齐歌单/收藏里同首歌的缺失封面
        const k = songKey(song);
        let plDirty = false;
        state.playlists.forEach((pl) => {
          pl.songs.forEach((it) => {
            if (songKey(it) === k && !it.artwork) {
              it.artwork = foundArtwork;
              plDirty = true;
            }
          });
        });
        if (plDirty) saveStateDebounced({ playlists: state.playlists });
        refreshAllTables();
      }
      state.lyrics = parseLrc(raw);
      renderLyrics();
      pushDesktopLyric(-1);
    })
    .catch(() => {});

  try {
    ensureAudioGraph();
    const res = await window.api.getPlayUrl(song, state.quality, { skipCache: isAutoRetry });
    if (session !== playSessionId) return; // 已被更新的切歌取代
    audio.src = res.url;
    audio.playbackRate = state.playbackRate || 1;
    audio.addEventListener(
      "loadedmetadata",
      () => {
        if (session !== playSessionId) return;
        audio.playbackRate = state.playbackRate || 1;
        if (resumeTime > 0 && resumeTime < audio.duration) {
          audio.currentTime = resumeTime;
        }
      },
      { once: true }
    );
    if (state.crossfade && !audio.muted) {
      cancelAudioFade();
      audio.volume = 0.05;
    }
    await audio.play();
    if (session !== playSessionId) return;
    if (state.crossfade && !audio.muted) {
      fadeAudioTo(state.volume, 320);
    }
    state.consecutiveFailSkips = 0;
    // 若成功解析的脚本源与原绑定不同，自动更新曲目归属为实际可用的脚本源
    if (res.usedPluginId && res.usedSource && song._pluginId !== res.usedPluginId) {
      song._pluginId = res.usedPluginId;
      song._sourceId = res.usedPluginId;
      song._platform = res.usedSource;
      refreshAllTables();
    }
    const tag = res.usedSource === "本地文件"
      ? " · 本地文件"
      : state.adminUnlocked && res.usedSource
      ? ` · ${res.usedSource}`
      : ` · ${QUALITY_LABELS[state.quality] || "高解析"}`;
    document.getElementById("bar-artist").textContent = `${song.artist || "未知歌手"}${tag}`;
    if (res.switchedTo && state.adminUnlocked) {
      showToast(`已自动切换至「${res.switchedTo}」播放`);
    }
    setPlayButtonState({ playing: true, loading: false });
    recordRecent(song);
  } catch (err) {
    if (session !== playSessionId) return;
    setPlayButtonState({ playing: false, loading: false });
    const msg = cleanError(err);
    document.getElementById("bar-artist").textContent = `播放失败：${msg}`;
    showToast(msg);
    // 队列连播遇全网失效曲目时，自动延迟跳过并播放下一首（最多连续跳过 3 首防死循环）
    if (state.queue.length > 1 && state.consecutiveFailSkips < 3) {
      state.consecutiveFailSkips += 1;
      const skipCount = state.consecutiveFailSkips;
      setTimeout(() => {
        if (session !== playSessionId) return;
        showToast(`当前曲目暂不可播，自动跳过下一首 (${skipCount}/3)`);
        playNext(true);
      }, 1200);
    }
  }
}

function playNext(auto = false) {
  if (!state.queue.length) {
    if (!auto) showToast("当前播放队列为空");
    return;
  }
  if (auto && state.playMode === "single") {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  const nextIdx = getNextQueueIndex();
  if (nextIdx >= 0) playQueueIndex(nextIdx, 0, false, auto);
}

function playPrev() {
  if (!state.queue.length) {
    showToast("当前播放队列为空");
    return;
  }
  const idx = state.currentIndex < 0 ? 0 : (state.currentIndex - 1 + state.queue.length) % state.queue.length;
  playQueueIndex(idx);
}

// 收藏、歌单、下载管理
function toggleFavorite(song) {
  if (!song) {
    showToast("请先播放一首歌曲");
    return;
  }
  const k = songKey(song);
  const idx = state.favorites.findIndex((f) => songKey(f) === k);
  if (idx >= 0) {
    state.favorites.splice(idx, 1);
    showToast("已取消收藏");
  } else {
    state.favorites.unshift(song);
    showToast(`已喜欢《${song.title}》`);
  }
  window.api.saveState({ favorites: state.favorites });
  const likedNow = isFavorite(state.currentSong);
  document.getElementById("bar-fav-btn").classList.toggle("liked", likedNow);
  document.getElementById("mb-fav-btn")?.classList.toggle("liked", likedNow);
  updateBadges();
  refreshAllTables();
}

function renderPlaylistNav() {
  const wrap = document.getElementById("playlist-nav-list");
  if (!state.playlists.length) {
    wrap.innerHTML = `<div class="playlist-nav-empty">点击右上角 ＋ 创建歌单</div>`;
    return;
  }
  wrap.innerHTML = state.playlists
    .map(
      (pl) => `
      <button class="nav-item glass-btn ${state.activePlaylistId === pl.id ? "active" : ""}" data-playlist-id="${escapeHtml(pl.id)}">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
        <span style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(pl.name)}</span>
        <span class="nav-badge">${pl.songs.length}</span>
      </button>
    `
    )
    .join("");
  wrap.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activePlaylistId = btn.dataset.playlistId;
      state.filterPl = "";
      const plFilter = document.getElementById("filter-pl-input");
      if (plFilter) plFilter.value = "";
      renderPlaylistDetail();
      switchView("playlist");
    });
  });
}

const coverHydratingKeys = new Set();
let coverHydratingPlId = null;
async function hydratePlaylistCovers(pl) {
  if (!pl || !Array.isArray(pl.songs)) return;
  if (coverHydratingPlId === pl.id) return;
  const targets = pl.songs.filter((s) => !s.artwork && !s.localPath && !coverHydratingKeys.has(songKey(s)));
  if (!targets.length) return;
  coverHydratingPlId = pl.id;
  let dirtyCount = 0;
  try {
    for (const s of targets) {
      if (state.activePlaylistId !== pl.id) break; // 切走歌单后暂停，再回来继续补齐
      const k = songKey(s);
      if (coverHydratingKeys.has(k)) continue;
      coverHydratingKeys.add(k);
      try {
        const meta = await window.api.getLyric(s);
        if (meta && meta.artwork) {
          s.artwork = meta.artwork;
          dirtyCount += 1;
          if (state.activePlaylistId === pl.id && !state.filterPl) {
            const idx = pl.songs.indexOf(s);
            const row = document.querySelector(`#playlist-table .track-row[data-idx="${idx}"] .track-thumb-wrap`);
            if (row && !row.querySelector("img")) {
              const img = document.createElement("img");
              img.className = "track-thumb";
              img.src = meta.artwork;
              img.onerror = () => img.remove();
              row.appendChild(img);
            }
          }
          if (dirtyCount % 10 === 0) saveStateDebounced({ playlists: state.playlists });
        }
      } catch (_) {}
    }
  } finally {
    if (dirtyCount > 0) saveStateDebounced({ playlists: state.playlists });
    coverHydratingPlId = null;
  }
}

function renderPlaylistDetail() {
  const pl = state.playlists.find((p) => p.id === state.activePlaylistId);
  if (!pl) return;
  document.getElementById("pl-detail-title").textContent = pl.name;
  const filtered = filterSongs(pl.songs, state.filterPl);
  document.getElementById("pl-detail-desc").textContent = state.filterPl
    ? `筛选结果 ${filtered.length} / 共 ${pl.songs.length} 首歌曲`
    : `共 ${pl.songs.length} 首歌曲`;
  renderTrackTable("playlist-table", filtered, {
    emptyText: pl.songs.length
      ? "没有匹配的歌单曲目"
      : "歌单里还没有歌曲，在任意列表点击 ＋ 或右键添加到此歌单",
    allowRemove: true,
    onRemove: (_, song) => {
      const k = songKey(song);
      const realIdx = pl.songs.findIndex((it) => songKey(it) === k);
      if (realIdx >= 0) {
        pl.songs.splice(realIdx, 1);
        window.api.saveState({ playlists: state.playlists });
        renderPlaylistNav();
        renderPlaylistDetail();
      }
    },
  });
  hydratePlaylistCovers(pl);
}

function openPrompt(title, defaultVal, cb) {
  state.promptCallback = cb;
  document.getElementById("prompt-title").textContent = title;
  const inp = document.getElementById("prompt-input");
  inp.value = defaultVal || "";
  document.getElementById("prompt-modal").classList.remove("hidden");
  setTimeout(() => inp.focus(), 30);
}

function closePrompt() {
  state.promptCallback = null;
  document.getElementById("prompt-modal").classList.add("hidden");
}

function openPickPlaylistModal(song) {
  state.pendingSongForPlaylist = song;
  const listEl = document.getElementById("pick-pl-list");
  if (!state.playlists.length) {
    listEl.innerHTML = `<div class="empty-box" style="padding:24px 0">还没有自建歌单，请先新建一个</div>`;
  } else {
    listEl.innerHTML = state.playlists
      .map(
        (pl) =>
          `<button class="glass-btn pick-pl-btn" data-id="${escapeHtml(pl.id)}"><span>${escapeHtml(pl.name)}</span><span class="sub-muted">${pl.songs.length} 首</span></button>`
      )
      .join("");
    listEl.querySelectorAll(".pick-pl-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = state.playlists.find((p) => p.id === btn.dataset.id);
        if (pl && state.pendingSongForPlaylist) {
          const k = songKey(state.pendingSongForPlaylist);
          if (!pl.songs.some((s) => songKey(s) === k)) {
            pl.songs.unshift(state.pendingSongForPlaylist);
            window.api.saveState({ playlists: state.playlists });
            renderPlaylistNav();
            if (state.activePlaylistId === pl.id) renderPlaylistDetail();
            showToast(`已添加到歌单「${pl.name}」`);
          } else {
            showToast(`歌单「${pl.name}」中已有此曲`);
          }
        }
        document.getElementById("pick-pl-modal").classList.add("hidden");
      });
    });
  }
  document.getElementById("pick-pl-modal").classList.remove("hidden");
}

// 音频下载（支持防重复连点）
async function triggerDownload(song) {
  if (!song) return showToast("当前没有可下载的歌曲");
  if (song.localPath) return showToast("该歌曲已是本地文件");
  const dk = songKey(song);
  if (downloadingSongKeys.has(dk)) {
    return showToast(`《${song.title}》正在下载中，请勿重复点击`);
  }
  downloadingSongKeys.add(dk);
  showToast(`开始下载：《${song.title}》`);
  try {
    const res = await window.api.startDownload(song, state.quality);
    if (res && res.record) {
      state.downloads = [res.record, ...state.downloads.filter((d) => d.localPath !== res.record.localPath)];
      updateBadges();
      renderDownloads();
      showToast(`下载完成：《${song.title}》`);
    }
  } catch (err) {
    showToast(`下载失败：${cleanError(err)}`);
  } finally {
    downloadingSongKeys.delete(dk);
  }
}

function renderActiveDownloads() {
  const wrap = document.getElementById("active-downloads-wrap");
  const tasks = [...state.activeDownloads.values()].filter((t) => t.status !== "done");
  if (!tasks.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = tasks
    .map((t) => {
      const isErr = t.status === "error";
      const statusText =
        t.status === "resolving"
          ? "正在解析音频地址..."
          : isErr
          ? `失败：${t.error}`
          : `${t.percent || 0}% ${t.total ? `(${formatBytes(t.received)} / ${formatBytes(t.total)})` : ""}`;
      return `
        <div class="dl-task-card">
          <div class="dl-task-top">
            <span>${escapeHtml(t.title || "音频下载")} · ${escapeHtml(t.artist || "")}</span>
            <span style="display:flex;align-items:center;gap:8px;">
              <span class="sub-muted">${escapeHtml(statusText)}</span>
              ${isErr ? `<button class="win-btn dl-dismiss" data-id="${escapeHtml(t.id)}" title="关闭提示" style="width:20px;height:20px;font-size:11px;">✕</button>` : ""}
            </span>
          </div>
          <div class="dl-progress-bg"><div class="dl-progress-bar" style="width:${t.percent || 0}%"></div></div>
        </div>
      `;
    })
    .join("");
  wrap.querySelectorAll(".dl-dismiss").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeDownloads.delete(btn.dataset.id);
      renderActiveDownloads();
    });
  });
}

function filterSongs(list, kw) {
  const q = String(kw || "").trim().toLowerCase();
  if (!q) return list;
  return list.filter(
    (s) =>
      String(s.title || "").toLowerCase().includes(q) ||
      String(s.artist || "").toLowerCase().includes(q) ||
      String(s.album || "").toLowerCase().includes(q)
  );
}

function renderDownloads() {
  renderActiveDownloads();
  const filtered = filterSongs(state.downloads, state.filterDl);
  renderTrackTable("downloads-table", filtered, {
    emptyText: state.downloads.length ? "没有匹配的已下载歌曲" : "暂无已下载音频，在歌曲列表点击下载按钮即可保存到本地",
    showSize: true,
    allowRemove: true,
    onRemove: async (_, song) => {
      await window.api.deleteDownloadedFile(song.localPath);
      state.downloads = state.downloads.filter((d) => d.localPath !== song.localPath);
      window.api.saveState({ downloads: state.downloads });
      updateBadges();
      renderDownloads();
      showToast("已删除下载记录与本地文件");
    },
  });
}

function renderLocalSongs() {
  const filtered = filterSongs(state.localSongs, state.filterLocal);
  renderTrackTable("local-table", filtered, {
    emptyText: state.localSongs.length ? "没有匹配的本地歌曲" : "暂无本地音乐，点击右上角添加电脑中的音频文件或扫描文件夹",
    allowRemove: true,
    onRemove: (_, song) => {
      state.localSongs = state.localSongs.filter((s) => s.localPath !== song.localPath);
      window.api.saveState({ localSongs: state.localSongs });
      updateBadges();
      renderLocalSongs();
    },
  });
}

function renderRecent() {
  renderTrackTable("recent-table", state.recent, {
    emptyText: "暂无最近播放记录",
  });
}

function renderQueueDrawer() {
  document.getElementById("drawer-queue-sub").textContent = `共 ${state.queue.length} 首`;
  const el = document.getElementById("drawer-queue-list");
  if (!state.queue.length) {
    el.innerHTML = `<div class="empty-box" style="padding:40px 10px">播放队列为空</div>`;
    return;
  }
  el.innerHTML = state.queue
    .map(
      (s, i) => `
      <div class="drawer-row ${i === state.currentIndex ? "playing" : ""}" data-idx="${i}">
        <div class="drawer-row-info">
          <div class="drawer-row-title">${i === state.currentIndex ? "▶ " : ""}${escapeHtml(s.title)}</div>
          <div class="drawer-row-artist">${escapeHtml(s.artist || "未知歌手")}</div>
        </div>
        <button class="win-btn drawer-rm" data-idx="${i}" title="移出队列">✕</button>
      </div>
    `
    )
    .join("");
  el.querySelectorAll(".drawer-row").forEach((row) => {
    const idx = Number(row.dataset.idx);
    row.addEventListener("click", (e) => {
      if (e.target.closest(".drawer-rm")) {
        e.stopPropagation();
        state.queue.splice(idx, 1);
        if (idx < state.currentIndex) state.currentIndex -= 1;
        else if (idx === state.currentIndex) state.currentIndex = -1;
        renderQueueDrawer();
        return;
      }
      playQueueIndex(idx);
    });
  });
}

// 按需渲染：默认只刷新当前可见页面表格，切歌/收藏不再重绘 8 张隐藏大表
function refreshAllTables(forceAll = false) {
  const contentEl = document.querySelector(".content");
  const prevScroll = contentEl ? contentEl.scrollTop : 0;
  const v = state.currentView;

  if (forceAll || v === "daily") {
    renderTrackTable("daily-table", state.dailySongs, {
      emptyText: "正在生成今日专属推荐...",
    });
  }
  if (forceAll || v === "discover") {
    renderTrackTable("discover-table", state.discoverSongs, {
      emptyText: state.plugins.length
        ? "暂无榜单数据，可直接在顶部搜索框搜歌"
        : "你尚未导入音乐源脚本，请前往左侧「音乐源管理」添加你的 .js 脚本",
    });
  }
  if (forceAll || v === "search") {
    renderTrackTable("search-table", state.searchResults, {
      emptyText: "输入关键词回车搜索歌曲",
    });
  }
  if ((forceAll || v === "recognize") && state.recognizeSongs.length) {
    renderTrackTable("recognize-table", state.recognizeSongs, { emptyText: "未识别到匹配歌曲" });
  }
  if (forceAll || v === "favorites") {
    const filteredFav = filterSongs(state.favorites, state.filterFav);
    renderTrackTable("favorites-table", filteredFav, {
      emptyText: state.favorites.length ? "没有匹配的收藏歌曲" : "暂无喜欢的歌曲，点击心形按钮收藏",
    });
  }
  if (forceAll || v === "recent") renderRecent();
  if (forceAll || v === "downloads") renderDownloads();
  if (forceAll || v === "local") renderLocalSongs();
  if ((forceAll || v === "playlist") && state.activePlaylistId) renderPlaylistDetail();
  if (contentEl) contentEl.scrollTop = prevScroll;
}

// 每日推荐加载
function updateDailyCalendarHeader() {
  const now = new Date();
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  document.getElementById("daily-weekday").textContent = weekdays[now.getDay()];
  document.getElementById("daily-day").textContent = String(now.getDate());
}

async function loadDailyRecommend(salt = 0) {
  updateDailyCalendarHeader();
  state.dailySalt = salt;
  document.getElementById("daily-table").innerHTML = `<div class="empty-box">正在为你挑选今日专属曲目...</div>`;
  try {
    const seedArtists = [...state.favorites, ...state.recent].map((s) => s.artist).filter(Boolean);
    const list = await window.api.getDailyRecommend(seedArtists, salt);
    state.dailySongs = (list || []).map((s) =>
      Object.assign({}, s, { _platform: s._reason || s._platform || "每日推荐" })
    );
    renderTrackTable("daily-table", state.dailySongs, {
      emptyText: "暂无推荐内容，请检查网络或点击「换一批」重试",
    });
  } catch (err) {
    document.getElementById("daily-table").innerHTML = `<div class="empty-box">每日推荐加载失败：${escapeHtml(cleanError(err))}</div>`;
  }
}

// 音乐识别：歌词片段识曲 & 麦克风 6 秒听歌识曲
async function runLyricRecognize() {
  const inp = document.getElementById("rec-lyric-input");
  const q = inp.value.trim();
  if (!q) return showToast("请输入记得的一句歌词");
  document.getElementById("rec-result-head").classList.remove("hidden");
  document.getElementById("rec-result-title").textContent = `歌词识别：「${q}」`;
  document.getElementById("recognize-table").innerHTML = `<div class="empty-box">正在全文检索匹配歌词...</div>`;
  try {
    const list = await window.api.recognizeByLyric(q);
    state.recognizeSongs = list || [];
    renderTrackTable("recognize-table", state.recognizeSongs, { emptyText: "未找到包含该歌词的歌曲，建议换几个关键字" });
    if (state.recognizeSongs.length) showToast(`已匹配 ${state.recognizeSongs.length} 首候选原曲`);
  } catch (err) {
    document.getElementById("recognize-table").innerHTML = `<div class="empty-box">识别失败：${escapeHtml(cleanError(err))}</div>`;
  }
}

async function runMicRecognize() {
  if (state.isRecording) return;
  const micBtn = document.getElementById("rec-mic-btn");
  const statusEl = document.getElementById("rec-mic-status");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast("当前环境不支持麦克风录音，请使用右侧歌词识曲");
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    statusEl.textContent = "无法访问麦克风，请检查系统麦克风权限或改用右侧歌词识曲";
    return showToast("无法打开麦克风");
  }

  state.isRecording = true;
  micBtn.classList.add("listening");
  document.getElementById("rec-radar-wrap").classList.add("listening");
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  let secLeft = 6;
  statusEl.textContent = `正在聆听周围音乐... (${secLeft}s)`;
  const tick = setInterval(() => {
    secLeft -= 1;
    if (secLeft > 0) statusEl.textContent = `正在聆听周围音乐... (${secLeft}s)`;
  }, 1000);

  recorder.onstop = async () => {
    clearInterval(tick);
    stream.getTracks().forEach((t) => t.stop());
    micBtn.classList.remove("listening");
    document.getElementById("rec-radar-wrap").classList.remove("listening");
    state.isRecording = false;
    statusEl.textContent = "正在云端匹配音频指纹...";

    try {
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || "").split(",")[1] || "");
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      const res = await window.api.recognizeByAudio(base64, state.auddToken);
      if (res && res.matched) {
        statusEl.textContent = `识别成功：${res.matched.title} - ${res.matched.artist}`;
        document.getElementById("rec-result-head").classList.remove("hidden");
        document.getElementById("rec-result-title").textContent = `听歌识曲结果：${res.matched.title} - ${res.matched.artist}`;
        state.recognizeSongs = res.songs || [];
        renderTrackTable("recognize-table", state.recognizeSongs, { emptyText: "已识别曲名，但暂未搜到对应播放项" });
        showToast(`识别成功：《${res.matched.title}》`);
      } else {
        statusEl.textContent = "未识别出清晰歌曲，可贴近音源重试或使用右侧「歌词片段识曲」";
        showToast("未识别出匹配歌曲");
      }
    } catch (err) {
      statusEl.textContent = `音频识别失败：${cleanError(err)}（可直接用右侧免费歌词识曲）`;
      showToast(`识别失败：${cleanError(err)}`);
    }
  };

  recorder.start();
  setTimeout(() => {
    if (recorder.state === "recording") recorder.stop();
  }, 6000);
}

// 音乐源管理（只显示用户自己导入并启用的脚本源）
function getPrimarySearchSources() {
  return state.sources.slice();
}

function renderSearchSourceTabs() {
  const wrap = document.getElementById("search-source-tabs");
  const primary = getPrimarySearchSources();
  // 普通用户模式下不暴露底层音源选项卡，仅管理员模式或多自定义源时显示
  if (!state.adminUnlocked || primary.length <= 1) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = primary
    .map(
      (s) =>
        `<button class="glass-btn seg-tab ${s.sourceId === state.searchSourceId ? "active" : ""}" data-sid="${escapeHtml(s.sourceId)}">${escapeHtml(s.label)}</button>`
    )
    .join("");
  wrap.querySelectorAll(".seg-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.searchSourceId = btn.dataset.sid;
      renderSearchSourceTabs();
      if (state.searchQuery) runSearch(true);
    });
  });
}

async function refreshPluginsAndSources() {
  state.plugins = await window.api.listPlugins();
  state.sources = await window.api.getSources();
  updateBadges();

  const primary = getPrimarySearchSources();
  if (!primary.length) {
    state.searchSourceId = state.sources[0]?.sourceId || "";
  } else if (!primary.some((s) => s.sourceId === state.searchSourceId)) {
    state.searchSourceId = primary[0].sourceId;
  }
  renderSearchSourceTabs();
  renderPluginGrid();
  await loadDiscover();
}

function renderPluginGrid() {
  const grid = document.getElementById("plugin-grid");
  if (!state.plugins.length) {
    grid.innerHTML = `<div class="empty-box" style="grid-column:1/-1">暂无音乐源脚本。点击右上角「本地导入脚本」或上方输入链接添加你自己的音乐源。</div>`;
    return;
  }
  grid.innerHTML = state.plugins
    .map((p) => {
      const tag = p.type === "lx" ? "LX 洛雪源" : "MusicFree";
      const platText = p.lxSources && p.lxSources.length ? `支持平台：${p.lxSources.join(" / ")}` : "";
      const hasVars = Array.isArray(p.userVariables) && p.userVariables.length > 0;
      const testText = state.pluginTestStatus[p.id] || "";
      return `
        <div class="plugin-card" data-id="${escapeHtml(p.id)}">
          <div class="plugin-head">
            <div>
              <div class="plugin-name">${escapeHtml(p.name)}</div>
              <div class="plugin-ver">v${escapeHtml(p.version)} · ${escapeHtml(p.author || "作者未知")}</div>
            </div>
            <span class="plugin-tag">${tag}</span>
          </div>
          <div class="plugin-desc">${escapeHtml(p.error ? `异常：${p.error}` : platText || p.description || "已就绪")}</div>
          ${testText ? `<div class="plugin-test-msg">${escapeHtml(testText)}</div>` : ""}
          <div class="plugin-foot">
            <label class="switch-label">
              <input type="checkbox" class="plg-toggle" ${p.enabled ? "checked" : ""} />
              <span>${p.enabled ? "已启用" : "已停用"}</span>
            </label>
            <div class="plugin-btns">
              <button class="glass-btn plg-test" style="height:28px;padding:0 10px;font-size:12px;">测速</button>
              ${hasVars ? `<button class="glass-btn plg-vars" style="height:28px;padding:0 10px;font-size:12px;">变量</button>` : ""}
              <button class="glass-btn danger-btn plg-del" style="height:28px;padding:0 10px;font-size:12px;">删除</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  grid.querySelectorAll(".plugin-card").forEach((card) => {
    const id = card.dataset.id;
    card.querySelector(".plg-toggle").addEventListener("change", async (e) => {
      await window.api.togglePlugin(id, e.target.checked);
      await refreshPluginsAndSources();
      showToast(e.target.checked ? "已启用该音乐源" : "已停用该音乐源");
    });
    card.querySelector(".plg-test").addEventListener("click", async () => {
      state.pluginTestStatus[id] = "正在测试连通性与出流...";
      renderPluginGrid();
      try {
        const r = await window.api.testPlugin(id);
        state.pluginTestStatus[id] = `可用 · 响应 ${r.ms}ms`;
        showToast(`测试通过（${r.ms}ms）`);
      } catch (err) {
        state.pluginTestStatus[id] = `异常：${cleanError(err)}`;
        showToast(`测速失败：${cleanError(err)}`);
      }
      renderPluginGrid();
    });
    card.querySelector(".plg-del").addEventListener("click", async () => {
      await window.api.removePlugin(id);
      await refreshPluginsAndSources();
      showToast("已删除该音乐源");
    });
    const varsBtn = card.querySelector(".plg-vars");
    if (varsBtn) varsBtn.addEventListener("click", () => openVarsModal(id));
  });
}

function openVarsModal(pluginId) {
  const p = state.plugins.find((x) => x.id === pluginId);
  if (!p) return;
  state.editingPluginId = pluginId;
  document.getElementById("vars-title").textContent = `变量配置 · ${p.name}`;
  document.getElementById("vars-body").innerHTML = p.userVariables
    .map(
      (v) => `
      <div class="field-group">
        <label>${escapeHtml(v.name || v.key)}</label>
        <input class="mono-input" data-key="${escapeHtml(v.key)}" value="${escapeHtml((p.vars && p.vars[v.key]) || "")}" placeholder="${escapeHtml(v.hint || "")}" />
      </div>
    `
    )
    .join("");
  document.getElementById("vars-modal").classList.remove("hidden");
}

// 发现榜单
async function loadDiscover() {
  const tabs = document.getElementById("chart-tabs");
  const res = await window.api.getDiscoverCharts();
  state.discoverMode = res.mode;
  state.discoverPluginId = res.pluginId || "";
  state.discoverCharts = res.charts || [];

  if (!state.discoverCharts.length) {
    tabs.innerHTML = "";
    state.discoverSongs = [];
    refreshAllTables();
    return;
  }

  if (!state.activeChartId || !state.discoverCharts.some((c) => c.id === state.activeChartId)) {
    state.activeChartId = state.discoverCharts[0].id;
  }
  tabs.innerHTML = state.discoverCharts
    .map(
      (c) =>
        `<button class="glass-btn seg-tab ${c.id === state.activeChartId ? "active" : ""}" data-id="${escapeHtml(c.id)}">${escapeHtml(c.title)}</button>`
    )
    .join("");
  tabs.querySelectorAll(".seg-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeChartId = btn.dataset.id;
      tabs.querySelectorAll(".seg-tab").forEach((b) => b.classList.toggle("active", b === btn));
      loadChartSongs(state.discoverCharts.find((c) => c.id === state.activeChartId));
    });
  });
  await loadChartSongs(state.discoverCharts.find((c) => c.id === state.activeChartId));
}

async function loadChartSongs(chart) {
  if (!chart) return;
  const reqId = ++chartSessionId;
  document.getElementById("discover-table").innerHTML = `<div class="empty-box">正在加载「${escapeHtml(chart.title)}」...</div>`;
  try {
    const songs = await window.api.getDiscoverChartSongs(state.discoverMode, state.discoverPluginId, chart);
    if (reqId !== chartSessionId) return;
    state.discoverSongs = songs;
    renderTrackTable("discover-table", state.discoverSongs, { emptyText: "榜单暂无歌曲" });
  } catch (err) {
    if (reqId !== chartSessionId) return;
    document.getElementById("discover-table").innerHTML = `<div class="empty-box">加载失败：${escapeHtml(cleanError(err))}</div>`;
  }
}

// 搜索 & 历史记录
function renderSearchHistory() {
  const wrap = document.getElementById("search-history-chips");
  if (!state.searchHistory.length) {
    wrap.innerHTML = `<span class="sub-muted">暂无搜索记录</span>`;
    return;
  }
  wrap.innerHTML = state.searchHistory
    .map((kw) => `<button class="glass-btn history-chip" data-kw="${escapeHtml(kw)}">${escapeHtml(kw)}</button>`)
    .join("");
  wrap.querySelectorAll(".history-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("search-input").value = btn.dataset.kw;
      document.getElementById("search-clear-btn").classList.remove("hidden");
      document.getElementById("search-history-pop").classList.add("hidden");
      runSearch(true);
    });
  });
}

async function runSearch(reset = true) {
  const input = document.getElementById("search-input");
  const query = input.value.trim();
  if (!query) return showToast("请输入搜索关键词");
  const sourceId = state.searchSourceId || state.sources[0]?.sourceId || "";
  if (!sourceId) {
    showToast("请先在「音乐源管理」导入你的音乐源脚本");
    switchView("sources");
    return;
  }
  state.searchSourceId = sourceId;
  renderSearchSourceTabs();

  document.getElementById("search-history-pop").classList.add("hidden");
  if (reset) {
    state.searchHistory = [query, ...state.searchHistory.filter((x) => x !== query)].slice(0, 12);
    window.api.saveState({ searchHistory: state.searchHistory });
    renderSearchHistory();
    state.searchQuery = query;
    state.searchSourceId = sourceId;
    state.searchPage = 1;
    state.searchResults = [];
    document.getElementById("search-table").innerHTML = `<div class="empty-box">正在搜索「${escapeHtml(query)}」...</div>`;
  }

  switchView("search");
  const srcObj = state.sources.find((s) => s.sourceId === state.searchSourceId);
  document.getElementById("search-title").textContent = `搜索：${state.searchQuery}`;
  document.getElementById("search-sub").textContent = state.adminUnlocked && srcObj ? `来源：${srcObj.label}` : "Sakura 高解析云端曲库";

  const reqId = ++searchSessionId;
  try {
    const res = await window.api.search(state.searchSourceId, state.searchQuery, state.searchPage);
    if (reqId !== searchSessionId) return;
    state.searchResults = reset ? res.data || [] : state.searchResults.concat(res.data || []);
    state.searchIsEnd = Boolean(res.isEnd);
    renderTrackTable("search-table", state.searchResults, { emptyText: "未搜索到相关歌曲" });
    document.getElementById("search-load-more").classList.toggle("hidden", state.searchIsEnd || !state.searchResults.length);
  } catch (err) {
    if (reqId !== searchSessionId) return;
    document.getElementById("search-table").innerHTML = `<div class="empty-box">搜索失败：${escapeHtml(cleanError(err))}</div>`;
  }
}

function syncQualityUI() {
  const q = QUALITY_LABELS[state.quality] ? state.quality : "standard";
  state.quality = q;
  document.getElementById("quality-label").textContent = QUALITY_LABELS[q];
  document.querySelectorAll("#quality-popover .quality-opt").forEach((el) => {
    el.classList.toggle("active", el.dataset.quality === q);
  });
  document.querySelectorAll("#set-quality-group [data-set-quality]").forEach((el) => {
    el.classList.toggle("active", el.dataset.setQuality === q);
  });
}

function updateModeIcon() {
  document.getElementById("mode-ico-list").classList.toggle("hidden", state.playMode !== "list");
  document.getElementById("mode-ico-single").classList.toggle("hidden", state.playMode !== "single");
  document.getElementById("mode-ico-random").classList.toggle("hidden", state.playMode !== "random");
  const map = { list: "列表循环", single: "单曲循环", random: "随机播放" };
  document.getElementById("mode-btn").title = map[state.playMode];
}

function bindEvents() {
  // 窗口控制 + 最大化状态同步 + 顶部栏双击最大化
  document.getElementById("win-min").addEventListener("click", () => window.api.winMinimize());
  document.getElementById("win-max").addEventListener("click", () => window.api.winMaximize());
  document.getElementById("win-close").addEventListener("click", () => window.api.winClose());
  window.api.onWinMaximized((isMax) => {
    const btn = document.getElementById("win-max");
    btn.textContent = isMax ? "❐" : "□";
    btn.title = isMax ? "还原窗口" : "最大化";
  });
  document.querySelector(".topbar").addEventListener("dblclick", (e) => {
    if (!e.target.closest(".search-cluster") && !e.target.closest(".topbar-actions")) {
      window.api.winMaximize();
    }
  });

  // 列表快速筛选
  document.getElementById("filter-fav-input").addEventListener("input", (e) => {
    state.filterFav = e.target.value;
    refreshAllTables();
  });
  document.getElementById("filter-dl-input").addEventListener("input", (e) => {
    state.filterDl = e.target.value;
    renderDownloads();
  });
  document.getElementById("filter-local-input").addEventListener("input", (e) => {
    state.filterLocal = e.target.value;
    renderLocalSongs();
  });
  document.getElementById("filter-pl-input").addEventListener("input", (e) => {
    state.filterPl = e.target.value;
    renderPlaylistDetail();
  });

  // 左侧导航
  document.querySelectorAll(".sidebar .nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activePlaylistId = null;
      switchView(btn.dataset.view);
    });
  });

  // QQ 公益群一键复制引流按钮
  document.getElementById("qq-group-btn").addEventListener("click", () => {
    navigator.clipboard?.writeText("554849242").catch(() => {});
    showToast("已复制 QQ 群号：554849242（纯公益）");
  });

  // 搜索与历史
  const sInput = document.getElementById("search-input");
  const sClear = document.getElementById("search-clear-btn");
  sInput.addEventListener("focus", () => {
    renderSearchHistory();
    document.getElementById("search-history-pop").classList.remove("hidden");
  });
  sInput.addEventListener("input", () => sClear.classList.toggle("hidden", !sInput.value));
  sInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSearch(true);
  });
  sClear.addEventListener("click", () => {
    sInput.value = "";
    sClear.classList.add("hidden");
    sInput.focus();
  });
  document.getElementById("search-btn").addEventListener("click", () => runSearch(true));
  document.getElementById("clear-history-btn").addEventListener("click", () => {
    state.searchHistory = [];
    window.api.saveState({ searchHistory: [] });
    renderSearchHistory();
  });
  document.getElementById("search-load-more").addEventListener("click", () => {
    state.searchPage += 1;
    runSearch(false);
  });

  // 独立搜索页返回按钮
  document.getElementById("search-back-btn").addEventListener("click", () => {
    switchView(state.prevViewBeforeSearch || "daily");
  });

  // 每日推荐 & 音乐识别事件
  document.getElementById("daily-play-all").addEventListener("click", () => playListAt(state.dailySongs, 0));
  document.getElementById("daily-refresh-btn").addEventListener("click", () => {
    loadDailyRecommend(state.dailySalt + 1);
    showToast("已为你换一批今日推荐");
  });
  document.getElementById("rec-mic-btn").addEventListener("click", runMicRecognize);
  document.getElementById("rec-lyric-btn").addEventListener("click", runLyricRecognize);
  document.getElementById("rec-lyric-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runLyricRecognize();
  });
  document.getElementById("rec-play-all").addEventListener("click", () => playListAt(state.recognizeSongs, 0));
  document.getElementById("rec-save-token").addEventListener("click", () => {
    state.auddToken = document.getElementById("rec-audd-token").value.trim();
    window.api.saveState({ auddToken: state.auddToken });
    showToast("已保存识曲 Token");
  });

  // 全部播放按钮
  document.getElementById("discover-play-all").addEventListener("click", () => playListAt(state.discoverSongs, 0));
  document.getElementById("search-play-all").addEventListener("click", () => playListAt(state.searchResults, 0));
  document.getElementById("fav-play-all").addEventListener("click", () => playListAt(state.favorites, 0));
  document.getElementById("recent-play-all").addEventListener("click", () => playListAt(state.recent, 0));
  document.getElementById("recent-clear-btn").addEventListener("click", () => {
    state.recent = [];
    window.api.saveState({ recent: [] });
    updateBadges();
    renderRecent();
    showToast("已清空最近播放");
  });
  document.getElementById("dl-play-all").addEventListener("click", () => playListAt(state.downloads, 0));
  document.getElementById("local-play-all").addEventListener("click", () => playListAt(state.localSongs, 0));

  // 下载设置与本地导入
  document.getElementById("choose-dl-dir-btn").addEventListener("click", async () => {
    const r = await window.api.chooseDownloadDir();
    if (r.ok && r.dir) {
      state.downloadDir = r.dir;
      updateBadges();
      showToast("已更新下载保存位置");
    }
  });
  document.getElementById("open-dl-dir-btn").addEventListener("click", () => window.api.openFolder(state.downloadDir));
  document.getElementById("import-local-files-btn").addEventListener("click", async () => {
    const r = await window.api.importLocalFiles();
    if (r.ok) {
      state.localSongs = r.localSongs;
      updateBadges();
      renderLocalSongs();
      showToast(`已导入 ${r.added} 首本地音频`);
    }
  });
  document.getElementById("import-local-folder-btn").addEventListener("click", async () => {
    const r = await window.api.importLocalFolder();
    if (r.ok) {
      state.localSongs = r.localSongs;
      updateBadges();
      renderLocalSongs();
      showToast(`已扫描导入 ${r.added} 首本地音频`);
    }
  });

  // 实时下载进度监听（成功 1.5s 清除，失败 10s 自动清除且支持手动点 ✕ 关闭）
  window.api.onDownloadProgress((data) => {
    const prev = state.activeDownloads.get(data.id) || {};
    const next = Object.assign({}, prev, data);
    state.activeDownloads.set(data.id, next);
    if (next.status === "done") {
      setTimeout(() => {
        state.activeDownloads.delete(data.id);
        renderActiveDownloads();
      }, 1500);
    } else if (next.status === "error") {
      setTimeout(() => {
        if (state.activeDownloads.get(data.id)?.status === "error") {
          state.activeDownloads.delete(data.id);
          renderActiveDownloads();
        }
      }, 10000);
    }
    renderActiveDownloads();
  });

  // 全平台链接导入歌单弹窗（全自动使用用户脚本源，无多余下拉框）
  const importPlModal = document.getElementById("import-pl-modal");
  const importPlUrl = document.getElementById("import-pl-url");
  const importPlName = document.getElementById("import-pl-name");
  const importPlStatus = document.getElementById("import-pl-status");
  const importPlProgressWrap = document.getElementById("import-pl-progress-wrap");
  const importPlProgressBar = document.getElementById("import-pl-progress-bar");
  const importPlOk = document.getElementById("import-pl-ok");

  // 歌单一键换脚本源进度弹窗
  const replaceSrcModal = document.getElementById("replace-src-modal");
  const replaceSrcTitle = document.getElementById("replace-src-title");
  const replaceSrcDesc = document.getElementById("replace-src-desc");
  const replaceSrcStatus = document.getElementById("replace-src-status");
  const replaceSrcProgressWrap = document.getElementById("replace-src-progress-wrap");
  const replaceSrcProgressBar = document.getElementById("replace-src-progress-bar");

  let activeReplaceProgressMode = null; // "import" | "replace"

  window.api.onReplaceSourceProgress((p) => {
    if (!p || !p.total) return;
    const pct = Math.min(100, Math.round((p.done / p.total) * 100));
    const msg = `正在自动替换为你的脚本源：${p.done} / ${p.total}（成功 ${p.matched} 首）· ${p.currentTitle || ""}`;
    if (activeReplaceProgressMode === "import") {
      importPlStatus.textContent = msg;
      importPlProgressWrap.classList.remove("hidden");
      importPlProgressBar.style.width = `${pct}%`;
    } else if (activeReplaceProgressMode === "replace") {
      replaceSrcStatus.textContent = msg;
      replaceSrcProgressWrap.classList.remove("hidden");
      replaceSrcProgressBar.style.width = `${pct}%`;
    }
  });

  const openImportPlModal = () => {
    importPlUrl.value = "";
    importPlName.value = "";
    importPlStatus.classList.add("hidden");
    importPlProgressWrap.classList.add("hidden");
    importPlProgressBar.style.width = "0%";
    importPlOk.disabled = false;
    importPlOk.textContent = "开始导入";
    importPlModal.classList.remove("hidden");
    setTimeout(() => importPlUrl.focus(), 30);
  };
  const closeImportPlModal = () => {
    if (activeReplaceProgressMode === "import") return;
    importPlModal.classList.add("hidden");
  };
  document.getElementById("import-playlist-nav-btn").addEventListener("click", openImportPlModal);
  document.getElementById("import-pl-close").addEventListener("click", closeImportPlModal);
  document.getElementById("import-pl-cancel").addEventListener("click", closeImportPlModal);

  const runImportPlUrl = async () => {
    const raw = importPlUrl.value.trim();
    if (!raw) return showToast("请粘贴任意平台的歌单链接或歌单文字");
    if (!state.sources.length) {
      return showToast("请先前往「音乐源管理」导入并启用你的脚本源");
    }
    importPlOk.disabled = true;
    importPlOk.textContent = "正在解析...";
    importPlStatus.textContent = "正在提取歌单曲目清单...";
    importPlStatus.classList.remove("hidden");
    importPlProgressWrap.classList.add("hidden");
    importPlProgressBar.style.width = "0%";
    try {
      const res = await window.api.importPlaylistFromUrl(raw);
      if (!res || !Array.isArray(res.songs) || !res.songs.length) {
        throw new Error("歌单中没有获取到可播放歌曲");
      }
      // 全自动按用户脚本源顺序替换，识别不出自动顺延下一个脚本源
      activeReplaceProgressMode = "import";
      importPlOk.textContent = "正在自动换源...";
      importPlStatus.textContent = `已提取 ${res.songs.length} 首曲目，正在全自动替换为你的脚本源...`;
      importPlProgressWrap.classList.remove("hidden");
      const rep = await window.api.replaceSongsSource(res.songs, "auto");
      activeReplaceProgressMode = null;
      const finalSongs = rep && Array.isArray(rep.songs) ? rep.songs : res.songs;
      const matchTip = rep ? ` · 已替换为你的脚本源 ${rep.matched}/${rep.total} 首` : "";

      const plName = importPlName.value.trim() || res.name || "导入歌单";
      const pl = { id: `pl_${Date.now()}`, name: plName, songs: finalSongs };
      state.playlists.unshift(pl);
      state.activePlaylistId = pl.id;
      window.api.saveState({ playlists: state.playlists });
      renderPlaylistNav();
      renderPlaylistDetail();
      importPlModal.classList.add("hidden");
      switchView("playlist");
      showToast(`导入完成「${plName}」（${finalSongs.length} 首${matchTip}）`);
    } catch (err) {
      activeReplaceProgressMode = null;
      importPlStatus.textContent = `导入失败：${cleanError(err)}`;
      showToast(`导入失败：${cleanError(err)}`);
    } finally {
      activeReplaceProgressMode = null;
      importPlOk.disabled = false;
      importPlOk.textContent = "开始导入";
    }
  };
  importPlOk.addEventListener("click", runImportPlUrl);

  const closeReplaceSrcModal = () => {
    if (activeReplaceProgressMode === "replace") return;
    replaceSrcModal.classList.add("hidden");
  };
  document.getElementById("replace-src-close").addEventListener("click", closeReplaceSrcModal);

  // 右键单曲直接一键顺延切换到下一个脚本源
  window.switchSongNextScript = async (oldSong) => {
    if (!state.sources.length) {
      return showToast("请先前往「音乐源管理」导入并启用你的脚本源");
    }
    showToast(`正在为《${oldSong.title}》切换下一个脚本源...`);
    try {
      const oldKey = songKey(oldSong);
      const rep = await window.api.replaceSongsSource([oldSong], "next");
      const newSong = rep.songs?.[0];
      if (!rep.matched || !newSong) {
        return showToast("你的其他脚本源暂未找到此曲");
      }
      let plChanged = false;
      state.playlists.forEach((pl) => {
        pl.songs = pl.songs.map((s) => {
          if (songKey(s) === oldKey) {
            plChanged = true;
            return newSong;
          }
          return s;
        });
      });
      let favChanged = false;
      state.favorites = state.favorites.map((s) => {
        if (songKey(s) === oldKey) {
          favChanged = true;
          return newSong;
        }
        return s;
      });
      state.recent = state.recent.map((s) => (songKey(s) === oldKey ? newSong : s));
      state.queue = state.queue.map((s) => (songKey(s) === oldKey ? newSong : s));
      const patch = { recent: state.recent };
      if (plChanged) patch.playlists = state.playlists;
      if (favChanged) patch.favorites = state.favorites;
      window.api.saveState(patch);
      refreshAllTables();
      renderQueueDrawer();
      showToast(`已切换至脚本源「${newSong._platform}」`);
    } catch (err) {
      showToast(`换源失败：${cleanError(err)}`);
    }
  };

  // 歌单页一键全自动替换为你的脚本源（无下拉框，直接开跑）
  document.getElementById("pl-replace-source-btn").addEventListener("click", async () => {
    const pl = state.playlists.find((p) => p.id === state.activePlaylistId);
    if (!pl || !pl.songs.length) return showToast("当前歌单为空");
    if (!state.sources.length) return showToast("请先前往「音乐源管理」导入并启用你的脚本源");
    if (activeReplaceProgressMode) return;

    replaceSrcTitle.textContent = `正在替换歌单「${pl.name}」`;
    replaceSrcDesc.textContent = `共 ${pl.songs.length} 首曲目，自动按顺序替换为你的脚本源，识别不出自动换下一个脚本源`;
    replaceSrcStatus.textContent = "准备开始...";
    replaceSrcProgressBar.style.width = "0%";
    replaceSrcModal.classList.remove("hidden");
    activeReplaceProgressMode = "replace";

    try {
      const rep = await window.api.replaceSongsSource(pl.songs, "auto");
      pl.songs = rep.songs;
      window.api.saveState({ playlists: state.playlists });
      renderPlaylistDetail();
      renderPlaylistNav();
      activeReplaceProgressMode = null;
      replaceSrcModal.classList.add("hidden");
      showToast(`替换完成：${rep.matched} / ${rep.total} 首已替换为你的脚本源`);
    } catch (err) {
      activeReplaceProgressMode = null;
      replaceSrcStatus.textContent = `替换失败：${cleanError(err)}`;
      showToast(`替换失败：${cleanError(err)}`);
    }
  });

  // 自建歌单
  const createPlaylistAction = (afterCreate) => {
    openPrompt("新建歌单", "", (name) => {
      const pl = { id: `pl_${Date.now()}`, name, songs: [] };
      state.playlists.push(pl);
      window.api.saveState({ playlists: state.playlists });
      renderPlaylistNav();
      showToast(`已创建歌单「${name}」`);
      if (afterCreate) afterCreate(pl);
    });
  };
  document.getElementById("create-playlist-btn").addEventListener("click", () => createPlaylistAction());
  document.getElementById("pick-pl-new").addEventListener("click", () => {
    document.getElementById("pick-pl-modal").classList.add("hidden");
    createPlaylistAction((pl) => {
      if (state.pendingSongForPlaylist) {
        pl.songs.unshift(state.pendingSongForPlaylist);
        window.api.saveState({ playlists: state.playlists });
        renderPlaylistNav();
        showToast(`已添加到新歌单「${pl.name}」`);
      }
    });
  });
  document.getElementById("pick-pl-close").addEventListener("click", () =>
    document.getElementById("pick-pl-modal").classList.add("hidden")
  );
  document.getElementById("pick-pl-cancel").addEventListener("click", () =>
    document.getElementById("pick-pl-modal").classList.add("hidden")
  );

  document.getElementById("pl-play-all").addEventListener("click", () => {
    const pl = state.playlists.find((p) => p.id === state.activePlaylistId);
    if (pl) playListAt(pl.songs, 0);
  });
  document.getElementById("pl-rename-btn").addEventListener("click", () => {
    const pl = state.playlists.find((p) => p.id === state.activePlaylistId);
    if (!pl) return;
    openPrompt("重命名歌单", pl.name, (newName) => {
      pl.name = newName;
      window.api.saveState({ playlists: state.playlists });
      renderPlaylistNav();
      renderPlaylistDetail();
      showToast("已重命名");
    });
  });
  document.getElementById("pl-delete-btn").addEventListener("click", () => {
    state.playlists = state.playlists.filter((p) => p.id !== state.activePlaylistId);
    state.activePlaylistId = null;
    window.api.saveState({ playlists: state.playlists });
    renderPlaylistNav();
    switchView("favorites");
    showToast("已删除歌单");
  });

  // 通用输入弹窗
  document.getElementById("prompt-close").addEventListener("click", closePrompt);
  document.getElementById("prompt-cancel").addEventListener("click", closePrompt);
  const submitPrompt = () => {
    const val = document.getElementById("prompt-input").value.trim();
    if (!val) return showToast("名称不能为空");
    const cb = state.promptCallback;
    closePrompt();
    if (cb) cb(val);
  };
  document.getElementById("prompt-ok").addEventListener("click", submitPrompt);
  document.getElementById("prompt-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitPrompt();
  });

  // 音乐源导入
  document.getElementById("import-plugin-file-btn").addEventListener("click", async () => {
    const r = await window.api.importPluginFile();
    if (r.canceled) return;
    await refreshPluginsAndSources();
    const ok = (r.results || []).filter((x) => x.ok).length;
    const err = (r.results || []).find((x) => !x.ok);
    if (ok > 0) showToast(`成功导入 ${ok} 个音乐源脚本`);
    if (err) showToast(`导入失败（${err.name}）：${err.error}`);
  });
  document.getElementById("import-plugin-url-btn").addEventListener("click", async () => {
    const inp = document.getElementById("plugin-url-input");
    const url = inp.value.trim();
    if (!url) return showToast("请输入脚本或订阅链接");
    showToast("正在导入...");
    try {
      const r = await window.api.importPluginUrl(url);
      inp.value = "";
      await refreshPluginsAndSources();
      if (r.batch) {
        const ok = r.results.filter((x) => x.ok).length;
        showToast(`订阅导入完成：成功 ${ok}/${r.results.length}`);
      } else {
        showToast(`已导入：${r.plugin.name}`);
      }
    } catch (err) {
      showToast(`导入失败：${cleanError(err)}`);
    }
  });

  // 插件变量弹窗
  document.getElementById("vars-close").addEventListener("click", () =>
    document.getElementById("vars-modal").classList.add("hidden")
  );
  document.getElementById("vars-cancel").addEventListener("click", () =>
    document.getElementById("vars-modal").classList.add("hidden")
  );
  document.getElementById("vars-save").addEventListener("click", async () => {
    if (!state.editingPluginId) return;
    const vars = {};
    document.querySelectorAll("#vars-body input[data-key]").forEach((inp) => {
      vars[inp.dataset.key] = inp.value.trim();
    });
    await window.api.updatePluginVars(state.editingPluginId, vars);
    await refreshPluginsAndSources();
    document.getElementById("vars-modal").classList.add("hidden");
    showToast("变量已保存");
  });

  // 主题、舞台风格、播控栏向上弹出浮层（风格 / 音质 / 音效三者互斥）
  document.getElementById("theme-toggle-btn").addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });
  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themePick));
  });

  const stageStylePopover = document.getElementById("stage-style-popover");
  const stageStyleToggleBtn = document.getElementById("stage-style-toggle-btn");
  const eqPopover = document.getElementById("eq-popover");
  const eqToggleBtn = document.getElementById("eq-toggle-btn");
  const qualityPopover = document.getElementById("quality-popover");
  const qualityToggleBtn = document.getElementById("quality-toggle-btn");

  const closeAllBarPopovers = (except = null) => {
    if (except !== stageStylePopover) {
      stageStylePopover.classList.add("hidden");
      stageStyleToggleBtn.classList.remove("active");
    }
    if (except !== qualityPopover) {
      qualityPopover.classList.add("hidden");
      qualityToggleBtn.classList.remove("active");
    }
    if (except !== eqPopover) {
      eqPopover.classList.add("hidden");
      eqToggleBtn.classList.remove("active");
    }
  };
  const positionPopoverAbove = (popEl, anchorEl, popW) => {
    const rect = anchorEl.getBoundingClientRect();
    const left = Math.min(window.innerWidth - popW - 14, Math.max(14, rect.left + rect.width / 2 - popW / 2));
    popEl.style.left = `${left}px`;
    popEl.style.right = "auto";
  };

  stageStyleToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(stageStylePopover);
    const isHidden = stageStylePopover.classList.toggle("hidden");
    stageStyleToggleBtn.classList.toggle("active", !isHidden);
    if (!isHidden) positionPopoverAbove(stageStylePopover, stageStyleToggleBtn, 238);
  });

  document.querySelectorAll("[data-stage-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyStageStyle(btn.dataset.stagePick);
      closeAllBarPopovers();
      showToast(`播放页风格：${STAGE_STYLE_LABELS[state.stageStyle]}`);
    });
  });

  eqToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(eqPopover);
    const isHidden = eqPopover.classList.toggle("hidden");
    eqToggleBtn.classList.toggle("active", !isHidden);
    if (!isHidden) positionPopoverAbove(eqPopover, eqToggleBtn, 280);
  });

  qualityToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(qualityPopover);
    const isHidden = qualityPopover.classList.toggle("hidden");
    qualityToggleBtn.classList.toggle("active", !isHidden);
    if (!isHidden) positionPopoverAbove(qualityPopover, qualityToggleBtn, 210);
  });

  const applyQualityChange = (nextQ) => {
    closeAllBarPopovers();
    if (nextQ === state.quality) return;
    state.quality = nextQ;
    syncQualityUI();
    window.api.saveState({ quality: state.quality });
    if (state.currentSong && !state.currentSong.localPath && state.currentIndex >= 0) {
      const curT = audio.currentTime || 0;
      showToast(`正在切换至 ${QUALITY_LABELS[nextQ]}...`);
      playQueueIndex(state.currentIndex, curT);
    } else {
      showToast(`已设为 ${QUALITY_LABELS[nextQ]}`);
    }
  };
  document.querySelectorAll("#quality-popover .quality-opt").forEach((opt) => {
    opt.addEventListener("click", () => applyQualityChange(opt.dataset.quality));
  });
  document.querySelectorAll("#set-quality-group [data-set-quality]").forEach((btn) => {
    btn.addEventListener("click", () => applyQualityChange(btn.dataset.setQuality));
  });
  document.getElementById("eq-reset-btn").addEventListener("click", () => {
    ensureAudioGraph();
    applyEq("flat");
    showToast("音效已重置为原声");
  });
  document.querySelectorAll(".eq-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      ensureAudioGraph();
      applyEq(btn.dataset.eq);
      showToast(`音效：${btn.textContent}`);
    });
  });
  document.querySelectorAll(".eq-band-slider").forEach((inp) => {
    inp.addEventListener("input", () => {
      ensureAudioGraph();
      const idx = Number(inp.dataset.band);
      if (eqFilters[idx]) eqFilters[idx].gain.value = Number(inp.value);
      document.querySelectorAll(".eq-chip").forEach((el) => el.classList.remove("active"));
    });
  });

  // 队列抽屉（与评论抽屉互斥，并同步底栏按钮激活态）
  const drawer = document.getElementById("queue-drawer");
  const queueToggleBtn = document.getElementById("queue-toggle-btn");
  const setQueueDrawerOpen = (open) => {
    drawer.classList.toggle("hidden", !open);
    queueToggleBtn.classList.toggle("active", open);
    if (open) {
      document.getElementById("comments-drawer").classList.add("hidden");
      document.getElementById("comment-toggle-btn").classList.remove("active");
    }
  };
  queueToggleBtn.addEventListener("click", () => setQueueDrawerOpen(drawer.classList.contains("hidden")));
  document.getElementById("drawer-close-btn").addEventListener("click", () => setQueueDrawerOpen(false));
  document.getElementById("drawer-clear-btn").addEventListener("click", () => {
    state.queue = [];
    state.currentIndex = -1;
    renderQueueDrawer();
    saveStateDebounced({ lastQueue: [], lastIndex: -1, lastTime: 0 });
    showToast("已清空队列");
  });

  // 播控栏（支持柔和淡入淡出，彻底防止连点淡出竞态）
  document.getElementById("play-btn").addEventListener("click", () => {
    if (!audio.src) {
      if (state.currentIndex >= 0 && state.queue[state.currentIndex]) {
        const resumeAt = state.pendingResumeTime || 0;
        state.pendingResumeTime = 0;
        playQueueIndex(state.currentIndex, resumeAt);
      } else if (state.queue.length) {
        playQueueIndex(0);
      } else if (state.dailySongs.length) {
        playListAt(state.dailySongs, 0);
      } else if (state.discoverSongs.length) {
        playListAt(state.discoverSongs, 0);
      } else {
        showToast("请先搜索歌曲或在列表中选择曲目播放");
      }
      return;
    }
    ensureAudioGraph();
    if (audio.paused || isFadingOut) {
      if (state.crossfade && !audio.muted) {
        cancelAudioFade(false);
        if (audio.paused) audio.volume = 0.05;
        audio.play().then(() => fadeAudioTo(state.volume, 240, null, false)).catch(() => {});
      } else {
        cancelAudioFade(true);
        audio.play().catch(() => {});
      }
    } else if (state.crossfade && !audio.muted) {
      fadeAudioTo(
        0.02,
        200,
        () => {
          audio.pause();
          audio.volume = state.volume;
        },
        true
      );
    } else {
      cancelAudioFade(true);
      audio.pause();
    }
  });
  document.getElementById("prev-btn").addEventListener("click", playPrev);
  document.getElementById("next-btn").addEventListener("click", () => playNext(false));
  document.getElementById("bar-fav-btn").addEventListener("click", () => toggleFavorite(state.currentSong));
  document.getElementById("bar-dl-btn").addEventListener("click", () => triggerDownload(state.currentSong));

  document.getElementById("mode-btn").addEventListener("click", () => {
    const order = ["list", "single", "random"];
    state.playMode = order[(order.indexOf(state.playMode) + 1) % order.length];
    updateModeIcon();
    window.api.saveState({ playMode: state.playMode });
    showToast(document.getElementById("mode-btn").title);
  });

  // 进度条拖动
  const slider = document.getElementById("progress-slider");
  const fill = document.getElementById("bar-progress-fill");
  const thumb = document.getElementById("bar-progress-thumb");
  slider.addEventListener("input", () => {
    if (!audio.duration) {
      slider.value = "0";
      fill.style.width = "0%";
      thumb.style.left = "0%";
      return;
    }
    isSeeking = true;
    const pct = Number(slider.value) / 10;
    fill.style.width = `${pct}%`;
    thumb.style.left = `${pct}%`;
    document.getElementById("time-cur").textContent = formatTime((pct / 100) * audio.duration);
  });
  slider.addEventListener("change", () => {
    if (audio.duration) {
      audio.currentTime = (Number(slider.value) / 1000) * audio.duration;
    }
    isSeeking = false;
  });

  // 音量与静音（含动态填充条）
  const volSlider = document.getElementById("volume-slider");
  const syncVolUI = () => {
    const muted = audio.muted || audio.volume === 0;
    const pct = muted ? 0 : Math.round(audio.volume * 100);
    volSlider.style.setProperty("--vol-pct", `${pct}%`);
    volSlider.value = muted ? "0" : String(audio.volume);
    document.getElementById("vol-ico-on").classList.toggle("hidden", muted);
    document.getElementById("vol-ico-off").classList.toggle("hidden", !muted);
  };
  volSlider.addEventListener("input", (e) => {
    cancelAudioFade();
    const v = Number(e.target.value);
    audio.muted = v === 0;
    audio.volume = v;
    state.volume = v;
    syncVolUI();
    saveStateDebounced({ volume: v });
  });
  document.getElementById("mute-btn").addEventListener("click", () => {
    cancelAudioFade(false);
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      audio.volume = state.volume > 0 ? state.volume : 0.6;
    } else {
      audio.muted = true;
    }
    syncVolUI();
  });

  // 全屏听歌舞台（点封面/歌名展开与收起，或按 Esc 收起）
  const appEl = document.getElementById("app");
  const stage = document.getElementById("stage-overlay");
  const setStageOpen = (open) => {
    stage.classList.toggle("hidden", !open);
    appEl.classList.toggle("stage-open", open);
    syncStageWaveLoop();
    if (open) requestAnimationFrame(() => scrollActiveLyricIntoView(false));
  };
  window.setStageOverlayOpen = setStageOpen;
  const toggleStage = () => setStageOpen(stage.classList.contains("hidden"));
  document.getElementById("open-stage-btn").addEventListener("click", toggleStage);
  document.getElementById("open-stage-text").addEventListener("click", toggleStage);

  // 手机端全屏播放页专属控件绑定（与桌面端 100% 复用核心事件）
  document.getElementById("mb-stage-close-btn")?.addEventListener("click", () => setStageOpen(false));
  document.getElementById("mb-stage-theme-btn")?.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });
  document.getElementById("mb-stage-style-pill")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(stageStylePopover);
    stageStylePopover.classList.toggle("hidden");
  });
  document.getElementById("mb-play-btn")?.addEventListener("click", () => document.getElementById("play-btn").click());
  document.getElementById("mb-prev-btn")?.addEventListener("click", playPrev);
  document.getElementById("mb-next-btn")?.addEventListener("click", () => playNext(false));
  document.getElementById("mb-mode-btn")?.addEventListener("click", () => document.getElementById("mode-btn").click());
  document.getElementById("mb-queue-btn")?.addEventListener("click", () => setQueueDrawerOpen(drawer.classList.contains("hidden")));
  document.getElementById("mb-fav-btn")?.addEventListener("click", () => {
    toggleFavorite(state.currentSong);
    document.getElementById("mb-fav-btn")?.classList.toggle("liked", isFavorite(state.currentSong));
  });
  document.getElementById("mb-comment-btn")?.addEventListener("click", () => openCommentsForSong(state.currentSong));
  document.getElementById("mb-quality-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(qualityPopover);
    qualityPopover.classList.toggle("hidden");
  });
  document.getElementById("mb-eq-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllBarPopovers(eqPopover);
    eqPopover.classList.toggle("hidden");
  });
  const mbSlider = document.getElementById("mb-prog-slider");
  const mbFill = document.getElementById("mb-prog-fill");
  const mbCur = document.getElementById("mb-time-cur");
  if (mbSlider) {
    mbSlider.addEventListener("input", () => {
      if (!audio.duration) return;
      isSeeking = true;
      const pct = Number(mbSlider.value) / 10;
      if (mbFill) mbFill.style.width = `${pct}%`;
      if (mbCur) mbCur.textContent = formatTime((pct / 100) * audio.duration);
    });
    mbSlider.addEventListener("change", () => {
      if (audio.duration) audio.currentTime = (Number(mbSlider.value) / 1000) * audio.duration;
      isSeeking = false;
    });
  }

  // 底栏「词」与「任务栏歌词」按钮：左键开关，右键一键解除锁定
  const desktopLyricBtn = document.getElementById("desktop-lyric-btn");
  desktopLyricBtn.title = "桌面悬浮歌词（左键开关 · 右键解锁位置）";
  desktopLyricBtn.addEventListener("click", async () => {
    const opened = await window.api.toggleDesktopLyric();
    desktopLyricBtn.classList.toggle("active", opened);
    if (opened) pushDesktopLyric();
  });
  desktopLyricBtn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    window.api.unlockDesktopLyric();
    showToast("已解除桌面歌词固定状态");
  });
  window.api.onDesktopLyricState((opened) => {
    desktopLyricBtn.classList.toggle("active", Boolean(opened));
  });
  const taskbarLyricBtn = document.getElementById("taskbar-lyric-btn");
  taskbarLyricBtn.title = "任务栏歌词（左键开关 · 右键解锁位置）";
  taskbarLyricBtn.addEventListener("click", async () => {
    const opened = await window.api.toggleTaskbarLyric();
    taskbarLyricBtn.classList.toggle("active", opened);
    if (opened) pushDesktopLyric();
  });
  taskbarLyricBtn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    window.api.unlockTaskbarLyric();
    showToast("已解除任务栏歌词固定状态");
  });
  window.api.onTaskbarLyricState((opened) => {
    taskbarLyricBtn.classList.toggle("active", Boolean(opened));
  });
  window.api.onDesktopLyricControl((action) => {
    if (action === "prev") playPrev();
    else if (action === "next") playNext(false);
    else if (action === "toggle") document.getElementById("play-btn").click();
  });

  // Audio 事件
  audio.addEventListener("play", () => {
    setPlayButtonState({ playing: true, loading: false });
    pushDesktopLyric();
    syncStageWaveLoop();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  });
  audio.addEventListener("pause", () => {
    setPlayButtonState({ playing: false, loading: false });
    pushDesktopLyric();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    if (audio.currentTime > 1) saveStateDebounced({ lastTime: Math.floor(audio.currentTime) });
  });
  audio.addEventListener("waiting", () => {
    if (!audio.paused) setPlayButtonState({ playing: true, loading: true });
  });
  audio.addEventListener("playing", () => setPlayButtonState({ playing: true, loading: false }));
  audio.addEventListener("error", () => {
    // 播放中途若因上游 CDN 断开或直链过期出错，自动原地重新取链续播（最多 2 次）
    if (!state.currentSong || state.currentSong.localPath || state.currentIndex < 0) return;
    if (state.streamRetryCount >= 2) return;
    const resumeAt = audio.currentTime > 1 ? audio.currentTime : 0;
    state.streamRetryCount += 1;
    showToast(`音频流波动，正在自动续播 (${state.streamRetryCount}/2)...`);
    playQueueIndex(state.currentIndex, resumeAt, true);
  });
  audio.addEventListener("ended", () => {
    if (state.sleepMode === "track") {
      setSleepTimer("0");
      showToast("本曲已播完，睡眠定时已自动暂停播放");
      return;
    }
    playNext(true);
  });
  audio.addEventListener("timeupdate", () => {
    if (!isSeeking && audio.duration) {
      const ratio = audio.currentTime / audio.duration;
      const pct = (ratio * 100).toFixed(2);
      slider.value = String(Math.round(ratio * 1000));
      fill.style.width = `${pct}%`;
      thumb.style.left = `${pct}%`;
      document.getElementById("time-cur").textContent = formatTime(audio.currentTime);
      document.getElementById("time-tot").textContent = formatTime(audio.duration);
      const mbSld = document.getElementById("mb-prog-slider");
      const mbFl = document.getElementById("mb-prog-fill");
      const mbCt = document.getElementById("mb-time-cur");
      const mbTt = document.getElementById("mb-time-tot");
      if (mbSld) mbSld.value = String(Math.round(ratio * 1000));
      if (mbFl) mbFl.style.width = `${pct}%`;
      if (mbCt) mbCt.textContent = formatTime(audio.currentTime);
      if (mbTt) mbTt.textContent = formatTime(audio.duration);

      // 每 5 秒静默记住播放进度（防抖写盘，不卡顿）
      const sec = Math.floor(audio.currentTime);
      if (Math.abs(sec - lastSavedPlayTime) >= 5) {
        lastSavedPlayTime = sec;
        saveStateDebounced({ lastTime: sec }, 1200);
      }

      // 剩余 <= 15 秒时静默预解析下一首，实现切歌零等待秒播
      const remain = audio.duration - audio.currentTime;
      if (remain > 0 && remain <= 15 && state.queue.length > 1 && state.playMode !== "single") {
        const nextIdx = (state.currentIndex + 1) % state.queue.length;
        const nextSong = state.queue[nextIdx];
        const nextK = songKey(nextSong);
        if (nextSong && !nextSong.localPath && nextK && state.prefetchedNextKey !== nextK) {
          state.prefetchedNextKey = nextK;
          window.api.prefetchPlayUrl(nextSong, state.quality).catch(() => {});
        }
      }
    }
    syncLyric(audio.currentTime);
  });

  // 全局快捷键
  document.addEventListener("keydown", (e) => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    if (e.code === "Space") {
      e.preventDefault();
      document.getElementById("play-btn").click();
    } else if (e.ctrlKey && e.key === "ArrowRight") {
      e.preventDefault();
      playNext(false);
    } else if (e.ctrlKey && e.key === "ArrowLeft") {
      e.preventDefault();
      playPrev();
    } else if (e.ctrlKey && e.key === "ArrowUp") {
      e.preventDefault();
      audio.muted = false;
      audio.volume = Math.min(1, Number((audio.volume + 0.08).toFixed(2)));
      state.volume = audio.volume;
      volSlider.value = String(audio.volume);
      syncVolUI();
      saveStateDebounced({ volume: audio.volume });
      showToast(`音量 ${Math.round(audio.volume * 100)}%`);
    } else if (e.ctrlKey && e.key === "ArrowDown") {
      e.preventDefault();
      audio.muted = false;
      audio.volume = Math.max(0, Number((audio.volume - 0.08).toFixed(2)));
      state.volume = audio.volume;
      volSlider.value = String(audio.volume);
      syncVolUI();
      saveStateDebounced({ volume: audio.volume });
      showToast(`音量 ${Math.round(audio.volume * 100)}%`);
    } else if (e.key === "Escape") {
      setStageOpen(false);
      setQueueDrawerOpen(false);
      closeAllBarPopovers();
      closeImportPlModal();
      closeReplaceSrcModal();
      closePrompt();
      document.getElementById("pick-pl-modal").classList.add("hidden");
      document.getElementById("vars-modal").classList.add("hidden");
      document.getElementById("updater-modal").classList.add("hidden");
      document.getElementById("admin-auth-modal").classList.add("hidden");
      document.getElementById("comments-drawer").classList.add("hidden");
      document.getElementById("comment-toggle-btn").classList.remove("active");
    }
    // 隐藏管理员暗号快捷键：Ctrl + Shift + Alt + M（同样需密码校验）
    if (e.ctrlKey && e.shiftKey && e.altKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      requestAdminToggle();
    }
  });

  // 隐藏管理员模式（左上角 Sakura 声波 Logo 2 秒内连点 5 次弹窗，验证逻辑完全隔离在主进程/原生层）
  const applyAdminModeUI = () => {
    const on = Boolean(state.adminUnlocked);
    document.getElementById("nav-sources-btn").classList.toggle("hidden", !on);
    document.getElementById("updater-admin-section").classList.toggle("hidden", !on);
    document.getElementById("updater-save-btn").classList.toggle("hidden", !on);
    if (!on && state.currentView === "sources") {
      switchView("daily");
    }
    renderSearchSourceTabs();
    refreshAllTables();
  };

  const adminAuthModal = document.getElementById("admin-auth-modal");
  const adminAuthBox = document.getElementById("admin-auth-box");
  const adminPwdInput = document.getElementById("admin-pwd-input");
  const adminPwdErr = document.getElementById("admin-pwd-err");
  const adminAuthOkBtn = document.getElementById("admin-auth-ok");
  let adminAuthBusy = false;

  const closeAdminAuthModal = () => {
    adminAuthModal.classList.add("hidden");
    adminPwdInput.value = "";
    adminPwdErr.classList.add("hidden");
  };
  const openAdminAuthModal = () => {
    adminPwdInput.value = "";
    adminPwdErr.classList.add("hidden");
    adminAuthModal.classList.remove("hidden");
    setTimeout(() => adminPwdInput.focus(), 40);
  };
  const submitAdminAuth = async () => {
    if (adminAuthBusy) return;
    const pwd = adminPwdInput.value.trim();
    if (!pwd) {
      adminPwdErr.textContent = "请输入管理员密码";
      adminPwdErr.classList.remove("hidden");
      adminPwdInput.focus();
      return;
    }
    adminAuthBusy = true;
    adminAuthOkBtn.disabled = true;
    adminAuthOkBtn.textContent = "验证中...";
    try {
      const res = await window.api.adminUnlock(pwd);
      if (res && res.ok) {
        closeAdminAuthModal();
        state.adminUnlocked = true;
        await refreshPluginsAndSources();
        applyAdminModeUI();
        showToast("管理员验证通过，已开启管理模式");
      } else {
        adminPwdErr.textContent = (res && res.error) || "密码错误，请重新输入";
        adminPwdErr.classList.remove("hidden");
        adminAuthBox.classList.remove("shake");
        void adminAuthBox.offsetWidth;
        adminAuthBox.classList.add("shake");
        adminPwdInput.value = "";
        adminPwdInput.focus();
      }
    } catch (err) {
      adminPwdErr.textContent = cleanError(err) || "验证异常，请重试";
      adminPwdErr.classList.remove("hidden");
    } finally {
      adminAuthBusy = false;
      adminAuthOkBtn.disabled = false;
      adminAuthOkBtn.textContent = "解锁";
    }
  };
  const requestAdminToggle = async () => {
    if (state.adminUnlocked) {
      state.adminUnlocked = false;
      await window.api.adminLock().catch(() => {});
      await refreshPluginsAndSources();
      applyAdminModeUI();
      showToast("已退出管理员模式");
    } else {
      openAdminAuthModal();
    }
  };

  document.getElementById("admin-auth-close").addEventListener("click", closeAdminAuthModal);
  document.getElementById("admin-auth-cancel").addEventListener("click", closeAdminAuthModal);
  adminAuthOkBtn.addEventListener("click", submitAdminAuth);
  adminAuthModal.addEventListener("click", (e) => {
    if (e.target === adminAuthModal) closeAdminAuthModal();
  });
  adminPwdInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitAdminAuth();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeAdminAuthModal();
    } else {
      adminPwdErr.classList.add("hidden");
    }
  });

  let logoClickTimes = [];
  document.getElementById("brand-logo-trigger").addEventListener("click", () => {
    const now = Date.now();
    logoClickTimes = logoClickTimes.filter((t) => now - t <= 2000);
    logoClickTimes.push(now);
    if (logoClickTimes.length >= 5) {
      logoClickTimes = [];
      requestAdminToggle();
    }
  });

  // 歌曲评论区交互（热评与最新均支持无限滚动加载全部评论 / 点赞局部更新 / 发评持久化）
  const commentsDrawer = document.getElementById("comments-drawer");
  const commentToggleBtn = document.getElementById("comment-toggle-btn");
  const cmtTabHot = document.getElementById("cmt-tab-hot");
  const cmtTabNew = document.getElementById("cmt-tab-new");
  const commentsListEl = document.getElementById("comments-list");
  const commentInput = document.getElementById("comment-input");
  let commentReqSeq = 0;
  let commentLoadingMore = false;
  let activeCommentSong = null;

  const commentBucketKey = (song) => (song ? `${song.title || ""}::${song.artist || ""}` : "");

  const setCommentsDrawerOpen = (open) => {
    commentsDrawer.classList.toggle("hidden", !open);
    commentToggleBtn.classList.toggle("active", open);
  };

  const THUMB_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>`;

  const renderCommentsList = (keepScroll = false) => {
    const prevScrollTop = keepScroll ? commentsListEl.scrollTop : 0;
    const song = activeCommentSong || state.currentSong;
    if (!song) {
      commentsListEl.innerHTML = `<div class="empty-box" style="padding:48px 16px;">播放任意歌曲即可浏览与发表评论</div>`;
      return;
    }
    const bKey = commentBucketKey(song);
    const localList = Array.isArray(state.userComments[bKey]) ? state.userComments[bKey] : [];
    const hasHotList = Array.isArray(state.commentData.hotComments) && state.commentData.hotComments.length > 0;
    const isShowingHot = state.commentTab === "hot" && hasHotList;
    const remoteList = isShowingHot ? state.commentData.hotComments : state.commentData.comments || [];

    const totalAll = (state.commentData.total || 0) + localList.length;
    document.getElementById("comments-title").textContent = song.title || "评论";
    document.getElementById("comments-sub").textContent = `${song.artist || "未知歌手"} · ${totalAll} 条`;

    const merged = [...localList, ...remoteList];
    if (!merged.length) {
      commentsListEl.innerHTML = `<div class="empty-box" style="padding:48px 16px;">暂无评论，写下第一句乐评吧</div>`;
      return;
    }

    const html = merged
      .map((c) => {
        const liked = state.likedCommentIds.has(c.id);
        const baseCount = Number(c.likedCount) || 0;
        const likeNum = c.isSelf ? (liked ? 1 : 0) : baseCount + (liked ? 1 : 0);
        const avatarHtml = c.avatar
          ? `<img loading="lazy" decoding="async" src="${escapeHtml(c.avatar)}" onerror="this.remove()" />`
          : escapeHtml((c.user || "S").slice(0, 1).toUpperCase());
        const metaLeft = [c.timeStr, c.ip ? c.ip : ""].filter(Boolean).join(" · ");
        return `
          <div class="cmt-card" data-cid="${escapeHtml(c.id)}">
            <div class="cmt-avatar">${avatarHtml}</div>
            <div class="cmt-body">
              <div class="cmt-meta-row">
                <div class="cmt-user">${escapeHtml(c.user || "乐迷")}${c.isSelf ? `<span class="cmt-self-tag">我</span>` : ""}</div>
                ${c.isSelf ? `<button class="text-btn cmt-del-btn" data-cid="${escapeHtml(c.id)}" style="font-size:11px;">删除</button>` : ""}
              </div>
              <div class="cmt-text">${escapeHtml(c.content)}</div>
              ${
                c.replied
                  ? `<div class="cmt-reply-quote">@${escapeHtml(c.replied.user)}：${escapeHtml(c.replied.content)}</div>`
                  : ""
              }
              <div class="cmt-foot">
                <span>${escapeHtml(metaLeft || "刚刚")}</span>
                <button class="cmt-like-btn ${liked ? "liked" : ""}" data-cid="${escapeHtml(c.id)}" data-base="${baseCount}" data-self="${c.isSelf ? "1" : "0"}">
                  ${THUMB_SVG}<span class="cmt-like-num">${likeNum > 0 ? likeNum : ""}</span>
                </button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    const canLoadMore = isShowingHot ? state.commentData.hasMoreHot : state.commentData.hasMore;
    let footHtml = "";
    if (commentLoadingMore) {
      footHtml = `<div class="cmt-more-bar"><span class="cmt-more-hint">正在加载更多评论...</span></div>`;
    } else if (canLoadMore) {
      footHtml = `<div class="cmt-more-bar"><button id="cmt-load-more-btn" class="glass-btn mini-btn" style="width:100%;">加载更多评论</button></div>`;
    } else if (isShowingHot && (state.commentData.total > remoteList.length || state.commentData.hasMore)) {
      footHtml = `<div class="cmt-more-bar"><button id="cmt-switch-all-btn" class="glass-btn mini-btn" style="width:100%;">查看全部 ${state.commentData.total || ""} 条最新评论 →</button></div>`;
    } else {
      footHtml = `<div class="cmt-more-bar"><span class="cmt-more-hint">已加载全部评论</span></div>`;
    }
    commentsListEl.innerHTML = html + footHtml;
    if (keepScroll) {
      commentsListEl.scrollTop = prevScrollTop;
    }
  };

  const loadMoreComments = () => {
    const song = activeCommentSong || state.currentSong;
    if (!song || commentLoadingMore) return;
    const hasHotList = Array.isArray(state.commentData.hotComments) && state.commentData.hotComments.length > 0;
    const isShowingHot = state.commentTab === "hot" && hasHotList;
    if (isShowingHot) {
      if (!state.commentData.hasMoreHot) return;
      loadCommentsForSong(song, state.commentHotPage + 1, true, "hot");
    } else {
      if (!state.commentData.hasMore) return;
      loadCommentsForSong(song, state.commentNewPage + 1, true, "new");
    }
  };

  // 滚到底部自动加载下一页，无需手动反复点击
  commentsListEl.addEventListener("scroll", () => {
    if (commentLoadingMore || commentsDrawer.classList.contains("hidden")) return;
    const remain = commentsListEl.scrollHeight - commentsListEl.scrollTop - commentsListEl.clientHeight;
    if (remain <= 140) {
      loadMoreComments();
    }
  });

  // 评论区事件委托（点赞局部更新零闪烁、不丢滚动位置）
  commentsListEl.addEventListener("click", (e) => {
    const song = activeCommentSong || state.currentSong;
    if (!song) return;
    const bKey = commentBucketKey(song);

    const likeBtn = e.target.closest(".cmt-like-btn");
    if (likeBtn) {
      const cid = likeBtn.dataset.cid;
      const isSelf = likeBtn.dataset.self === "1";
      const baseCount = Number(likeBtn.dataset.base) || 0;
      const nowLiked = !state.likedCommentIds.has(cid);
      if (nowLiked) state.likedCommentIds.add(cid);
      else state.likedCommentIds.delete(cid);

      if (isSelf) {
        const hitLocal = (state.userComments[bKey] || []).find((x) => x.id === cid);
        if (hitLocal) hitLocal.likedCount = nowLiked ? 1 : 0;
      }
      likeBtn.classList.toggle("liked", nowLiked);
      const nextNum = isSelf ? (nowLiked ? 1 : 0) : baseCount + (nowLiked ? 1 : 0);
      const numEl = likeBtn.querySelector(".cmt-like-num");
      if (numEl) numEl.textContent = nextNum > 0 ? String(nextNum) : "";

      saveStateDebounced({
        likedCommentIds: [...state.likedCommentIds].slice(-500),
        userComments: state.userComments,
      });
      return;
    }

    const delBtn = e.target.closest(".cmt-del-btn");
    if (delBtn) {
      const cid = delBtn.dataset.cid;
      state.userComments[bKey] = (state.userComments[bKey] || []).filter((x) => x.id !== cid);
      saveStateDebounced({ userComments: state.userComments });
      renderCommentsList(true);
      showToast("已删除评论");
      return;
    }

    if (e.target.closest("#cmt-load-more-btn")) {
      loadMoreComments();
      return;
    }

    if (e.target.closest("#cmt-switch-all-btn")) {
      state.commentTab = "new";
      cmtTabNew.classList.add("active");
      cmtTabHot.classList.remove("active");
      renderCommentsList(false);
      commentsListEl.scrollTop = 0;
    }
  });

  window.loadCommentsForSong = async (song, page = 1, append = false, tab = "all") => {
    if (!song) return;
    activeCommentSong = song;
    const reqId = ++commentReqSeq;
    const bKey = commentBucketKey(song);
    if (page === 1 && !append) {
      commentLoadingMore = false;
      state.commentSongKey = bKey;
      state.commentHotPage = 1;
      state.commentNewPage = 1;
      if (!commentsDrawer.classList.contains("hidden")) {
        commentsListEl.innerHTML = `<div class="empty-box" style="padding:48px 16px;">正在加载歌曲评论...</div>`;
      }
    } else if (append) {
      commentLoadingMore = true;
      renderCommentsList(true);
    }

    let beforeCursor = 0;
    if (append && tab === "new" && state.commentData.comments && state.commentData.comments.length) {
      const lastItem = state.commentData.comments[state.commentData.comments.length - 1];
      beforeCursor = Number(lastItem?.time) || 0;
    }

    try {
      const res = await window.api.getSongComments(song, page, { tab, before: beforeCursor });
      if (reqId !== commentReqSeq) return;
      commentLoadingMore = false;
      if (append && page > 1) {
        if (tab === "hot") {
          state.commentHotPage = page;
          const seen = new Set((state.commentData.hotComments || []).map((x) => x.id));
          const extra = (res?.hotComments || []).filter((x) => x.id && !seen.has(x.id));
          state.commentData.hotComments = (state.commentData.hotComments || []).concat(extra);
          state.commentData.hasMoreHot = Boolean(res?.hasMoreHot) && extra.length > 0;
        } else {
          state.commentNewPage = page;
          const seen = new Set((state.commentData.comments || []).map((x) => x.id));
          const extra = (res?.comments || []).filter((x) => x.id && !seen.has(x.id));
          state.commentData.comments = (state.commentData.comments || []).concat(extra);
          state.commentData.hasMore = Boolean(res?.hasMore) && extra.length > 0;
        }
      } else {
        state.commentData = {
          total: Number(res?.total) || 0,
          hasMore: Boolean(res?.hasMore),
          hasMoreHot: Boolean(res?.hasMoreHot),
          hotComments: res?.hotComments || [],
          comments: res?.comments || [],
        };
      }
      if (!commentsDrawer.classList.contains("hidden")) {
        renderCommentsList(append);
      }
    } catch (_) {
      if (reqId !== commentReqSeq) return;
      commentLoadingMore = false;
      if (!commentsDrawer.classList.contains("hidden")) renderCommentsList(append);
    }
  };

  window.openCommentsForSong = (song) => {
    const target = song || state.currentSong;
    if (!target) return showToast("请先选择或播放一首歌曲");
    setQueueDrawerOpen(false);
    setCommentsDrawerOpen(true);
    const targetKey = commentBucketKey(target);
    if (state.commentSongKey !== targetKey || (!state.commentData.hotComments.length && !state.commentData.comments.length)) {
      loadCommentsForSong(target, 1, false, "all");
    } else {
      activeCommentSong = target;
      renderCommentsList(false);
    }
  };

  const toggleCommentsDrawer = () => {
    if (!commentsDrawer.classList.contains("hidden")) {
      setCommentsDrawerOpen(false);
      return;
    }
    openCommentsForSong(state.currentSong);
  };
  commentToggleBtn.addEventListener("click", toggleCommentsDrawer);
  document.getElementById("comments-close-btn").addEventListener("click", () => setCommentsDrawerOpen(false));
  document.getElementById("comments-refresh-btn").addEventListener("click", () => {
    const s = activeCommentSong || state.currentSong;
    if (s) loadCommentsForSong(s, 1, false, "all");
  });
  cmtTabHot.addEventListener("click", () => {
    state.commentTab = "hot";
    cmtTabHot.classList.add("active");
    cmtTabNew.classList.remove("active");
    renderCommentsList(false);
    commentsListEl.scrollTop = 0;
  });
  cmtTabNew.addEventListener("click", () => {
    state.commentTab = "new";
    cmtTabNew.classList.add("active");
    cmtTabHot.classList.remove("active");
    renderCommentsList(false);
    commentsListEl.scrollTop = 0;
  });

  const submitUserComment = () => {
    const song = activeCommentSong || state.currentSong;
    if (!song) return showToast("请先播放一首歌曲");
    const text = commentInput.value.trim();
    if (!text) return showToast("评论内容不能为空");
    const bKey = commentBucketKey(song);
    const now = new Date();
    const timeStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const item = {
      id: `self_${Date.now()}`,
      user: "Sakura 听友",
      avatar: "",
      content: text,
      timeStr,
      likedCount: 0,
      ip: "本地发布",
      isSelf: true,
    };
    if (!Array.isArray(state.userComments[bKey])) state.userComments[bKey] = [];
    state.userComments[bKey].unshift(item);
    commentInput.value = "";
    saveStateDebounced({ userComments: state.userComments });
    renderCommentsList();
    showToast("评论发表成功");
  };
  document.getElementById("comment-send-btn").addEventListener("click", submitUserComment);
  commentInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitUserComment();
  });

  // ==================== 设置中心实用功能（睡眠定时、倍速、淡入淡出、托盘关闭、歌单备份与清理） ====================
  let sleepInterval = null;
  const setSleepStatusEl = document.getElementById("set-sleep-status");
  const updateSleepStatusText = () => {
    if (!setSleepStatusEl) return;
    if (state.sleepMode === "track") {
      setSleepStatusEl.textContent = "已开启 · 当前歌曲播放完毕后自动暂停";
      return;
    }
    if (state.sleepEndAt > Date.now()) {
      const remainSec = Math.max(0, Math.ceil((state.sleepEndAt - Date.now()) / 1000));
      const m = Math.floor(remainSec / 60);
      const s = remainSec % 60;
      setSleepStatusEl.textContent = `倒计时 ${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")} 后自动暂停`;
    } else {
      setSleepStatusEl.textContent = "未开启";
    }
  };
  const setSleepTimer = (mode) => {
    clearInterval(sleepInterval);
    sleepInterval = null;
    state.sleepMode = String(mode || "0");
    state.sleepEndAt = 0;
    document.querySelectorAll("#set-sleep-group [data-sleep]").forEach((el) => {
      el.classList.toggle("active", el.dataset.sleep === state.sleepMode);
    });
    if (state.sleepMode === "15" || state.sleepMode === "30" || state.sleepMode === "60") {
      const mins = Number(state.sleepMode);
      state.sleepEndAt = Date.now() + mins * 60 * 1000;
      sleepInterval = setInterval(() => {
        if (Date.now() >= state.sleepEndAt) {
          clearInterval(sleepInterval);
          sleepInterval = null;
          state.sleepMode = "0";
          state.sleepEndAt = 0;
          document.querySelectorAll("#set-sleep-group [data-sleep]").forEach((el) => {
            el.classList.toggle("active", el.dataset.sleep === "0");
          });
          updateSleepStatusText();
          if (!audio.paused) {
            fadeAudioTo(
              0.02,
              450,
              () => {
                audio.pause();
                audio.volume = state.volume;
              },
              true
            );
          }
          showToast("睡眠定时已到，已自动暂停播放");
        } else {
          updateSleepStatusText();
        }
      }, 1000);
      showToast(`已设睡眠定时：${mins} 分钟后自动暂停`);
    } else if (state.sleepMode === "track") {
      showToast("已设睡眠定时：播完当前歌曲后自动暂停");
    }
    updateSleepStatusText();
  };
  document.querySelectorAll("#set-sleep-group [data-sleep]").forEach((btn) => {
    btn.addEventListener("click", () => setSleepTimer(btn.dataset.sleep));
  });

  document.querySelectorAll("#set-rate-group [data-rate]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyPlaybackRate(Number(btn.dataset.rate));
      showToast(`播放倍速：${state.playbackRate}x`);
    });
  });

  document.getElementById("set-crossfade-toggle").addEventListener("change", (e) => {
    state.crossfade = e.target.checked;
    window.api.saveState({ crossfade: state.crossfade });
    showToast(state.crossfade ? "已开启柔和淡入淡出" : "已关闭淡入淡出");
  });

  document.getElementById("set-autoresume-toggle").addEventListener("change", (e) => {
    state.autoResume = e.target.checked;
    window.api.saveState({ autoResume: state.autoResume });
    showToast(state.autoResume ? "下次启动将自动恢复上次播放进度" : "已关闭启动自动恢复进度");
  });

  document.querySelectorAll("#set-close-group [data-close-tray]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.closeToTray = btn.dataset.closeTray === "1";
      document.querySelectorAll("#set-close-group [data-close-tray]").forEach((el) => {
        el.classList.toggle("active", (el.dataset.closeTray === "1") === state.closeToTray);
      });
      window.api.saveState({ closeToTray: state.closeToTray });
      showToast(state.closeToTray ? "关闭窗口时将最小化到系统托盘继续听歌" : "关闭窗口时将直接退出软件");
    });
  });

  document.getElementById("set-choose-dir-btn").addEventListener("click", async () => {
    const res = await window.api.chooseDownloadDir();
    if (res && res.ok) {
      state.downloadDir = res.dir;
      updateBadges();
      showToast(`下载目录已更新：${res.dir}`);
    }
  });
  document.getElementById("set-open-dir-btn").addEventListener("click", () => {
    window.api.openFolder(state.downloadDir);
  });

  document.getElementById("set-export-backup-btn").addEventListener("click", async () => {
    try {
      const res = await window.api.exportBackup();
      if (res && res.ok) {
        showToast(`备份成功：已导出 ${res.favCount} 首收藏与 ${res.plCount} 个歌单`);
      }
    } catch (err) {
      showToast(`导出失败：${cleanError(err)}`);
    }
  });
  document.getElementById("set-import-backup-btn").addEventListener("click", async () => {
    try {
      const res = await window.api.importBackup();
      if (!res || res.canceled || !res.ok) return;
      // 合并去重收藏
      const favMap = new Map(state.favorites.map((s) => [songKey(s), s]));
      let addedFav = 0;
      for (const s of res.favorites || []) {
        const k = songKey(s);
        if (k && !favMap.has(k)) {
          favMap.set(k, s);
          addedFav += 1;
        }
      }
      state.favorites = [...favMap.values()];
      // 合并自建歌单（按名称合并歌曲或新建）
      let addedPl = 0;
      for (const pl of res.playlists || []) {
        if (!pl || !pl.name) continue;
        const exist = state.playlists.find((x) => x.name === pl.name);
        if (exist) {
          const map = new Map((exist.songs || []).map((s) => [songKey(s), s]));
          for (const s of pl.songs || []) {
            const k = songKey(s);
            if (k && !map.has(k)) map.set(k, s);
          }
          exist.songs = [...map.values()];
        } else {
          state.playlists.push({
            id: pl.id || `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: pl.name,
            songs: Array.isArray(pl.songs) ? pl.songs : [],
          });
          addedPl += 1;
        }
      }
      window.api.saveState({ favorites: state.favorites, playlists: state.playlists });
      renderPlaylistNav();
      updateBadges();
      refreshAllTables(true);
      showToast(`恢复完成：新增 ${addedFav} 首收藏、${addedPl} 个歌单`);
    } catch (err) {
      showToast(`导入失败：${cleanError(err)}`);
    }
  });

  document.getElementById("set-clear-search-btn").addEventListener("click", () => {
    state.searchHistory = [];
    window.api.saveState({ searchHistory: [] });
    updateBadges();
    showToast("已清空搜索历史");
  });
  document.getElementById("set-clear-recent-btn").addEventListener("click", () => {
    state.recent = [];
    window.api.saveState({ recent: [] });
    updateBadges();
    refreshAllTables(true);
    showToast("已清空最近播放记录");
  });

  // 监听远端静默热推送音源更新，完全无感刷新引擎
  window.api.onManagedSourcesUpdated(async () => {
    await refreshPluginsAndSources();
  });

  // 版本与实时推送更新交互
  const updaterModal = document.getElementById("updater-modal");
  const updaterNavBtn = document.getElementById("updater-nav-btn");
  const updaterVerBadge = document.getElementById("updater-ver-badge");
  const updaterCurVer = document.getElementById("updater-cur-ver");
  const updaterBadge = document.getElementById("updater-badge");
  const updaterStatusText = document.getElementById("updater-status-text");
  const updaterNotesBox = document.getElementById("updater-notes-box");
  const updaterProgWrap = document.getElementById("updater-progress-wrap");
  const updaterProgBar = document.getElementById("updater-progress-bar");
  const updaterProgText = document.getElementById("updater-progress-text");
  const updaterFeedInput = document.getElementById("updater-feed-input");
  const updaterAutoToggle = document.getElementById("updater-auto-toggle");
  const updaterCheckBtn = document.getElementById("updater-check-btn");
  const updaterActionBtn = document.getElementById("updater-action-btn");
  const pushBanner = document.getElementById("update-push-banner");
  const upbTitle = document.getElementById("upb-title");
  const upbSub = document.getElementById("upb-sub");

  let updaterPhase = "idle"; // idle | available | downloading | downloaded | ota-ready

  const applyUpdaterStatus = (data) => {
    if (!data) return;
    if (data.currentVersion) {
      updaterCurVer.textContent = `v${data.currentVersion}`;
      if (updaterPhase !== "available" && updaterPhase !== "downloaded" && updaterPhase !== "ota-ready") {
        updaterVerBadge.textContent = `v${data.currentVersion}`;
      }
    }
    if (data.state === "checking") {
      updaterBadge.textContent = "检测中...";
      updaterStatusText.textContent = data.message || "正在连接更新推送服务器...";
      updaterCheckBtn.disabled = true;
    } else if (data.state === "unconfigured") {
      updaterPhase = "idle";
      updaterBadge.textContent = "未配置源";
      updaterStatusText.textContent = data.message;
      updaterActionBtn.classList.add("hidden");
      updaterCheckBtn.disabled = false;
    } else if (data.state === "latest") {
      updaterPhase = "idle";
      updaterNavBtn.classList.remove("has-update");
      updaterBadge.textContent = "已是最新";
      updaterStatusText.textContent = data.message || `当前已是最新版本 v${data.currentVersion}`;
      updaterNotesBox.classList.add("hidden");
      updaterActionBtn.classList.add("hidden");
      updaterCheckBtn.disabled = false;
      pushBanner.classList.add("hidden");
    } else if (data.state === "ota-ready") {
      updaterPhase = "ota-ready";
      updaterNavBtn.classList.add("has-update");
      updaterVerBadge.textContent = `热更 v${data.latestVersion}`;
      updaterBadge.textContent = "热更就绪";
      updaterStatusText.textContent = `新版本 v${data.latestVersion} 已在后台静默同步完成（免下载安装包），点击即可 1 秒内生效`;
      if (data.notes) {
        updaterNotesBox.textContent = data.notes;
        updaterNotesBox.classList.remove("hidden");
      }
      updaterProgWrap.classList.add("hidden");
      updaterProgText.classList.add("hidden");
      updaterActionBtn.textContent = "立即生效（免重装）";
      updaterActionBtn.disabled = false;
      updaterActionBtn.classList.remove("hidden");
      updaterCheckBtn.disabled = false;
      if (data.silentPush) {
        upbTitle.textContent = `v${data.latestVersion} 热更新已就绪`;
        upbSub.textContent = "已在后台静默同步完成（免下载安装包）";
        document.getElementById("upb-now-btn").textContent = "立即生效";
        pushBanner.classList.remove("hidden");
      }
    } else if (data.state === "available") {
      updaterPhase = "available";
      updaterNavBtn.classList.add("has-update");
      updaterVerBadge.textContent = `NEW v${data.latestVersion}`;
      updaterBadge.textContent = `发现 v${data.latestVersion}`;
      updaterStatusText.textContent = `发现底层大版本 v${data.latestVersion}，覆盖安装将自动保留你的全部音乐源与歌单`;
      if (data.notes) {
        updaterNotesBox.textContent = data.notes;
        updaterNotesBox.classList.remove("hidden");
      }
      updaterActionBtn.textContent = "下载并安装";
      updaterActionBtn.disabled = false;
      updaterActionBtn.classList.remove("hidden");
      updaterCheckBtn.disabled = false;
      if (data.silentPush) {
        upbTitle.textContent = `发现新版本 v${data.latestVersion}`;
        upbSub.textContent = (data.notes || "点击立即下载并升级").split(/\r?\n/)[0].slice(0, 42);
        document.getElementById("upb-now-btn").textContent = "立即更新";
        pushBanner.classList.remove("hidden");
      }
    } else if (data.state === "downloading") {
      updaterPhase = "downloading";
      updaterBadge.textContent = `下载中 ${data.percent || 0}%`;
      updaterProgWrap.classList.remove("hidden");
      updaterProgBar.style.width = `${data.percent || 0}%`;
      updaterProgText.classList.remove("hidden");
      const speedTxt = data.speed > 0 ? ` · ${formatBytes(data.speed)}/s` : "";
      const sizeTxt = data.total ? `${formatBytes(data.received)} / ${formatBytes(data.total)}` : formatBytes(data.received);
      updaterProgText.textContent = `正在下载新版安装包：${data.percent || 0}% (${sizeTxt}${speedTxt})`;
      updaterActionBtn.disabled = true;
      updaterActionBtn.textContent = `下载中 ${data.percent || 0}%`;
      updaterActionBtn.classList.remove("hidden");
    } else if (data.state === "downloaded") {
      updaterPhase = "downloaded";
      updaterBadge.textContent = "校验通过";
      updaterProgWrap.classList.remove("hidden");
      updaterProgBar.style.width = "100%";
      updaterProgText.classList.remove("hidden");
      updaterProgText.textContent = "安装包已下载并通过完整性校验，点击下方按钮立即启动安装升级";
      updaterActionBtn.disabled = false;
      updaterActionBtn.textContent = "立即重启安装";
      updaterActionBtn.classList.remove("hidden");
      pushBanner.classList.add("hidden");
      showToast(`新版本 v${data.latestVersion} 已就绪，点击「立即重启安装」完成升级`);
    } else if (data.state === "error") {
      updaterBadge.textContent = "检测异常";
      updaterStatusText.textContent = `更新异常：${data.message || "网络请求失败"}`;
      updaterCheckBtn.disabled = false;
      updaterActionBtn.disabled = false;
    }
  };

  const openUpdaterModal = async () => {
    const info = await window.api.getUpdaterInfo();
    updaterCurVer.textContent = `v${info.version}`;
    updaterFeedInput.value = info.updateFeedUrl || "";
    updaterAutoToggle.checked = info.autoCheckUpdate !== false;
    if (state.adminUnlocked) {
      const mInfo = await window.api.getManagedStatus().catch(() => null);
      const mEl = document.getElementById("updater-managed-info");
      if (mEl && mInfo) {
        mEl.textContent = `云端加密托管引擎：${mInfo.ready ? `已就绪 (${mInfo.count} 条线路 · ${mInfo.sourcesVersion})` : "未就绪"}`;
      }
    }
    if (info.stagedOtaVersion) {
      applyUpdaterStatus({
        state: "ota-ready",
        currentVersion: info.version,
        latestVersion: info.stagedOtaVersion,
        notes: info.latestInfo?.notes || "",
      });
    } else if (info.downloadedInstallerPath) {
      applyUpdaterStatus({ state: "downloaded", currentVersion: info.version, latestVersion: info.latestInfo?.version || "" });
    }
    updaterModal.classList.remove("hidden");
  };

  updaterNavBtn.addEventListener("click", openUpdaterModal);
  const setCheckUpdBtn = document.getElementById("set-check-update-btn");
  if (setCheckUpdBtn) {
    setCheckUpdBtn.addEventListener("click", async () => {
      await openUpdaterModal();
      window.api.checkForUpdates("").catch(() => {});
    });
  }
  document.getElementById("updater-close").addEventListener("click", () => updaterModal.classList.add("hidden"));
  document.getElementById("upb-later-btn").addEventListener("click", () => pushBanner.classList.add("hidden"));
  document.getElementById("upb-now-btn").addEventListener("click", async () => {
    pushBanner.classList.add("hidden");
    if (updaterPhase === "ota-ready") {
      try {
        await window.api.otaApplyNow();
      } catch (err) {
        showToast(`应用热更新失败：${cleanError(err)}`);
      }
      return;
    }
    openUpdaterModal();
  });
  document.getElementById("updater-save-btn").addEventListener("click", async () => {
    try {
      await window.api.saveUpdaterConfig({
        updateFeedUrl: updaterFeedInput.value.trim(),
        autoCheckUpdate: updaterAutoToggle.checked,
      });
      showToast("已保存更新推送配置");
    } catch (err) {
      showToast(cleanError(err));
    }
  });
  updaterAutoToggle.addEventListener("change", async () => {
    const payload = { autoCheckUpdate: updaterAutoToggle.checked };
    if (state.adminUnlocked) {
      payload.updateFeedUrl = updaterFeedInput.value.trim();
    }
    await window.api.saveUpdaterConfig(payload);
    showToast(updaterAutoToggle.checked ? "已开启后台实时推送更新" : "已关闭后台自动检查");
  });
  updaterCheckBtn.addEventListener("click", async () => {
    const feed = state.adminUnlocked ? updaterFeedInput.value.trim() : "";
    if (state.adminUnlocked && feed) {
      await window.api.saveUpdaterConfig({
        updateFeedUrl: feed,
        autoCheckUpdate: updaterAutoToggle.checked,
      });
    }
    await window.api.checkForUpdates(feed);
  });
  updaterActionBtn.addEventListener("click", async () => {
    if (updaterPhase === "ota-ready") {
      try {
        await window.api.otaApplyNow();
      } catch (err) {
        showToast(`应用热更新失败：${cleanError(err)}`);
      }
      return;
    }
    if (updaterPhase === "downloaded") {
      try {
        await window.api.installUpdateNow();
      } catch (err) {
        showToast(`启动安装失败：${cleanError(err)}`);
      }
      return;
    }
    try {
      await window.api.downloadUpdate();
    } catch (err) {
      showToast(`下载失败：${cleanError(err)}`);
    }
  });
  window.api.onUpdaterStatus(applyUpdaterStatus);
  window.api.onOpenUpdaterModal(() => openUpdaterModal());
}

async function bootstrap() {
  bindEvents();
  initMediaSessionHandlers();
  const saved = await window.api.loadState();
  state.favorites = Array.isArray(saved.favorites) ? saved.favorites : [];
  state.playlists = Array.isArray(saved.playlists) ? saved.playlists : [];
  state.recent = Array.isArray(saved.recent) ? saved.recent : [];
  state.downloads = Array.isArray(saved.downloads) ? saved.downloads : [];
  state.localSongs = Array.isArray(saved.localSongs) ? saved.localSongs : [];
  state.searchHistory = Array.isArray(saved.searchHistory) ? saved.searchHistory : [];
  state.userComments = saved.userComments && typeof saved.userComments === "object" ? saved.userComments : {};
  state.likedCommentIds = new Set(Array.isArray(saved.likedCommentIds) ? saved.likedCommentIds : []);
  state.downloadDir = saved.downloadDir || "";
  state.auddToken = saved.auddToken || "";
  document.getElementById("rec-audd-token").value = state.auddToken;
  state.playMode = saved.playMode || "list";
  state.quality = saved.quality || "standard";
  state.volume = typeof saved.volume === "number" ? saved.volume : 0.85;
  state.playbackRate = Number(saved.playbackRate) || 1;
  state.crossfade = saved.crossfade !== false;
  state.autoResume = saved.autoResume !== false;
  state.closeToTray = Boolean(saved.closeToTray);

  // 同步设置页控件初始状态
  document.getElementById("set-crossfade-toggle").checked = state.crossfade;
  document.getElementById("set-autoresume-toggle").checked = state.autoResume;
  document.querySelectorAll("#set-close-group [data-close-tray]").forEach((el) => {
    el.classList.toggle("active", (el.dataset.closeTray === "1") === state.closeToTray);
  });

  // 恢复上次播放队列、曲目信息与进度（仅在开启「启动恢复上次进度」时生效）
  if (state.autoResume && Array.isArray(saved.lastQueue) && saved.lastQueue.length > 0) {
    state.queue = saved.lastQueue;
    const idx =
      typeof saved.lastIndex === "number" && saved.lastIndex >= 0 && saved.lastIndex < saved.lastQueue.length
        ? saved.lastIndex
        : 0;
    state.currentIndex = idx;
    const lastSong = state.queue[idx];
    if (lastSong) {
      state.currentSong = lastSong;
      state.pendingResumeTime = typeof saved.lastTime === "number" && saved.lastTime > 1 ? saved.lastTime : 0;
      document.getElementById("bar-title").textContent = lastSong.title || "未知歌曲";
      document.getElementById("bar-artist").textContent = `${lastSong.artist || "未知歌手"} · 点击播放继续上次进度`;
      document.getElementById("stage-title").textContent = lastSong.title || "未知歌曲";
      document.getElementById("stage-sub").textContent = lastSong.artist || "未知歌手";
      document.getElementById("time-cur").textContent = formatTime(state.pendingResumeTime);
      document.getElementById("time-tot").textContent = formatTime(lastSong.duration);
      if (lastSong.duration > 0 && state.pendingResumeTime > 0) {
        const pct = Math.min(99, (state.pendingResumeTime / lastSong.duration) * 100);
        document.getElementById("progress-slider").value = String(Math.round(pct * 10));
        document.getElementById("bar-progress-fill").style.width = `${pct.toFixed(2)}%`;
        document.getElementById("bar-progress-thumb").style.left = `${pct.toFixed(2)}%`;
      }
      setCoverImg(document.getElementById("bar-cover"), lastSong.artwork);
      setCoverImg(document.getElementById("stage-cover"), lastSong.artwork);
      document.getElementById("bar-fav-btn").classList.toggle("liked", isFavorite(lastSong));
      updateMediaSessionMeta(lastSong);
    }
  }

  audio.volume = state.volume;
  const volSliderEl = document.getElementById("volume-slider");
  volSliderEl.value = String(state.volume);
  volSliderEl.style.setProperty("--vol-pct", `${Math.round(state.volume * 100)}%`);
  syncQualityUI();
  updateModeIcon();

  applyTheme(saved.theme || "dark", false);
  applyStageStyle(saved.stageStyle || "fluid", false);
  applyEq(saved.eqPreset || "flat", false);
  applyPlaybackRate(state.playbackRate, false);

  renderPlaylistNav();
  renderQueueDrawer();
  updateBadges();
  await refreshPluginsAndSources();
  loadDailyRecommend(0);
  refreshAllTables(true);

  // 上报启动健康信号（确认应用内 OTA 热更新加载无白屏崩溃，锁定为已验证状态）
  window.api.otaMarkReady?.().catch(() => {});

  window.api
    .getUpdaterInfo()
    .then((info) => {
      if (info && info.version) {
        document.getElementById("updater-ver-badge").textContent = `v${info.version}`;
        document.getElementById("updater-cur-ver").textContent = `v${info.version}`;
        const setVerEl = document.getElementById("set-version-text");
        if (setVerEl) setVerEl.textContent = `当前版本 v${info.version} · 公益交流 QQ 群 554849242`;
      }
    })
    .catch(() => {});

  // 仅在播放中且全屏舞台或桌面/任务栏歌词处于开启态时按 100ms 精准同步，避免后台无意义空转
  const stageOverlayEl = document.getElementById("stage-overlay");
  const deskLrcBtn = document.getElementById("desktop-lyric-btn");
  const barLrcBtn = document.getElementById("taskbar-lyric-btn");
  setInterval(() => {
    if (audio.paused || !audio.duration) return;
    const needSync =
      (stageOverlayEl && !stageOverlayEl.classList.contains("hidden")) ||
      (deskLrcBtn && deskLrcBtn.classList.contains("active")) ||
      (barLrcBtn && barLrcBtn.classList.contains("active"));
    if (needSync) syncLyric(audio.currentTime);
  }, 100);
}

bootstrap();
