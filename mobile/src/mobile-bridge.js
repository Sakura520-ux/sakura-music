/* Sakura Android / Mobile 原生桥接与加密托管音源引擎
 * 在 Capacitor WebView 中提供与桌面端 Electron 100% 一致的 window.api 接口
 */
(function () {
  if (window.api) return; // 桌面 Electron 环境已注入，直接跳过

  const META = window.__SAKURA_MOBILE_META__ || { version: "1.0.0", defaultUpdateFeedUrl: "" };
  const STORAGE_STATE_KEY = "sakura_mobile_state_v1";
  const STORAGE_VAULT_KEY = "sakura_mobile_managed_vault_b64";
  const STORAGE_CUSTOM_PLUGINS_KEY = "sakura_mobile_custom_plugins_v1";

  const Cap = window.Capacitor || null;
  const CapHttp = Cap && Cap.Plugins ? Cap.Plugins.CapacitorHttp : null;
  const CapApp = Cap && Cap.Plugins ? Cap.Plugins.App : null;
  const CapFs = Cap && Cap.Plugins ? Cap.Plugins.Filesystem : null;
  const CapStatusBar = Cap && Cap.Plugins ? Cap.Plugins.StatusBar : null;
  const CapOta = Cap && Cap.Plugins ? Cap.Plugins.SakuraOTA : null;
  const CapMedia = Cap && Cap.Plugins ? Cap.Plugins.SakuraMedia : null;

  const mediaControlListeners = [];
  const overlayStateListeners = [];
  let lastNativeMediaKey = "";
  let nativeMediaTimer = null;
  let pendingMediaPayload = null;

  function flushNativeMediaUpdate() {
    nativeMediaTimer = null;
    if (!CapMedia || typeof CapMedia.updateMedia !== "function" || !pendingMediaPayload) return;
    const p = pendingMediaPayload;
    pendingMediaPayload = null;
    if (!p.title && !p.lyricLine) return;
    const key = `${p.title}|${p.artist}|${p.artwork}|${p.lyricLine}|${p.playing ? 1 : 0}|${p.duration}|${p.forcePos ? p.position : -1}|${p.rate}`;
    if (key === lastNativeMediaKey) return;
    lastNativeMediaKey = key;
    CapMedia.updateMedia(p).catch(() => {});
  }

  if (CapMedia && typeof CapMedia.addListener === "function") {
    CapMedia.addListener("mediaControl", (ev) => {
      const action = ev && ev.action ? String(ev.action) : "";
      if (!action) return;
      const value = ev && typeof ev.positionMs === "number" ? ev.positionMs : undefined;
      mediaControlListeners.forEach((cb) => {
        try { cb(action, value); } catch (_) {}
      });
    });
    CapMedia.addListener("lyricOverlayState", (ev) => {
      const opened = Boolean(ev && ev.opened);
      overlayStateListeners.forEach((cb) => {
        try { cb(opened); } catch (_) {}
      });
    });
  }

  let activeNativeVer = META.version || "1.0.0";
  let activeWebVer = META.version || "1.0.0";
  let stagedOtaVersion = "";
  let isMobileOtaStaging = false;

  async function syncNativeOtaInfo() {
    if (!CapOta || typeof CapOta.getInfo !== "function") return;
    try {
      const info = await CapOta.getInfo();
      if (info?.nativeVersion) activeNativeVer = String(info.nativeVersion).replace(/^v/i, "");
      if (info?.webVersion && compareVer(info.webVersion, activeWebVer) >= 0) {
        activeWebVer = String(info.webVersion).replace(/^v/i, "");
      }
    } catch (_) {}
  }

  async function sha256HexWeb(text) {
    if (typeof crypto === "undefined" || !crypto.subtle) return "";
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  document.documentElement.classList.add("is-mobile");

  // ==================== 基础工具：UTF-8 / Base64 / MD5 / HTML 解码 ====================
  const te = new TextEncoder();
  const td = new TextDecoder();

  function u8ToB64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function b64ToU8(b64) {
    const bin = atob(String(b64 || "").trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function decodeHtmlEntities(str) {
    const s = String(str || "");
    if (!s.includes("&")) return s;
    const el = document.createElement("textarea");
    el.innerHTML = s;
    return el.value;
  }

  function fixImg(url) {
    if (!url) return "";
    let u = String(url).trim();
    if (u.startsWith("//")) u = `https:${u}`;
    else if (u.startsWith("http://")) u = u.replace("http://", "https://");
    if (/music\.126\.net/i.test(u)) u = u.replace(/\?param=\d+y\d+/i, "");
    else if (/y\.gtimg\.cn\/music\/photo_new\//i.test(u)) u = u.replace(/T002R\d+x\d+M000/i, "T002R800x800M000");
    else if (/kuwo\.cn\/star\/albumcover\//i.test(u)) u = u.replace(/albumcover\/(120|240|300)\//i, "albumcover/500/");
    else if (u.includes("{size}")) u = u.replace(/\{size\}/g, "480");
    return u;
  }

  // IndexedDB 原画 4K 图片 / 动态视频壁纸持久化（支持几十 MB 4K 媒体零压缩直出）
  const WP_DB_NAME = "sakura_wp_store_v1";
  let currentWpObjectUrl = "";
  function openWpDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(WP_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("media")) {
          req.result.createObjectStore("media");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function saveWallpaperBlob(blob, type) {
    const db = await openWpDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").put({ blob, type }, "active");
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function loadWallpaperBlob() {
    try {
      const db = await openWpDb();
      return await new Promise((resolve) => {
        const tx = db.transaction("media", "readonly");
        const req = tx.objectStore("media").get("active");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }
  async function clearWallpaperBlob() {
    try {
      const db = await openWpDb();
      await new Promise((resolve) => {
        const tx = db.transaction("media", "readwrite");
        tx.objectStore("media").delete("active");
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (_) {}
    if (currentWpObjectUrl) {
      try { URL.revokeObjectURL(currentWpObjectUrl); } catch (_) {}
      currentWpObjectUrl = "";
    }
  }

  function formatIntervalStr(sec) {
    if (!sec || isNaN(sec)) return "03:30";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function withTimeout(promise, ms, label = "请求超时") {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // 标准纯 JS MD5（供 LX 音源脚本 lx.utils.crypto.md5 使用）
  function md5Hex(input) {
    const data = te.encode(String(input || ""));
    const words = [];
    for (let i = 0; i < data.length; i++) {
      words[i >> 2] |= data[i] << ((i % 4) << 3);
    }
    words[data.length >> 2] |= 0x80 << ((data.length % 4) << 3);
    const bitLen = data.length * 8;
    const totalWords = (((data.length + 8) >> 6) + 1) * 16;
    while (words.length < totalWords) words.push(0);
    words[totalWords - 2] = bitLen & 0xffffffff;
    words[totalWords - 1] = Math.floor(bitLen / 0x100000000);

    const s = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K = new Uint32Array(64);
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    for (let i = 0; i < words.length; i += 16) {
      let A = a0, B = b0, C = c0, D = d0;
      for (let j = 0; j < 64; j++) {
        let F, g;
        if (j < 16) { F = (B & C) | (~B & D); g = j; }
        else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
        else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * j) % 16; }
        const tmp = D;
        D = C;
        C = B;
        const sum = (A + F + K[j] + (words[i + g] >>> 0)) >>> 0;
        const rot = (sum << s[j]) | (sum >>> (32 - s[j]));
        B = (B + rot) >>> 0;
        A = tmp;
      }
      a0 = (a0 + A) >>> 0;
      b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0;
      d0 = (d0 + D) >>> 0;
    }

    const toHex = (n) => {
      let out = "";
      for (let i = 0; i < 4; i++) out += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
      return out;
    };
    return toHex(a0) + toHex(b0) + toHex(c0) + toHex(d0);
  }

  // ==================== AES-256-GCM 托管音源解密（与桌面 src/vault.js 100% 互通） ====================
  const KEY_SEED = ["Sakura", "Audio", "Core", "2026", "ManagedVault", "554849242"].join("::");
  let cachedCryptoKey = null;

  async function getVaultKey() {
    if (cachedCryptoKey) return cachedCryptoKey;
    const digest = await crypto.subtle.digest("SHA-256", te.encode(KEY_SEED));
    cachedCryptoKey = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    return cachedCryptoKey;
  }

  async function decryptVaultBytes(bytes) {
    if (!bytes || bytes.length < 32) return null;
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "SKV1") return null;
    try {
      const key = await getVaultKey();
      const iv = bytes.subarray(4, 16);
      const tag = bytes.subarray(16, 32);
      const cipher = bytes.subarray(32);
      // WebCrypto AES-GCM 密文格式为 [ciphertext][authTag]
      const combined = new Uint8Array(cipher.length + tag.length);
      combined.set(cipher, 0);
      combined.set(tag, cipher.length);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, combined);
      return JSON.parse(td.decode(plain));
    } catch (_) {
      return null;
    }
  }

  async function encryptVaultObj(obj) {
    const key = await getVaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = te.encode(JSON.stringify(obj));
    const enc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
    const cipherLen = enc.length - 16;
    const cipher = enc.subarray(0, cipherLen);
    const tag = enc.subarray(cipherLen);
    const out = new Uint8Array(4 + 12 + 16 + cipher.length);
    out.set([83, 75, 86, 49], 0); // "SKV1"
    out.set(iv, 4);
    out.set(tag, 16);
    out.set(cipher, 32);
    return out;
  }

  async function decryptStringFromBase64(b64) {
    try {
      const obj = await decryptVaultBytes(b64ToU8(b64));
      return obj && typeof obj.text === "string" ? obj.text : "";
    } catch (_) {
      return "";
    }
  }

  // ==================== Android 原生免跨域 HTTP 引擎 ====================
  async function nativeRequest(url, opts = {}) {
    const method = String(opts.method || "GET").toUpperCase();
    const headers = Object.assign(
      { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      opts.headers || {}
    );
    const timeout = Math.min(opts.timeout || 10000, 15000);
    let finalUrl = url;
    if (opts.params && typeof opts.params === "object") {
      const u = new URL(url);
      for (const [k, v] of Object.entries(opts.params)) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      }
      finalUrl = u.toString();
    }

    if (CapHttp && typeof CapHttp.request === "function") {
      const reqObj = {
        url: finalUrl,
        method,
        headers,
        connectTimeout: timeout,
        readTimeout: timeout,
      };
      if (opts.data !== undefined && method !== "GET" && method !== "HEAD") {
        reqObj.data = opts.data;
        if (typeof opts.data === "object" && !headers["content-type"] && !headers["Content-Type"]) {
          reqObj.headers["Content-Type"] = "application/json";
        }
      }
      if (opts.responseType) reqObj.responseType = opts.responseType;
      const r = await withTimeout(CapHttp.request(reqObj), timeout + 1500, "网络请求超时");
      return {
        status: r.status || 200,
        headers: r.headers || {},
        data: r.data,
      };
    }

    // 桌面浏览器调试兜底
    const init = { method, headers };
    if (opts.data !== undefined && method !== "GET" && method !== "HEAD") {
      init.body = typeof opts.data === "string" ? opts.data : JSON.stringify(opts.data);
    }
    const resp = await withTimeout(fetch(finalUrl, init), timeout, "网络请求超时");
    const ct = resp.headers.get("content-type") || "";
    const raw = ct.includes("json") ? await resp.json().catch(() => resp.text()) : await resp.text();
    const hdrObj = {};
    resp.headers.forEach((v, k) => { hdrObj[k.toLowerCase()] = v; });
    return { status: resp.status, headers: hdrObj, data: raw };
  }

  function parseJsonLoose(data) {
    if (data && typeof data === "object") return data;
    const s = String(data || "").trim();
    if (!s) return null;
    try {
      return JSON.parse(s);
    } catch (_) {
      try {
        return JSON.parse(s.replace(/^[^({[]*\(/, "").replace(/\)\s*;?\s*$/, ""));
      } catch (__) {
        return null;
      }
    }
  }

  // 音频可用性极速校验：拦截 163 outer 404 假链、QQ 30秒试听/404 与酷我 11 秒试听提示音
  async function probeAudioUrlValid(targetUrl, expectedDuration = 0) {
    if (!/^https?:\/\//i.test(targetUrl) || /\.html?(\?|$)/i.test(targetUrl)) return false;
    if (/music\.163\.com\/song\/media\/outer\/url/i.test(targetUrl)) return false;
    if (/\/RS02[0-9A-Za-z]+\.(mp3|m4a)/i.test(targetUrl)) return false;
    if (!/kuwo\.cn|sycdn\.kuwo|kwcdn|qqmusic\.qq\.com|tc\.qq\.com/i.test(targetUrl)) return true;
    try {
      const r = await nativeRequest(targetUrl, {
        method: "HEAD",
        timeout: 1400,
      });
      if (r.status < 200 || r.status >= 300) return false;
      const hdrs = {};
      for (const [k, v] of Object.entries(r.headers || {})) hdrs[k.toLowerCase()] = String(v);
      const ct = (hdrs["content-type"] || "").toLowerCase();
      if (ct.includes("text/html") || ct.includes("application/json") || ct.includes("text/plain")) return false;
      const totalBytes = Number(hdrs["content-length"] || 0);
      if (totalBytes > 0) {
        // 拦截酷我 11 秒试听提示音（约 181KB）与 QQ 30 秒残缺试听，绝不误杀正常曲目
        const dur = Number(expectedDuration) || 0;
        const minBytes = dur >= 90 ? 480000 : 210000;
        if (totalBytes < minBytes) return false;
      }
      return true;
    } catch (_) {
      return true; // HEAD 被部分 CDN 拒收时直接放行交由 <audio> 播放
    }
  }

  // ==================== 精准匹配、搜索、歌词、评论、歌单 ====================
  const QUALITY_MAP_TO_LX = { low: "128k", standard: "320k", high: "flac", super: "flac24bit" };

  function normStr(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[\s\-_.,，。！？!?:：()（）【】[\]《》'"/、]/g, "");
  }

  function artistMatches(targetArtist, candArtist) {
    const t = normStr(targetArtist);
    const c = normStr(candArtist);
    if (!t || !c) return false;
    if (t.includes(c) || c.includes(t)) return true;
    const tParts = String(targetArtist || "").split(/[\/,、&]/).map(normStr).filter(Boolean);
    const cParts = String(candArtist || "").split(/[\/,、&]/).map(normStr).filter(Boolean);
    return tParts.some((tp) => cParts.some((cp) => tp === cp || tp.includes(cp) || cp.includes(tp)));
  }

  function stripTitleParens(s) {
    return String(s || "")
      .replace(/[\(\[（【][^)\]）】]*[\)\]）】]/g, " ")
      .replace(/\s*[-–—]\s*(?:from|feat\.?|ft\.?|live|remix|dj|伴奏).*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function rankCandidates(song, candidates, limit = 3) {
    if (!Array.isArray(candidates) || !candidates.length) return [];
    const targetTitle = normStr(song.title);
    const targetMain = normStr(stripTitleParens(song.title)) || targetTitle;
    if (!targetTitle) return [];
    const hasArtist = Boolean(normStr(song.artist) && !/未知歌手|本地音频/.test(String(song.artist)));
    const targetDur = Number(song.duration) || 0;
    const scored = [];
    for (const c of candidates) {
      const cTitle = normStr(c.title);
      const cMain = normStr(stripTitleParens(c.title)) || cTitle;
      if (!cTitle) continue;
      if ((targetDur === 0 || targetDur >= 60) && c.duration > 0 && c.duration < 45) continue;
      const titleExact = cTitle === targetTitle || (targetMain.length >= 2 && cMain === targetMain);
      const titleSub =
        cTitle.includes(targetTitle) ||
        targetTitle.includes(cTitle) ||
        (targetMain.length >= 2 && (cMain.includes(targetMain) || targetMain.includes(cMain)));
      const artOk = hasArtist ? artistMatches(song.artist, c.artist) : true;
      const durDiff = targetDur > 0 && c.duration > 0 ? Math.abs(targetDur - c.duration) : 999;
      // 歌手名中英文/别名不一致时，若主标题完全一致且时长误差 <= 6 秒仍允许放行（避免海外热曲误杀）
      if (!artOk && !(titleExact && durDiff <= 6)) continue;
      let score = 0;
      if (cTitle === targetTitle) score += 110;
      else if (titleExact) score += 95;
      else if (artOk && titleSub) score += 55;
      else continue;
      if (hasArtist && artOk) {
        score += 60;
        const rawArt = String(c.artist || "");
        if (normStr(rawArt) === normStr(song.artist) && !/\.\s*($|\/)/.test(rawArt)) score += 25;
        else if (/\.\s*($|\/)/.test(rawArt)) score -= 45;
      }
      if (durDiff <= 3) score += 30;
      else if (durDiff <= 8) score += 15;
      else if (durDiff > 25 && durDiff < 900) score -= 20;
      const remixRe = /dj|伴奏|live|现场|翻唱|remix|治愈版|女生版|男生版|片段|铃声|加速|慢放|纯音乐|cover/i;
      if (!remixRe.test(String(song.title || "")) && remixRe.test(String(c.title || ""))) score -= 45;
      if (c.artwork) score += 5;
      scored.push({ c, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.c);
  }

  function pickBestCandidate(song, candidates) {
    return rankCandidates(song, candidates, 1)[0] || null;
  }

  async function searchForLxSource(sourceKey, query, page = 1) {
    const pageSize = 20;
    try {
      if (sourceKey === "tx") {
        const eps = [
          { url: "https://shc6.y.qq.com/soso/fcgi-bin/search_for_qq_cp", params: { w: query, p: page, n: pageSize, format: "json" } },
          { url: "https://c.y.qq.com/soso/fcgi-bin/client_search_cp", params: { w: query, p: page, n: pageSize, format: "json", cr: 1, new_json: 1 } },
        ];
        for (const ep of eps) {
          try {
            const res = parseJsonLoose((await nativeRequest(ep.url, { params: ep.params, headers: { referer: "https://y.qq.com/" } })).data);
            const list = res?.data?.song?.list || [];
            if (!list.length) continue;
            const total = res?.data?.song?.totalnum || 0;
            return {
              isEnd: total <= page * pageSize,
              data: list.map((s) => {
                const mid = s.mid || s.songmid || String(s.id || s.songid || "");
                const albMid = s.album?.mid || s.albummid || "";
                return {
                  id: mid,
                  songmid: mid,
                  title: decodeHtmlEntities(s.title || s.name || s.songname || ""),
                  artist: (s.singer || []).map((x) => decodeHtmlEntities(x.name || "")).join(" / "),
                  album: decodeHtmlEntities(s.album?.title || s.album?.name || s.albumname || ""),
                  artwork: albMid ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albMid}.jpg` : "",
                  duration: s.interval || 0,
                  lxSource: "tx",
                };
              }),
            };
          } catch (_) {}
        }
        return { isEnd: true, data: [] };
      }

      if (sourceKey === "wy") {
        const res = parseJsonLoose(
          (
            await nativeRequest("https://music.163.com/api/cloudsearch/pc", {
              params: { s: query, type: 1, offset: (page - 1) * pageSize, limit: pageSize },
              headers: { referer: "https://music.163.com/" },
            })
          ).data
        );
        const list = res?.result?.songs || [];
        return {
          isEnd: page * pageSize >= (res?.result?.songCount || 0),
          data: list.map((s) => ({
            id: String(s.id),
            songmid: String(s.id),
            title: s.name || "",
            artist: (s.ar || s.artists || []).map((a) => a.name).join(" / "),
            album: s.al?.name || s.album?.name || "",
            artwork: fixImg(s.al?.picUrl || ""),
            duration: Math.round((s.dt || s.duration || 0) / 1000),
            lxSource: "wy",
          })),
        };
      }

      if (sourceKey === "kw") {
        const raw = (
          await nativeRequest("http://search.kuwo.cn/r.s", {
            params: {
              client: "kt", all: query, pn: page - 1, rn: pageSize, uid: 794762570,
              ver: "kwplayer_ar_9.2.2.1", vipver: 1, ft: "music", cluster: 0,
              strategy: 2012, encoding: "utf8", rformat: "json", vermerge: 1, mobi: 1,
            },
          })
        ).data;
        const parsed = typeof raw === "string"
          ? parseJsonLoose(raw) || (() => {
              try {
                // 安全替换酷我单引号 JSON，防止歌名里带 Don't / It's 等英文撇号把 JSON 炸坏
                return JSON.parse(raw.replace(/([{,]\s*)'([^']+)'\s*:/g, '$1"$2":').replace(/:\s*'((?:\\'|[^'])*)'(?=\s*[,}\]])/g, (_, v) => `:${JSON.stringify(v)}`));
              } catch (_) {
                return JSON.parse(raw.replace(/'/g, '"'));
              }
            })()
          : raw;
        const list = parsed?.abslist || [];
        return {
          isEnd: list.length < pageSize,
          data: list.map((s) => {
            const rid = String(s.MUSICRID || "").replace(/^MUSIC_/, "");
            return {
              id: rid,
              songmid: rid,
              title: decodeHtmlEntities(s.SONGNAME || s.NAME || ""),
              artist: decodeHtmlEntities(s.ARTIST || ""),
              album: decodeHtmlEntities(s.ALBUM || ""),
              artwork: s.web_albumpic_short
                ? `https://img4.kuwo.cn/star/albumcover/${s.web_albumpic_short.replace(/^120\//, "500/")}`
                : "",
              duration: Number(s.DURATION) || 0,
              lxSource: "kw",
            };
          }),
        };
      }

      if (sourceKey === "kg") {
        const res = parseJsonLoose(
          (
            await nativeRequest("http://mobilecdn.kugou.com/api/v3/search/song", {
              params: { format: "json", keyword: query, page, pagesize: pageSize, showtype: 1 },
            })
          ).data
        );
        const list = res?.data?.info || [];
        return {
          isEnd: page * pageSize >= (res?.data?.total || 0),
          data: list.map((s) => ({
            id: s.hash, hash: s.hash, songmid: s.hash,
            title: s.songname || "", artist: s.singername || "",
            album: s.album_name || "", artwork: "", duration: s.duration || 0, lxSource: "kg",
          })),
        };
      }
    } catch (_) {}
    return { isEnd: true, data: [] };
  }

  // ==================== 移动端加密托管音源沙盒 ====================
  const managedInstances = [];
  let managedSourcesVersion = "";
  const mediaUrlCache = new Map();
  const inFlightResolveMap = new Map();
  const routeHealthMap = new Map(); // 线路健康度与响应耗时跟踪，自动优先最快可用线路
  const commentIdCache = new Map();

  function getRouteScore(instId, sk) {
    const rec = routeHealthMap.get(`${instId}:${sk}`);
    if (!rec) return 500;
    if (rec.coolUntil > Date.now()) return 999999;
    return rec.emaMs || 500;
  }
  function markRouteOk(instId, sk, ms) {
    const k = `${instId}:${sk}`;
    const prev = routeHealthMap.get(k);
    const ema = prev && prev.emaMs ? Math.round(prev.emaMs * 0.6 + ms * 0.4) : ms;
    routeHealthMap.set(k, { emaMs: Math.max(80, ema), fails: 0, coolUntil: 0 });
  }
  function markRouteFail(instId, sk) {
    const k = `${instId}:${sk}`;
    const prev = routeHealthMap.get(k) || { emaMs: 1200, fails: 0, coolUntil: 0 };
    const fails = prev.fails + 1;
    routeHealthMap.set(k, {
      emaMs: Math.min(8000, (prev.emaMs || 1200) + 600),
      fails,
      coolUntil: fails >= 2 ? Date.now() + 90 * 1000 : 0,
    });
  }

  async function mountLxCode(id, publicName, code) {
    let requestHandler = null;
    let initResult = null;
    let resolveInit;
    const initPromise = new Promise((r) => { resolveInit = r; });

    const lx = {
      EVENT_NAMES: { request: "request", inited: "inited", updateAlert: "updateAlert" },
      env: "mobile",
      version: "2.0.0",
      currentScriptInfo: { name: publicName, version: "1.0.0", author: "Sakura", description: "" },
      request: (url, options = {}, callback) => {
        const method = (options.method || "GET").toUpperCase();
        const timeout = Math.min(options.timeout || 5000, 6000);
        nativeRequest(url, {
          method,
          headers: options.headers || {},
          data: options.body || options.form || options.formData,
          timeout,
        })
          .then((res) => {
            const respObj = { statusCode: res.status, statusMessage: "", headers: res.headers, body: res.data };
            callback(null, respObj, res.data);
          })
          .catch((err) => callback(err, null, null));
      },
      on: (eventName, handler) => { if (eventName === "request") requestHandler = handler; },
      send: (eventName, data) => { if (eventName === "inited") { initResult = data; resolveInit(data); } },
      utils: {
        crypto: {
          md5: (str) => md5Hex(str),
          randomBytes: (size) => crypto.getRandomValues(new Uint8Array(size)),
        },
        buffer: {
          from: (v, enc) => (enc === "base64" ? b64ToU8(v) : te.encode(String(v || ""))),
          bufToString: (buf, fmt) => (fmt === "base64" ? u8ToB64(new Uint8Array(buf)) : td.decode(new Uint8Array(buf))),
        },
      },
    };

    const fakeGlobal = { lx, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, console };
    const fn = new Function("lx", "globalThis", "window", code);
    fn(lx, fakeGlobal, fakeGlobal);
    await Promise.race([initPromise, new Promise((r) => setTimeout(r, 900))]);
    const sources = initResult?.sources || {};
    const sourceKeys = Object.keys(sources);
    if (!requestHandler || !sourceKeys.length) throw new Error("托管音源初始化失败");
    return { id, publicName, managed: true, requestHandler, sources, sourceKeys };
  }

  async function mountVaultPayload(payload) {
    if (!payload || !Array.isArray(payload.sources) || !payload.sources.length) return 0;
    managedInstances.length = 0;
    // 全部托管音源并发挂载，冷启动解析速度提升 3 倍
    const tasks = payload.sources.map(async (s, i) => {
      const code = s.code || (s.enc ? await decryptStringFromBase64(s.enc) : "");
      if (!code) return null;
      const idx = i + 1;
      try {
        return await mountLxCode(s.id || `managed_m_${idx}`, idx === 1 ? "Sakura 云音" : `Sakura 线路 ${idx}`, code);
      } catch (_) {
        return null;
      }
    });
    const mounted = (await Promise.all(tasks)).filter(Boolean);
    managedInstances.push(...mounted);
    managedSourcesVersion = String(payload.sourcesVersion || "");
    mediaUrlCache.clear();
    routeHealthMap.clear();
    return managedInstances.length;
  }

  let initPromise = null;
  function ensureManagedReady() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const candidates = [];
      const pushIfValid = async (bytes, priority) => {
        if (!bytes || bytes.length < 32) return;
        const payload = await decryptVaultBytes(bytes);
        if (payload && Array.isArray(payload.sources) && payload.sources.length) {
          const ts = Date.parse(payload.updatedAt || "") || 0;
          candidates.push({ payload, ts, priority });
        }
      };
      // 1. 优先检测 OTA 热更带入的最新加密音源包 ./core-audio.b64
      try {
        const b64Resp = await fetch("./core-audio.b64");
        if (b64Resp.ok) {
          const txt = (await b64Resp.text()).trim();
          if (txt && !txt.startsWith("<")) await pushIfValid(b64ToU8(txt), 3);
        }
      } catch (_) {}
      // 2. 检测远端热推送本地缓存
      try {
        const cachedB64 = localStorage.getItem(STORAGE_VAULT_KEY);
        if (cachedB64) await pushIfValid(b64ToU8(cachedB64), 2);
      } catch (_) {}
      // 3. 检测安装包内置加密 core-audio.bin
      try {
        const resp = await fetch("./core-audio.bin");
        if (resp.ok) await pushIfValid(new Uint8Array(await resp.arrayBuffer()), 1);
      } catch (_) {}

      candidates.sort((a, b) => (b.ts - a.ts) || (b.priority - a.priority));
      for (const c of candidates) {
        if ((await mountVaultPayload(c.payload)) > 0) return;
      }
    })();
    return initPromise;
  }

  async function invokeLx(inst, lxSource, song, quality) {
    const supported = inst.sources[lxSource]?.qualitys || ["128k", "320k"];
    const desired = QUALITY_MAP_TO_LX[quality] || "320k";
    // 完整音质降级链，确保选了无损/Hi-Res 时仍能兜底 320k 与 128k，绝不漏播！
    const order = [desired, "320k", "128k"].filter((q, i, a) => a.indexOf(q) === i && supported.includes(q));
    if (!order.length) order.push(supported[0] || "128k");
    const songId = song.songmid || song.hash || song.id;
    const tryOneQuality = async (q) => {
      const t0 = Date.now();
      const url = await withTimeout(
        Promise.resolve(
          inst.requestHandler({
            action: "musicUrl",
            source: lxSource,
            info: {
              type: q,
              musicInfo: {
                id: song.id || songId, songmid: songId, songId, hash: song.hash || songId,
                copyrightId: song.copyrightId || songId, rid: song.id || songId, source: lxSource,
                name: song.title || "", singer: song.artist || "", albumName: song.album || "",
                interval: formatIntervalStr(song.duration),
                meta: { songId, albumName: song.album || "", hash: song.hash || songId },
              },
            },
          })
        ),
        5500,
        "音源响应超时"
      );
      if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new Error("未返回有效地址");
      if (!(await probeAudioUrlValid(url, song.duration || 0))) throw new Error("音频地址无效或为试听版");
      markRouteOk(inst.id, lxSource, Date.now() - t0);
      return { url, usedSource: "Sakura 高解析", usedPluginId: inst.id, switchedTo: "" };
    };
    let lastErr = null;
    for (const q of order) {
      try {
        return await tryOneQuality(q);
      } catch (e) {
        lastErr = e;
      }
    }
    markRouteFail(inst.id, lxSource);
    throw lastErr || new Error("解析失败");
  }

  function raceFirstWin(tasks) {
    if (!tasks.length) return Promise.resolve(null);
    return new Promise((resolve) => {
      let pending = tasks.length;
      let done = false;
      tasks.forEach((fn) => {
        Promise.resolve()
          .then(fn)
          .then((res) => {
            if (!done && res && res.url) {
              done = true;
              resolve(res);
            } else if (--pending === 0 && !done) {
              resolve(null);
            }
          })
          .catch(() => {
            if (--pending === 0 && !done) resolve(null);
          });
      });
    });
  }

  async function resolveMediaUrl(song, quality = "standard", opts = {}) {
    // 已离线下载到本地私有目录的曲目直接转本地文件流 0ms 离线秒播
    if (song && song.localPath && CapFs && typeof CapFs.getUri === "function") {
      try {
        const uriRes = await CapFs.getUri({ path: song.localPath, directory: "DATA" });
        const rawUri = uriRes?.uri || "";
        const webUrl = rawUri && Cap && typeof Cap.convertFileSrc === "function" ? Cap.convertFileSrc(rawUri) : rawUri;
        if (webUrl) {
          return { url: webUrl, usedSource: "已下载", usedPluginId: "", switchedTo: "" };
        }
      } catch (_) {}
    }
    await ensureManagedReady();
    if (!managedInstances.length) throw new Error("云端音源正在初始化，请稍候重试");
    const ck = `${song._lxSource || ""}::${song.id || song.songmid}::${song.title}::${quality}`;
    if (!opts.skipCache) {
      const hit = mediaUrlCache.get(ck);
      if (hit && hit.exp > Date.now()) return hit.res;
      // 复用正在进行的预热/解析 Promise，避免重复请求浪费带宽
      if (inFlightResolveMap.has(ck)) return inFlightResolveMap.get(ck);
    }

    const work = (async () => {
      const originSk = song._lxSource || song.lxSource || "";
      const saveCache = (res) => {
        mediaUrlCache.set(ck, { res, exp: Date.now() + 12 * 60 * 1000 });
        return res;
      };

      const runOriginWave = () => {
        if (!originSk) return Promise.resolve(null);
        const insts = managedInstances
          .filter((inst) => inst.sourceKeys.includes(originSk))
          .sort((a, b) => getRouteScore(a.id, originSk) - getRouteScore(b.id, originSk));
        if (!insts.length) return Promise.resolve(null);
        return raceFirstWin(insts.map((inst) => () => invokeLx(inst, originSk, song, quality)));
      };

      const runCrossPlatformWave = () => {
        const cleanTitle = stripTitleParens(song.title) || song.title;
        const firstArtist = String(song.artist || "").split(/[\/,、&]/)[0].trim();
        const q = firstArtist && !/未知歌手|本地音频/.test(firstArtist) ? `${cleanTitle} ${firstArtist}` : cleanTitle;
        const others = ["kw", "wy", "tx", "kg"].filter((k) => k !== originSk);
        const tasks = others.map((sk) => async () => {
          const insts = managedInstances
            .filter((i) => i.sourceKeys.includes(sk))
            .sort((a, b) => getRouteScore(a.id, sk) - getRouteScore(b.id, sk));
          if (!insts.length) throw new Error("no inst");
          let sRes = await searchForLxSource(sk, q, 1);
          let topCands = rankCandidates(song, sRes.data || [], 2);
          // 若带歌手搜无匹配（常见于中英文别名差异或超长副标题），用纯净主标题补搜一次
          if (!topCands.length && cleanTitle && cleanTitle !== q) {
            sRes = await searchForLxSource(sk, cleanTitle, 1);
            topCands = rankCandidates(song, sRes.data || [], 2);
          }
          if (!topCands.length) throw new Error("no match");
          for (const cand of topCands) {
            const hit = await raceFirstWin(insts.map((inst) => () => invokeLx(inst, sk, cand, quality)));
            if (hit) return hit;
          }
          throw new Error("no url");
        });
        return raceFirstWin(tasks);
      };

      // 阶梯抢跑竞速：原平台先享 750ms 独跑窗口；若 750ms 未出链不等其超时，立刻全网跨平台并发抢跑！
      if (!originSk) {
        const hitAll = await runCrossPlatformWave();
        if (hitAll) return saveCache(hitAll);
        throw new Error("暂未能解析该曲目，请尝试切换下一首");
      }

      const originPromise = runOriginWave();
      const fastHit = await Promise.race([
        originPromise.then((res) => ({ kind: "origin", res })),
        new Promise((r) => setTimeout(() => r({ kind: "stagger" }), 750)),
      ]);
      if (fastHit.kind === "origin" && fastHit.res) return saveCache(fastHit.res);

      // 750ms 内未拿到结果或原平台已空返回：原平台继续与跨平台全网并发竞速，谁先到谁瞬间起播！
      const crossPromise = runCrossPlatformWave();
      const winner = await raceFirstWin([
        () => originPromise,
        () => crossPromise,
      ]);
      if (winner) return saveCache(winner);
      throw new Error("暂未能解析该曲目，请尝试切换下一首");
    })();

    inFlightResolveMap.set(ck, work);
    try {
      return await work;
    } finally {
      if (inFlightResolveMap.get(ck) === work) inFlightResolveMap.delete(ck);
    }
  }

  // ==================== 状态读写 & 实时推送更新（支持 APK 升级 + 加密音源热推送） ====================
  function defaultState() {
    return {
      favorites: [], playlists: [], recent: [], downloads: [], localSongs: [], searchHistory: [],
      downloadDir: "手机存储 / Documents / Sakura", volume: 0.9, playMode: "list", quality: "standard",
      theme: "dark", stageStyle: "modern", eqPreset: "flat", auddToken: "",
      updateFeedUrl: META.defaultUpdateFeedUrl || "", autoCheckUpdate: true,
      userComments: {}, likedCommentIds: [], lastQueue: [], lastIndex: -1, lastTime: 0,
    };
  }

  function loadStateLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_STATE_KEY);
      if (raw) return Object.assign(defaultState(), JSON.parse(raw));
    } catch (_) {}
    return defaultState();
  }

  function saveStateLocal(patch) {
    const next = Object.assign(loadStateLocal(), patch || {});
    try {
      localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(next));
    } catch (_) {}
    return next;
  }

  const listeners = {
    updaterStatus: [],
    managedUpdated: [],
    replaceProgress: [],
    downloadProgress: [],
  };
  const emit = (k, d) => (listeners[k] || []).forEach((fn) => { try { fn(d); } catch (_) {} });

  function compareVer(a, b) {
    const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return 1;
      if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
  }

  let latestUpdateInfo = null;
  let lastPushedVer = "";

  async function syncRemoteSourcesMobile(remoteSources, sourcesVersion) {
    if (!Array.isArray(remoteSources) || !remoteSources.length) return false;
    if (sourcesVersion && sourcesVersion === managedSourcesVersion && managedInstances.length > 0) return false;
    const resolved = [];
    for (let i = 0; i < remoteSources.length; i++) {
      const s = remoteSources[i];
      if (!s) continue;
      try {
        let code = "";
        if (s.enc) code = await decryptStringFromBase64(s.enc);
        else if (s.code) code = String(s.code);
        else if (s.url) {
          const r = await nativeRequest(s.url, { timeout: 15000 });
          code = typeof r.data === "string" ? r.data : JSON.stringify(r.data);
        }
        if (code && code.length > 80) resolved.push({ id: s.id || `managed_cloud_${i + 1}`, code });
      } catch (_) {}
    }
    if (!resolved.length) return false;
    const payload = { sourcesVersion: sourcesVersion || `remote-${Date.now()}`, sources: resolved };
    const cnt = await mountVaultPayload(payload);
    if (cnt > 0) {
      const bin = await encryptVaultObj(payload);
      localStorage.setItem(STORAGE_VAULT_KEY, u8ToB64(bin));
      emit("managedUpdated", { updated: true, count: cnt, sourcesVersion: payload.sourcesVersion });
      return true;
    }
    return false;
  }

  const MOBILE_CDN_HOSTS = [
    "https://jsdelivr.b-cdn.net",
    "https://testingcf.jsdelivr.net",
    "https://gcore.jsdelivr.net",
    "https://cdn.jsdelivr.net",
    "https://fastly.jsdelivr.net",
  ];

  function buildMobileMirrorUrls(rawUrl, owner = "", repo = "", otaFileName = "", extraPrimary = []) {
    const out = [];
    const add = (u) => { if (u && !out.includes(u)) out.push(u); };
    for (const u of extraPrimary || []) add(u);
    if (owner && repo && otaFileName) {
      for (const h of MOBILE_CDN_HOSTS) {
        add(`${h}/gh/${owner}/${repo}@ota-dist/${otaFileName}`);
      }
    }
    if (/^https?:\/\/github\.com\//i.test(rawUrl)) {
      add(rawUrl);
      add(`https://ghfast.top/${rawUrl}`);
      add(`https://gh-proxy.com/${rawUrl}`);
    } else {
      add(rawUrl);
    }
    return out;
  }

  async function stageMobileOta(otaInfo) {
    if (!CapOta || typeof CapOta.stageBundle !== "function" || !otaInfo?.mobile?.url || isMobileOtaStaging) return false;
    isMobileOtaStaging = true;
    try {
      const ghMatch = String(otaInfo.mobile.url).match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
      const extraCdn = Array.isArray(otaInfo.mobile.cdnUrls) ? otaInfo.mobile.cdnUrls : [];
      const urls = buildMobileMirrorUrls(
        otaInfo.mobile.url,
        ghMatch ? ghMatch[1] : "",
        ghMatch ? ghMatch[2] : "",
        "ota-mobile.json",
        extraCdn
      );
      let bundle = null;
      let lastErr = null;
      for (const u of urls) {
        try {
          const resp = await nativeRequest(u, { timeout: 15000, responseType: "text" });
          if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
          const isRawString = typeof resp.data === "string";
          const parsed = isRawString ? JSON.parse(resp.data) : resp.data;
          if (!parsed || parsed.platform !== "mobile" || !parsed.files || !parsed.files["index.html"] || !parsed.files["app.js"]) {
            throw new Error("移动端热更新包结构异常");
          }
          // 若拿到原始文本则优先比对整包 SHA-256；若 CapacitorHttp 自动反序列化导致键顺序变化，则按文件逐一核对 fileHashes，零误报且防篡改
          if (isRawString && otaInfo.mobile.sha256) {
            const actual = await sha256HexWeb(resp.data);
            if (actual && actual !== String(otaInfo.mobile.sha256).toLowerCase()) {
              throw new Error("热更新包整包校验失败");
            }
          } else if (parsed.fileHashes && typeof parsed.fileHashes === "object") {
            for (const [fname, expectedHash] of Object.entries(parsed.fileHashes)) {
              if (!expectedHash || typeof parsed.files[fname] !== "string") continue;
              const fh = await sha256HexWeb(parsed.files[fname]);
              if (fh && fh !== String(expectedHash).toLowerCase()) {
                throw new Error(`热更新文件 ${fname} 校验失败`);
              }
            }
          }
          bundle = parsed;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!bundle) throw lastErr || new Error("下载移动端热更新包失败");
      const targetVer = String(otaInfo.webVersion || bundle.webVersion || "").replace(/^v/i, "");
      await CapOta.stageBundle({ webVersion: targetVer, files: bundle.files });
      stagedOtaVersion = targetVer;
      return true;
    } finally {
      isMobileOtaStaging = false;
    }
  }

  async function checkMobileUpdate(feedOverride = "", silent = false) {
    await syncNativeOtaInfo();
    const effectiveVer = compareVer(activeWebVer, activeNativeVer) > 0 ? activeWebVer : activeNativeVer;
    const st = loadStateLocal();
    const feed = String(feedOverride || st.updateFeedUrl || META.defaultUpdateFeedUrl || "").trim();
    if (!feed) {
      const r = { state: "unconfigured", hasUpdate: false, currentVersion: effectiveVer, message: "当前版本已就绪" };
      if (!silent) emit("updaterStatus", r);
      return r;
    }
    if (!silent) emit("updaterStatus", { state: "checking", currentVersion: effectiveVer, message: "正在检查新版本..." });
    try {
      let manifest = null;
      const gh = feed.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
      const gitee = feed.match(/^https?:\/\/gitee\.com\/([^/\s]+)\/([^/\s#?]+)/i);
      if (gh) {
        const owner = gh[1];
        const repo = gh[2].replace(/\.git$/i, "");
        const relJson = `https://github.com/${owner}/${repo}/releases/latest/download/update.json`;
        const ts = Date.now();
        // 1. 尝试读 jsDelivr 版本索引（国内部分网络可能慢，仅 3.5 秒超时不阻塞）
        let latestTagVer = "";
        try {
          const pkgRes = await nativeRequest(`https://data.jsdelivr.com/v1/packages/gh/${owner}/${repo}`, { timeout: 3500 });
          const pkgMeta = parseJsonLoose(pkgRes.data);
          const vers = Array.isArray(pkgMeta?.versions) ? pkgMeta.versions.map((x) => String(x?.version || "")).filter(Boolean) : [];
          if (vers.length) {
            vers.sort((a, b) => compareVer(b, a));
            latestTagVer = String(vers[0]).replace(/^v/i, "");
          }
        } catch (_) {}

        // 2. 国内免 VPN 零缓存顺位版本探针：直接走商业 CDN 探测不可变 @ota-vX.Y.Z（彻底绕过 data.jsdelivr.com 被墙与 @ota-dist 边缘旧缓存！）
        const genProbeVers = (baseVer) => {
          const p = String(baseVer || "1.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
          const maj = p[0] || 1, min = p[1] || 0, pat = p[2] || 0;
          return [
            `${maj}.${min}.${pat + 1}`,
            `${maj}.${min}.${pat + 2}`,
            `${maj}.${min}.${pat + 3}`,
            `${maj}.${min + 1}.0`,
          ];
        };
        const fetchImmutableVer = async (verStr) => {
          const hosts = MOBILE_CDN_HOSTS.slice(0, 3);
          return await new Promise((resolve) => {
            let left = hosts.length;
            let settled = false;
            hosts.forEach((h) => {
              nativeRequest(`${h}/gh/${owner}/${repo}@ota-v${verStr}/update.json`, { timeout: 5000 })
                .then((r) => {
                  if (settled || r.status < 200 || r.status >= 300) return;
                  const uj = parseJsonLoose(r.data);
                  if (uj && (uj.version || uj.ota)) {
                    settled = true;
                    resolve(uj);
                  }
                })
                .catch(() => {})
                .finally(() => {
                  if (--left === 0 && !settled) resolve(null);
                });
            });
          });
        };

        const probeSeeds = new Set(genProbeVers(effectiveVer));
        if (latestTagVer && compareVer(latestTagVer, effectiveVer) > 0) probeSeeds.add(latestTagVer);
        const probeHits = (await Promise.all([...probeSeeds].map((v) => fetchImmutableVer(v)))).filter(Boolean);
        let bestUj = null;
        if (probeHits.length) {
          probeHits.sort((a, b) => compareVer(b.version, a.version));
          bestUj = probeHits[0];
          // 若跨多版本升级，顺延继续向前探查直到无更新版本
          for (let step = 0; step < 3 && bestUj?.version; step++) {
            const nextSeeds = genProbeVers(bestUj.version).filter((v) => !probeSeeds.has(v));
            nextSeeds.forEach((v) => probeSeeds.add(v));
            const more = (await Promise.all(nextSeeds.map((v) => fetchImmutableVer(v)))).filter(Boolean);
            if (!more.length) break;
            more.sort((a, b) => compareVer(b.version, a.version));
            if (compareVer(more[0].version, bestUj.version) > 0) bestUj = more[0];
            else break;
          }
        }

        // 3. 若顺位探针未发现新版，再兜底并发查询 @ota-dist 与 GitHub Release 直链
        if (!bestUj) {
          const candidates = [
            ...(latestTagVer ? MOBILE_CDN_HOSTS.map((h) => `${h}/gh/${owner}/${repo}@ota-v${latestTagVer}/update.json`) : []),
            ...MOBILE_CDN_HOSTS.map((h) => `${h}/gh/${owner}/${repo}@ota-dist/update.json?_t=${ts}`),
            `${relJson}?_t=${ts}`,
          ];
          const hits = [];
          bestUj = await new Promise((resolve) => {
            let pending = candidates.length;
            let done = false;
            let settleTimer = null;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(settleTimer);
              if (!hits.length) return resolve(null);
              hits.sort((a, b) => compareVer(b.version, a.version));
              resolve(hits[0]);
            };
            candidates.forEach((u) => {
              nativeRequest(u, { timeout: 8000 })
                .then((r) => {
                  if (r.status < 200 || r.status >= 300) return;
                  const uj = parseJsonLoose(r.data);
                  if (uj && (uj.version || uj.ota)) {
                    hits.push(uj);
                    if (latestTagVer && compareVer(uj.version, latestTagVer) >= 0) {
                      finish();
                    } else if (!settleTimer) {
                      settleTimer = setTimeout(finish, 1800);
                    }
                  }
                })
                .catch(() => {})
                .finally(() => {
                  if (--pending === 0) finish();
                });
            });
          });
        }

        if (bestUj) {
          if (bestUj?.sources?.length) await syncRemoteSourcesMobile(bestUj.sources, bestUj.sourcesVersion || bestUj.version);
          const tagVer = String(bestUj.version || "0.0.0").replace(/^v/i, "");
          manifest = {
            version: tagVer,
            notes: String(bestUj.notes || "新版本优化与问题修复").trim(),
            downloadUrl: bestUj.androidDownloadUrl || "",
            cnDownloadUrl: bestUj.cnAndroidDownloadUrl || "",
            cdnUrls: Array.isArray(bestUj.androidCdnUrls) ? bestUj.androidCdnUrls : [],
            sha256: String(bestUj.androidSha256 || "").trim().toLowerCase(),
            size: Number(bestUj.androidSize || 0),
            ota: bestUj.ota || null,
          };
        } else {
          // 镜像全超时才兜底 GitHub API
          const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
          const res = parseJsonLoose((await nativeRequest(apiUrl, { timeout: 10000 })).data);
          const assets = Array.isArray(res?.assets) ? res.assets : [];
          const apk = assets.find((a) => /^Sakura-\d.*\.apk$/i.test(a.name || "")) || assets.find((a) => /\.apk$/i.test(a.name || ""));
          const otaMobileAsset = assets.find((a) => /^ota-mobile\.json$/i.test(a.name || ""));
          const tagVer = String(res?.tag_name || "0.0.0").replace(/^v/i, "");
          manifest = {
            version: tagVer,
            notes: String(res?.body || "新版本优化与问题修复").trim(),
            downloadUrl: apk?.browser_download_url || "",
            size: Number(apk?.size || 0),
            ota: otaMobileAsset?.browser_download_url ? {
              webVersion: tagVer,
              minNativeVersion: "1.0.3",
              mobile: { url: otaMobileAsset.browser_download_url, sha256: "", size: Number(otaMobileAsset.size) || 0 },
            } : null,
          };
        }
      } else if (gitee) {
        const apiUrl = `https://gitee.com/api/v5/repos/${gitee[1]}/${gitee[2].replace(/\.git$/i, "")}/releases/latest`;
        const res = parseJsonLoose((await nativeRequest(apiUrl, { timeout: 12000 })).data);
        const assets = Array.isArray(res?.assets) ? res.assets : [];
        const apk = assets.find((a) => /^Sakura-\d.*\.apk$/i.test(a.name || "")) || assets.find((a) => /\.apk$/i.test(a.name || ""));
        manifest = {
          version: String(res?.tag_name || "0.0.0").replace(/^v/i, ""),
          notes: String(res?.body || "新版本优化与问题修复").trim(),
          downloadUrl: apk?.browser_download_url || "",
          size: Number(apk?.size || 0),
          ota: null,
        };
      } else {
        const sep = feed.includes("?") ? "&" : "?";
        const obj = parseJsonLoose((await nativeRequest(`${feed}${sep}_t=${Date.now()}`, { timeout: 12000 })).data);
        if (obj?.sources?.length) {
          const mapped = obj.sources.map((s) => (s?.url ? Object.assign({}, s, { url: new URL(s.url, feed).toString() }) : s));
          await syncRemoteSourcesMobile(mapped, obj.sourcesVersion || obj.version);
        }
        const rawApk = obj?.androidDownloadUrl || obj?.apkUrl || "";
        manifest = {
          version: String(obj?.version || "0.0.0").replace(/^v/i, ""),
          notes: String(obj?.notes || "新版本已发布").trim(),
          downloadUrl: rawApk ? new URL(rawApk, feed).toString() : "",
          size: Number(obj?.androidSize || 0),
          ota: obj?.ota || null,
        };
      }

      latestUpdateInfo = manifest;

      // 优先走应用内 ~150KB 秒级热更新（免重新下载安装 APK！）
      const ota = manifest.ota;
      const otaVer = String(ota?.webVersion || "").replace(/^v/i, "");
      const minNat = String(ota?.mobile?.minNativeVersion || ota?.minNativeVersion || "1.0.3").replace(/^v/i, "");
      const canUseOta =
        CapOta &&
        ota?.mobile?.url &&
        otaVer &&
        compareVer(otaVer, effectiveVer) > 0 &&
        compareVer(activeNativeVer, minNat) >= 0;

      if (canUseOta) {
        if (stagedOtaVersion !== otaVer) {
          if (!silent) emit("updaterStatus", { state: "checking", currentVersion: effectiveVer, message: `发现新版本 v${otaVer}，正在后台静默同步热更新...` });
          try {
            await stageMobileOta(ota);
          } catch (_) {}
        }
        if (stagedOtaVersion === otaVer) {
          const isFirst = lastPushedVer !== `ota:${otaVer}`;
          lastPushedVer = `ota:${otaVer}`;
          const otaPayload = {
            state: "ota-ready", hasUpdate: true, isOta: true, silentPush: Boolean(silent && isFirst),
            currentVersion: effectiveVer, latestVersion: otaVer, notes: manifest.notes,
          };
          if (!silent || isFirst) emit("updaterStatus", otaPayload);
          return otaPayload;
        }
      }

      const hasUpdate = Boolean(manifest.downloadUrl) && compareVer(manifest.version, effectiveVer) > 0;
      if (hasUpdate) {
        const isFirst = lastPushedVer !== manifest.version;
        lastPushedVer = manifest.version;
        const payload = {
          state: "available", hasUpdate: true, silentPush: Boolean(silent && isFirst),
          currentVersion: effectiveVer, latestVersion: manifest.version,
          notes: manifest.notes, downloadUrl: manifest.downloadUrl, size: manifest.size,
        };
        if (!silent || isFirst) emit("updaterStatus", payload);
        return payload;
      }
      const ok = { state: "latest", hasUpdate: false, currentVersion: effectiveVer, latestVersion: manifest.version, message: `当前已是最新版本 v${effectiveVer}` };
      if (!silent) emit("updaterStatus", ok);
      return ok;
    } catch (e) {
      const fail = { state: "error", hasUpdate: false, currentVersion: effectiveVer, message: e.message || "检查更新失败" };
      if (!silent) emit("updaterStatus", fail);
      return fail;
    }
  }

  // 启动 3 秒首检 + 每 15 分钟后台实时轮询
  setTimeout(() => {
    if (loadStateLocal().autoCheckUpdate !== false) checkMobileUpdate("", true);
  }, 3000);
  setInterval(() => {
    if (loadStateLocal().autoCheckUpdate !== false) checkMobileUpdate("", true);
  }, 15 * 60 * 1000);

  // ==================== 榜单 / 歌词 / 评论 / 歌单导入 ====================
  const PUBLIC_WY_CHARTS = [
    { id: "3778678", title: "热歌榜" },
    { id: "3779629", title: "新歌榜" },
    { id: "19723756", title: "飙升榜" },
    { id: "2884035", title: "原创榜" },
  ];

  const DAILY_CHART_POOL = [
    { id: "3778678", reason: "全站热歌" },
    { id: "19723756", reason: "今日飙升" },
    { id: "3779629", reason: "新歌精选" },
    { id: "2884035", reason: "宝藏原创" },
    { id: "2809513713", reason: "欧美热歌" },
    { id: "6723173524", reason: "热门潮流" },
    { id: "991319590", reason: "说唱精选" },
    { id: "5059642708", reason: "民谣精选" },
    { id: "5059633707", reason: "摇滚精选" },
    { id: "1978921795", reason: "电音律动" },
    { id: "71385702", reason: "ACG 精选" },
    { id: "5059644681", reason: "日语精选" },
    { id: "745956260", reason: "韩语精选" },
  ];
  const recentDailyHistory = [];

  async function fetchWyChart(chartId, limit = 100) {
    const res = parseJsonLoose(
      (await nativeRequest(`https://music.163.com/api/v6/playlist/detail?id=${chartId}&n=${limit}`, { headers: { referer: "https://music.163.com/" } })).data
    );
    const owner = managedInstances[0];
    return (res?.playlist?.tracks || []).slice(0, limit).map((s) => ({
      id: String(s.id), songmid: String(s.id), title: s.name || "",
      artist: (s.ar || []).map((a) => a.name).join(" / "), album: s.al?.name || "",
      artwork: fixImg(s.al?.picUrl || ""), duration: Math.round((s.dt || 0) / 1000),
      lxSource: "wy", _lxSource: "wy", _sourceId: owner ? owner.id : "", _pluginId: owner ? owner.id : "", _platform: "Sakura",
    }));
  }

  async function fetchLyricAndCover(song) {
    let rawLrc = "";
    let artwork = song.artwork || "";
    const sk = song._lxSource || song.lxSource || "";
    try {
      if (sk === "wy" && song.id) {
        const r = parseJsonLoose((await nativeRequest("https://music.163.com/api/song/lyric", { params: { id: song.id, lv: -1, tv: -1 }, headers: { referer: "https://music.163.com/" } })).data);
        rawLrc = r?.lrc?.lyric || "";
      } else if (sk === "tx" && (song.songmid || song.id)) {
        const r = parseJsonLoose((await nativeRequest("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg", { params: { songmid: song.songmid || song.id, format: "json", nobase64: 0, g_tk: 5381 }, headers: { referer: "https://y.qq.com/" } })).data);
        if (r?.lyric) rawLrc = td.decode(b64ToU8(r.lyric));
      }
    } catch (_) {}

    if (!rawLrc || !artwork) {
      const q = song.artist ? `${song.title} ${String(song.artist).split(/[\/,、&]/)[0].trim()}` : song.title;
      const [qqR, wyR] = await Promise.all([
        searchForLxSource("tx", q, 1).catch(() => ({ data: [] })),
        searchForLxSource("wy", q, 1).catch(() => ({ data: [] })),
      ]);
      const bestQQ = pickBestCandidate(song, qqR.data || []);
      const bestWY = pickBestCandidate(song, wyR.data || []);
      if (!artwork) artwork = bestQQ?.artwork || bestWY?.artwork || "";
      if (!rawLrc && bestQQ) {
        try {
          const r = parseJsonLoose((await nativeRequest("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg", { params: { songmid: bestQQ.songmid, format: "json", nobase64: 0, g_tk: 5381 }, headers: { referer: "https://y.qq.com/" } })).data);
          if (r?.lyric) rawLrc = td.decode(b64ToU8(r.lyric));
        } catch (_) {}
      }
      if (!rawLrc && bestWY) {
        try {
          const r = parseJsonLoose((await nativeRequest("https://music.163.com/api/song/lyric", { params: { id: bestWY.id, lv: -1, tv: -1 }, headers: { referer: "https://music.163.com/" } })).data);
          rawLrc = r?.lrc?.lyric || "";
        } catch (_) {}
      }
    }
    return { rawLrc, artwork };
  }

  async function fetchSongComments(song, page = 1, opts = {}) {
    if (!song || !song.title) return { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] };
    const ck = `${song.title}::${song.artist || ""}`;
    let wyId = "";
    if ((song._lxSource || song.lxSource) === "wy" && /^\d{4,}$/.test(String(song.id || ""))) {
      wyId = String(song.id);
    } else if (commentIdCache.has(ck)) {
      wyId = commentIdCache.get(ck);
    } else {
      const cleanTitle = String(song.title || "").trim();
      const stripParens = cleanTitle.replace(/[\(\[（【].*?[\)\]）】]/g, "").trim();
      const cleanArtist = String(song.artist || "").split(/[\/,、&]/)[0].trim();
      const queries = [
        cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle,
        stripParens && stripParens !== cleanTitle ? (cleanArtist ? `${stripParens} ${cleanArtist}` : stripParens) : "",
      ].filter(Boolean);
      for (const q of queries) {
        const s = await searchForLxSource("wy", q, 1);
        const best = pickBestCandidate(song, s.data || []);
        if (best && /^\d{4,}$/.test(String(best.id))) {
          wyId = String(best.id);
          commentIdCache.set(ck, wyId);
          break;
        }
      }
    }
    if (!wyId) return { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] };

    const mapC = (c) => ({
      id: String(c.commentId || ""),
      user: c.user?.nickname || "云端乐迷",
      avatar: fixImg(c.user?.avatarUrl || ""),
      content: String(c.content || "").trim(),
      time: Number(c.time) || 0,
      timeStr: c.timeStr || "",
      likedCount: Number(c.likedCount) || 0,
      ip: c.ipLocation?.location || "",
      replied: c.beReplied?.[0]?.content ? { user: c.beReplied[0].user?.nickname || "乐迷", content: c.beReplied[0].content } : null,
    });

    const safePage = Math.max(1, Number(page) || 1);
    const limit = 30;
    const tab = String(opts?.tab || "all");
    if (tab === "hot" && safePage > 1) {
      const data = parseJsonLoose(
        (await nativeRequest(`https://music.163.com/api/v1/resource/hotcomments/R_SO_4_${wyId}`, {
          params: { limit, offset: (safePage - 1) * limit },
          headers: { referer: "https://music.163.com/" },
        })).data
      );
      const hotList = (data?.hotComments || []).map(mapC);
      return {
        total: Number(data?.total) || 0,
        hasMore: false,
        hasMoreHot: Boolean(data?.hasMore) && hotList.length > 0,
        hotComments: hotList,
        comments: [],
      };
    }

    const beforeCursor = Number(opts?.before) || 0;
    const params =
      safePage > 1 && beforeCursor > 0
        ? { limit, offset: 0, before: beforeCursor }
        : { limit, offset: (safePage - 1) * limit };
    const data = parseJsonLoose(
      (await nativeRequest(`https://music.163.com/api/v1/resource/comments/R_SO_4_${wyId}`, {
        params,
        headers: { referer: "https://music.163.com/" },
      })).data
    );
    const list = (data?.comments || []).map(mapC);
    const hotList = safePage === 1 ? (data?.hotComments || []).map(mapC) : [];
    return {
      total: Number(data?.total) || 0,
      hasMore: Boolean(data?.more) && list.length > 0,
      hasMoreHot: safePage === 1 ? Boolean(data?.moreHot) || hotList.length >= 15 : false,
      hotComments: hotList,
      comments: list,
    };
  }

  async function importPlaylistMobile(rawInput) {
    const text = String(rawInput || "").trim();
    if (!text) throw new Error("请粘贴歌单链接或歌单文字");
    const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
    if (!urlMatch && text.includes("\n")) {
      const songs = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line, i) => {
        const c = line.replace(/^\d+[\.、\)\s]+/, "").trim();
        const m = c.match(/^(.+?)\s*[-–—\/|]\s*(.+)$/);
        return { id: `txt_${i}`, songmid: `txt_${i}`, title: m ? m[1].trim() : c, artist: m ? m[2].trim() : "", album: "", artwork: "", duration: 0, _platform: "Sakura" };
      });
      return { name: `导入歌单 (${songs.length}首)`, platform: "文本歌单", songs };
    }
    let target = urlMatch ? urlMatch[0] : text;
    // 自动展开手机 App 分享短链（如 163cn.tv / c6.y.qq.com / t.kugou.com / url.cn）
    if (/163cn\.tv|c6\.y\.qq\.com|t\.kugou\.com|url\.cn|dwz\.cn|u\.y\.qq\.com/i.test(target)) {
      try {
        const r = await nativeRequest(target, { timeout: 10000 });
        const html = typeof r.data === "string" ? r.data : JSON.stringify(r.data || "");
        const mWy = html.match(/music\.163\.com[^\s"'<>]*playlist(?:\/|\?id=)(\d{6,14})/i) || html.match(/"playlistId"\s*:\s*"?(\d{6,14})"?/i);
        const mQq = html.match(/y\.qq\.com[^\s"'<>]*(?:playlist\/|disstid=|id=)(\d{7,12})/i) || html.match(/"disstid"\s*:\s*"?(\d{7,12})"?/i);
        const mKw = html.match(/kuwo\.cn[^\s"'<>]*(?:playlist_detail\/|pid=)(\d{6,12})/i);
        if (mWy) target = `https://music.163.com/playlist?id=${mWy[1]}`;
        else if (mQq) target = `https://y.qq.com/n/ryqq/playlist/${mQq[1]}`;
        else if (mKw) target = `https://www.kuwo.cn/playlist_detail/${mKw[1]}`;
      } catch (_) {}
    }
    if (/music\.163\.com|163cn/i.test(target) || /^\d{6,14}$/.test(target)) {
      const id = (target.match(/[?&]id=(\d+)/) || target.match(/playlist\/(\d+)/) || [null, target])[1];
      if (id && /^\d+$/.test(id)) {
        const d = parseJsonLoose((await nativeRequest(`https://music.163.com/api/v6/playlist/detail?id=${id}&n=500`, { headers: { referer: "https://music.163.com/" } })).data);
        if (d?.playlist?.tracks?.length) {
          return {
            name: d.playlist.name || `歌单 ${id}`,
            platform: "网易云音乐",
            songs: d.playlist.tracks.map((s) => ({
              id: String(s.id), songmid: String(s.id), title: s.name || "",
              artist: (s.ar || []).map((a) => a.name).join(" / "), album: s.al?.name || "",
              artwork: fixImg(s.al?.picUrl || ""), duration: Math.round((s.dt || 0) / 1000),
              lxSource: "wy", _lxSource: "wy", _platform: "Sakura",
            })),
          };
        }
      }
    }
    if (/qq\.com/i.test(target)) {
      const m = target.match(/playlist\/(\d+)/) || target.match(/[?&](?:id|disstid|tid)=(\d+)/) || target.match(/\/(\d{7,12})(?:\.html|\?|$)/);
      if (m) {
        const d = parseJsonLoose((await nativeRequest("https://i.y.qq.com/qzone-music/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg", {
          params: { type: 1, json: 1, utf8: 1, onlysong: 0, nosign: 1, disstid: m[1], format: "json" },
          headers: { referer: "https://y.qq.com/" },
        })).data);
        const cd = d?.cdlist?.[0];
        if (cd?.songlist?.length) {
          return {
            name: decodeHtmlEntities(cd.dissname || `歌单 ${m[1]}`),
            platform: "QQ音乐",
            songs: cd.songlist.map((s) => ({
              id: s.songmid || String(s.songid), songmid: s.songmid || String(s.songid),
              title: decodeHtmlEntities(s.songname || ""),
              artist: (s.singer || []).map((x) => decodeHtmlEntities(x.name || "")).join(" / "),
              album: decodeHtmlEntities(s.albumname || ""),
              artwork: s.albummid ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${s.albummid}.jpg` : "",
              duration: s.interval || 0, lxSource: "tx", _lxSource: "tx", _platform: "Sakura",
            })),
          };
        }
      }
    }
    if (/kuwo\.cn/i.test(target)) {
      const m = target.match(/playlist_detail\/(\d+)/) || target.match(/[?&](?:pid|id)=(\d+)/);
      if (m) {
        const d = parseJsonLoose((await nativeRequest("http://nplserver.kuwo.cn/pl.svc", {
          params: { op: "getlistinfo", pid: m[1], pn: 0, rn: 300, encode: "utf8", keyset: "pl2012", identity: "kuwo", pcmp4: 1, vipver: "MUSIC_9.0.5.0_W1" },
        })).data);
        if (d?.musiclist?.length) {
          return {
            name: decodeHtmlEntities(d.title || `歌单 ${m[1]}`),
            platform: "酷我音乐",
            songs: d.musiclist.map((s) => {
              const rid = String(s.id || "").replace(/^MUSIC_/, "");
              return { id: rid, songmid: rid, title: decodeHtmlEntities(s.name || ""), artist: decodeHtmlEntities(s.artist || ""), album: decodeHtmlEntities(s.album || ""), artwork: fixImg(s.pic || ""), duration: Number(s.duration) || 0, lxSource: "kw", _lxSource: "kw", _platform: "Sakura" };
            }),
          };
        }
      }
    }
    throw new Error("暂无法识别该链接，支持网易云 / QQ / 酷我公开歌单链接或直接粘贴多行「歌名 - 歌手」");
  }

  // ==================== 移动端高强度管理员认证（PBKDF2 31万轮 + 恒定时间比对 + 防篡改锁定） ====================
  const ADMIN_PBKDF2_ITERS = 310000;
  const _AM = new Uint8Array([
    25, 192, 66, 228, 14, 184, 127, 146, 242, 17, 107, 168, 199, 63, 196, 238,
    27, 23, 174, 29, 211, 252, 65, 42, 83, 132, 155, 121, 230, 125, 169, 115,
  ]);
  const _AS = new Uint8Array([
    56, 120, 147, 253, 7, 16, 155, 15, 128, 1, 52, 249, 252, 83, 108, 164,
    167, 34, 241, 143, 200, 119, 179, 108, 228, 21, 190, 173, 58, 179, 130, 212,
  ]);
  const _AD = new Uint8Array([
    43, 178, 117, 138, 31, 105, 114, 251, 32, 203, 101, 99, 167, 174, 95, 241,
    150, 26, 115, 12, 57, 92, 25, 186, 253, 126, 152, 14, 5, 229, 18, 2,
  ]);
  const ADMIN_GATE_KEY = "sakura_admin_gate_v2";
  const ADMIN_LOCK_LADDER = [0, 0, 0, 30000, 120000, 600000, 1800000];
  let _mobileAdminUnlocked = false;
  let _mobileAdminExpireAt = 0;

  function _gateMac(fails, lockUntil) {
    return md5Hex(`skg2|${fails}|${lockUntil}|${_AM[3]}|${_AM[19]}|${_AM[27]}`);
  }
  function _readMobileGate() {
    try {
      const raw = JSON.parse(localStorage.getItem(ADMIN_GATE_KEY) || "null");
      if (!raw) return { fails: 0, lockUntil: 0 };
      const fails = Number(raw.f) || 0;
      const lockUntil = Number(raw.u) || 0;
      if (raw.s !== _gateMac(fails, lockUntil)) {
        return { fails: 5, lockUntil: Date.now() + 600000 };
      }
      return { fails, lockUntil };
    } catch (_) {
      return { fails: 0, lockUntil: 0 };
    }
  }
  function _saveMobileGate(st) {
    try {
      localStorage.setItem(ADMIN_GATE_KEY, JSON.stringify({
        f: st.fails,
        u: st.lockUntil,
        s: _gateMac(st.fails, st.lockUntil),
      }));
    } catch (_) {}
  }
  function _isMobileAdminActive() {
    if (!_mobileAdminUnlocked || Date.now() > _mobileAdminExpireAt) {
      _mobileAdminUnlocked = false;
      _mobileAdminExpireAt = 0;
      return false;
    }
    return true;
  }
  async function _derivePbkdf2WebCrypto(password, salt) {
    const enc = new TextEncoder();
    const keyMat = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: ADMIN_PBKDF2_ITERS, hash: "SHA-256" },
      keyMat,
      256
    );
    return new Uint8Array(bits);
  }
  async function mobileAdminUnlock(rawPassword) {
    const st = _readMobileGate();
    const now = Date.now();
    if (st.lockUntil > now) {
      const sec = Math.max(1, Math.ceil((st.lockUntil - now) / 1000));
      return { ok: false, error: `尝试次数过多，请 ${sec} 秒后再试`, lockedSeconds: sec };
    }
    const pwd = typeof rawPassword === "string" ? rawPassword.trim() : "";
    let matched = false;
    if (pwd && pwd.length <= 64 && typeof crypto !== "undefined" && crypto.subtle) {
      const salt = new Uint8Array(32);
      const expected = new Uint8Array(32);
      for (let i = 0; i < 32; i++) {
        salt[i] = _AS[i] ^ _AM[i];
        expected[i] = _AD[i] ^ _AM[(i * 7 + 3) & 31];
      }
      try {
        const dk = await _derivePbkdf2WebCrypto(pwd, salt);
        let diff = dk.length ^ expected.length;
        for (let i = 0; i < expected.length; i++) diff |= dk[i] ^ expected[i];
        matched = diff === 0;
        dk.fill(0);
      } catch (_) {
        matched = false;
      } finally {
        salt.fill(0);
        expected.fill(0);
      }
    }
    if (!matched) {
      st.fails = (st.fails || 0) + 1;
      const pen = ADMIN_LOCK_LADDER[Math.min(st.fails, ADMIN_LOCK_LADDER.length - 1)] || 0;
      if (pen > 0) st.lockUntil = Date.now() + pen;
      _saveMobileGate(st);
      if (pen > 0) {
        const sec = Math.ceil(pen / 1000);
        return { ok: false, error: `密码错误，已安全锁定 ${sec} 秒`, lockedSeconds: sec };
      }
      return { ok: false, error: `密码错误（还可连续尝试 ${Math.max(1, 3 - st.fails)} 次）`, lockedSeconds: 0 };
    }
    _saveMobileGate({ fails: 0, lockUntil: 0 });
    _mobileAdminUnlocked = true;
    _mobileAdminExpireAt = now + 4 * 60 * 60 * 1000;
    return { ok: true };
  }

  // ==================== 注入与桌面端 100% 兼容的 window.api ====================
  window.api = {
    winMinimize: () => {},
    winMaximize: () => {},
    winClose: () => {},
    onWinMaximized: () => {},

    adminUnlock: (password) => mobileAdminUnlock(password),
    adminLock: async () => {
      _mobileAdminUnlocked = false;
      _mobileAdminExpireAt = 0;
      return { ok: true };
    },
    adminStatus: async () => _isMobileAdminActive(),

    toggleDesktopLyric: async () => {
      if (CapMedia && typeof CapMedia.toggleDesktopLyric === "function") {
        try {
          const r = await CapMedia.toggleDesktopLyric();
          return { opened: Boolean(r?.opened), needPermission: Boolean(r?.needPermission) };
        } catch (_) {
          return { opened: false, needPermission: false };
        }
      }
      return false;
    },
    toggleTaskbarLyric: async () => false,
    unlockDesktopLyric: () => {
      if (CapMedia && typeof CapMedia.unlockDesktopLyric === "function") {
        CapMedia.unlockDesktopLyric().catch(() => {});
      }
    },
    unlockTaskbarLyric: () => {},
    updateDesktopLyric: (payload) => {
      if (!CapMedia || typeof CapMedia.updateMedia !== "function" || !payload) return;
      pendingMediaPayload = {
        title: String(payload.title || ""),
        artist: String(payload.artist || ""),
        artwork: String(payload.artwork || ""),
        current: String(payload.current || ""),
        next: String(payload.next || ""),
        lyricLine: typeof payload.lyricLine === "string" ? payload.lyricLine : "",
        playing: Boolean(payload.playing),
        duration: Number(payload.duration) || 0,
        position: Number(payload.position) || 0,
        rate: Number(payload.rate) || 1,
        forcePos: Boolean(payload.forcePos),
      };
      if (!nativeMediaTimer) {
        nativeMediaTimer = setTimeout(flushNativeMediaUpdate, 40);
      }
    },
    onDesktopLyricState: (cb) => {
      if (typeof cb === "function") overlayStateListeners.push(cb);
    },
    onTaskbarLyricState: () => {},
    onDesktopLyricControl: (cb) => {
      if (typeof cb === "function") mediaControlListeners.push(cb);
    },
    requestMobileMediaPermissions: async () => {
      if (CapMedia && typeof CapMedia.requestNotificationPermission === "function") {
        try {
          return await CapMedia.requestNotificationPermission();
        } catch (_) {
          return { granted: false };
        }
      }
      return { granted: false };
    },

    listPlugins: async () => [],
    getManagedStatus: async () => {
      await ensureManagedReady();
      return { count: managedInstances.length, sourcesVersion: managedSourcesVersion || "builtin", ready: managedInstances.length > 0 };
    },
    getSources: async () => {
      await ensureManagedReady();
      return managedInstances.map((i) => ({ sourceId: i.id, pluginId: i.id, type: "lx", managed: true, lxSources: i.sourceKeys, label: i.publicName }));
    },
    onManagedSourcesUpdated: (cb) => listeners.managedUpdated.push(cb),
    importPluginFile: async () => ({ canceled: true }),
    importPluginUrl: async () => { throw new Error("移动端由云端静默推送管理音源"); },
    removePlugin: async () => [],
    togglePlugin: async () => [],
    updatePluginVars: async () => [],
    testPlugin: async () => ({ ok: true, ms: 120 }),

    search: async (sourceId, query, page = 1) => {
      await ensureManagedReady();
      const inst = managedInstances.find((i) => i.id === sourceId) || managedInstances[0];
      const order = ["tx", "wy", "kw", "kg"].filter((k) => !inst || inst.sourceKeys.includes(k));
      for (const sk of order) {
        const res = await searchForLxSource(sk, query, page);
        if (res.data?.length) {
          return {
            isEnd: res.isEnd,
            data: res.data.map((it) => Object.assign({}, it, { _sourceId: inst?.id || "", _pluginId: inst?.id || "", _lxSource: sk, _platform: "Sakura" })),
          };
        }
      }
      return { isEnd: true, data: [] };
    },
    getPlayUrl: (song, quality, opts) => resolveMediaUrl(song, quality, opts),
    prefetchPlayUrl: async (song, quality) => {
      try { await resolveMediaUrl(song, quality); return { ok: true }; } catch (_) { return { ok: false }; }
    },
    getLyric: (song) => fetchLyricAndCover(song),
    getSongComments: (song, page, opts) => fetchSongComments(song, page || 1, opts || {}),
    getDiscoverCharts: async () => ({ mode: "wy_public", charts: PUBLIC_WY_CHARTS }),
    getDiscoverChartSongs: async (_, __, chart) => fetchWyChart(chart.id),
    getDailyRecommend: async (seedArtists = []) => {
      await ensureManagedReady();
      const shuffle = (arr) => {
        const a = arr.slice();
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
      };
      // 每次从 13 个多元榜单大池随机抽 5 个（含主流热歌 + 风格精选），确保超千首动态曲库不重样
      const coreCharts = shuffle(DAILY_CHART_POOL.slice(0, 4)).slice(0, 2);
      const styleCharts = shuffle(DAILY_CHART_POOL.slice(4)).slice(0, 3);
      const chosenCharts = [...coreCharts, ...styleCharts];

      const chartLists = await Promise.all(
        chosenCharts.map((c) => fetchWyChart(c.id, 100).then((list) => ({ reason: c.reason, list })).catch(() => ({ reason: c.reason, list: [] })))
      );

      // 融合用户收藏与最近播放的常听歌手（并发随机翻页拉取新歌）
      const owner = managedInstances[0];
      const uniqueArtists = [...new Set((seedArtists || []).map((a) => String(a || "").split(/[\/,、&]/)[0].trim()).filter((a) => a && a !== "未知歌手" && a !== "本地音频"))];
      const pickedArtists = shuffle(uniqueArtists).slice(0, 3);
      const artistLists = await Promise.all(
        pickedArtists.map(async (art) => {
          try {
            const page = Math.random() < 0.45 ? 2 : 1;
            const r = await searchForLxSource("wy", art, page);
            return {
              reason: `常听 · ${art}`,
              list: (r.data || []).map((x) =>
                Object.assign({}, x, { _lxSource: "wy", _sourceId: owner ? owner.id : "", _pluginId: owner ? owner.id : "", _platform: "Sakura" })
              ),
            };
          } catch (_) {
            return { reason: `常听 · ${art}`, list: [] };
          }
        })
      );

      const recentSet = new Set(recentDailyHistory);
      const seen = new Set();
      const freshPool = [];
      const fallbackPool = [];
      const pushSong = (s, reason) => {
        if (!s || !s.title) return;
        const k = `${s.title}::${s.artist}`;
        if (seen.has(k)) return;
        seen.add(k);
        const item = Object.assign({}, s, { _reason: reason });
        if (recentSet.has(k)) fallbackPool.push(item);
        else freshPool.push(item);
      };

      chartLists.forEach(({ reason, list }) => {
        for (const s of shuffle(list).slice(0, 14)) pushSong(s, reason);
      });
      artistLists.forEach(({ reason, list }) => {
        for (const s of shuffle(list).slice(0, 5)) pushSong(s, reason);
      });

      const finalList = [...shuffle(freshPool), ...shuffle(fallbackPool)].slice(0, 30);
      finalList.forEach((s) => recentDailyHistory.push(`${s.title}::${s.artist}`));
      while (recentDailyHistory.length > 90) recentDailyHistory.shift();
      return finalList;
    },
    recognizeByLyric: async (snippet) => {
      let q = String(snippet || "").trim();
      if (!q) return [];
      const owner = managedInstances[0];
      // 若用户粘贴了 B站 / 抖音 / 小红书视频分享文案，自动抽取有效标题或 BV 号解析歌名
      const bvMatch = q.match(/BV[0-9A-Za-z]{10}/);
      if (bvMatch) {
        try {
          const bRes = parseJsonLoose((await nativeRequest("https://api.bilibili.com/x/web-interface/view", { params: { bvid: bvMatch[0] }, timeout: 8000 })).data);
          const bTitle = String(bRes?.data?.title || "").replace(/【.*?】|\[.*?\]|#[^\s#]+/g, " ").trim();
          if (bTitle) q = bTitle;
        } catch (_) {}
      } else if (/https?:\/\//i.test(q)) {
        q = q
          .replace(/https?:\/\/[^\s]+/gi, " ")
          .replace(/[0-9.]+\s*[a-zA-Z]{2,5}:\/\s*/g, " ")
          .replace(/复制此链接.*?打开抖音.*?直接观看视频[！!]?/g, " ")
          .replace(/#[^\s#]+/g, " ")
          .replace(/@[^\s]+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
      }
      if (!q) return [];
      const [lrcRes, songRes] = await Promise.all([
        nativeRequest("https://music.163.com/api/cloudsearch/pc", { params: { s: q, type: 1006, offset: 0, limit: 15 }, headers: { referer: "https://music.163.com/" } })
          .then((r) => parseJsonLoose(r.data)?.result?.songs || [])
          .catch(() => []),
        nativeRequest("https://music.163.com/api/cloudsearch/pc", { params: { s: q, type: 1, offset: 0, limit: 8 }, headers: { referer: "https://music.163.com/" } })
          .then((r) => parseJsonLoose(r.data)?.result?.songs || [])
          .catch(() => []),
      ]);
      const rawList = lrcRes.length ? lrcRes : songRes;
      return rawList.map((s) => ({
        id: String(s.id), songmid: String(s.id), title: s.name || "",
        artist: (s.ar || []).map((a) => a.name).join(" / "), album: s.al?.name || "",
        artwork: fixImg(s.al?.picUrl || ""), duration: Math.round((s.dt || 0) / 1000),
        lxSource: "wy", _lxSource: "wy", _sourceId: owner?.id || "", _pluginId: owner?.id || "", _platform: "Sakura",
      }));
    },
    recordAudioPcm: async (durationMs = 6000) => {
      if (CapOta && typeof CapOta.recordAudioPcm === "function") {
        return await CapOta.recordAudioPcm({ durationMs });
      }
      return { unsupported: true };
    },
    stopRecordAudio: async () => {
      if (CapOta && typeof CapOta.stopRecordAudio === "function") {
        return await CapOta.stopRecordAudio();
      }
      return { ok: true };
    },
    recognizeByAudio: async (payload, token) => {
      let matched = null;
      if (payload && typeof payload === "object" && payload.signatureUri) {
        const genUuid = () =>
          "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx"
            .replace(/[xy]/g, (c) => {
              const r = (Math.random() * 16) | 0;
              return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
            })
            .toUpperCase();
        const url = `https://amp.shazam.com/discovery/v5/zh-CN/CN/iphone/-/tag/${genUuid()}/${genUuid()}?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&video=v3`;
        const body = {
          timezone: "Asia/Shanghai",
          signature: {
            uri: String(payload.signatureUri),
            samplems: Math.max(1000, Number(payload.samplems) || 6000),
          },
          timestamp: Date.now(),
          context: {},
          geolocation: {},
        };
        const resp = await nativeRequest(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-shazam-platform": "IPHONE",
            "x-shazam-appversion": "14.1.0",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
          },
          data: body,
          timeout: 15000,
        });
        const data = parseJsonLoose(resp.data);
        if (data && Array.isArray(data.matches) && data.matches.length > 0 && data.track?.title) {
          const track = data.track;
          const songSec = (track.sections || []).find((s) => s.type === "SONG");
          const albumMeta = (songSec?.metadata || []).find((m) => /album|专辑/i.test(m.title || ""));
          matched = {
            title: String(track.title || "").trim(),
            artist: String(track.subtitle || "").trim(),
            album: String(albumMeta?.text || "").trim(),
            cover: fixImg(track.images?.coverarthq || track.images?.coverart || ""),
          };
        }
      } else if (typeof payload === "string" && payload) {
        const body = `audio=${encodeURIComponent(payload)}${token ? `&api_token=${encodeURIComponent(token)}` : ""}`;
        const res = parseJsonLoose((await nativeRequest("https://api.audd.io/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, data: body, timeout: 18000 })).data);
        if (res?.result?.title) {
          matched = { title: res.result.title, artist: res.result.artist || "" };
        }
      }
      if (!matched || !matched.title) return { matched: null, songs: [] };
      const keyword = `${matched.title} ${matched.artist || ""}`.trim();
      const owner = managedInstances[0];
      const [wyR, txR] = await Promise.all([
        searchForLxSource("wy", keyword, 1).catch(() => ({ data: [] })),
        searchForLxSource("tx", keyword, 1).catch(() => ({ data: [] })),
      ]);
      const seen = new Set();
      const merged = [...(wyR.data || []).slice(0, 6), ...(txR.data || []).slice(0, 6)].filter((x) => {
        const k = `${x.title}::${x.artist}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      return {
        matched,
        songs: merged.slice(0, 12).map((x) =>
          Object.assign({}, x, {
            artwork: x.artwork || matched.cover || "",
            _lxSource: x.lxSource || "wy",
            _sourceId: owner?.id || "",
            _pluginId: owner?.id || "",
            _platform: "Sakura",
          })
        ),
      };
    },
    importPlaylistFromUrl: (raw) => importPlaylistMobile(raw),
    replaceSongsSource: async (songs, mode = "auto") => {
      await ensureManagedReady();
      const list = Array.isArray(songs) ? songs : [];
      const out = [];
      let matched = 0;
      const inst = managedInstances[0];
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || s.localPath) { out.push(s); continue; }
        let pref = ["tx", "wy", "kw", "kg"];
        if (mode === "next" && s._lxSource) {
          const idx = pref.indexOf(s._lxSource);
          if (idx >= 0) pref = [...pref.slice(idx + 1), ...pref.slice(0, idx)];
        }
        let hit = null;
        for (const sk of pref) {
          const q = s.artist ? `${s.title} ${String(s.artist).split(/[\/,、&]/)[0].trim()}` : s.title;
          const r = await searchForLxSource(sk, q, 1);
          const b = pickBestCandidate(s, r.data || []);
          if (b) { hit = Object.assign({}, b, { _sourceId: inst?.id || "", _pluginId: inst?.id || "", _lxSource: sk, _platform: "Sakura" }); break; }
        }
        if (hit) { matched += 1; out.push(hit); } else out.push(s);
        emit("replaceProgress", { done: i + 1, total: list.length, matched, currentTitle: s.title });
      }
      return { songs: out, matched, total: list.length, failed: list.length - matched };
    },
    onReplaceSourceProgress: (cb) => listeners.replaceProgress.push(cb),

    startDownload: async (song, quality) => {
      const media = await resolveMediaUrl(song, quality);
      if (CapFs && typeof CapFs.downloadFile === "function") {
        const safe = `${song.artist || "Sakura"} - ${song.title}`.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
        const ext = /\.flac(\?|$)/i.test(media.url) ? "flac" : /\.m4a(\?|$)/i.test(media.url) ? "m4a" : "mp3";
        const pathName = `sakura-downloads/${safe}_${Date.now().toString(36).slice(-4)}.${ext}`;
        try {
          await CapFs.mkdir({ path: "sakura-downloads", directory: "DATA", recursive: true });
        } catch (_) {}
        await CapFs.downloadFile({ url: media.url, path: pathName, directory: "DATA" });
        let fileSize = 0;
        try {
          const st = await CapFs.stat({ path: pathName, directory: "DATA" });
          fileSize = Number(st?.size) || 0;
        } catch (_) {}
        const record = Object.assign({}, song, {
          localPath: pathName,
          size: fileSize,
          _platform: "已下载",
          downloadedAt: Date.now(),
        });
        const cur = loadStateLocal();
        const nextDl = [record, ...(cur.downloads || []).filter((d) => d.localPath !== pathName)];
        saveStateLocal({ downloads: nextDl });
        return { ok: true, record };
      }
      window.open(media.url, "_blank");
      return { ok: true };
    },
    chooseDownloadDir: async () => ({ canceled: true }),
    openFolder: () => {},
    deleteDownloadedFile: async (localPath) => {
      if (localPath && CapFs && typeof CapFs.deleteFile === "function") {
        try {
          await CapFs.deleteFile({ path: localPath, directory: "DATA" });
        } catch (_) {}
      }
      return true;
    },
    onDownloadProgress: (cb) => listeners.downloadProgress.push(cb),

    importLocalFiles: async () => ({ canceled: true }),
    importLocalFolder: async () => ({ canceled: true }),

    loadState: async () => {
      const st = Object.assign({}, loadStateLocal());
      delete st.updateFeedUrl;
      const wpRec = await loadWallpaperBlob();
      if (wpRec && wpRec.blob) {
        if (currentWpObjectUrl) {
          try { URL.revokeObjectURL(currentWpObjectUrl); } catch (_) {}
        }
        currentWpObjectUrl = URL.createObjectURL(wpRec.blob);
        st.wallpaperUrl = currentWpObjectUrl;
        st.wallpaperType = wpRec.type || "image";
      } else {
        st.wallpaperUrl = "";
        st.wallpaperType = "";
      }
      return st;
    },
    saveState: async (patch) => {
      const clean = Object.assign({}, patch || {});
      delete clean.updateFeedUrl;
      delete clean.wallpaperUrl;
      return saveStateLocal(clean);
    },
    pickWallpaper: async (kind) => {
      const isVideo = kind === "video";
      return await new Promise((resolve, reject) => {
        const inp = document.createElement("input");
        inp.type = "file";
        inp.accept = isVideo ? "video/mp4,video/webm,video/*" : "image/*";
        inp.onchange = async () => {
          const f = inp.files && inp.files[0];
          if (!f) return resolve({ canceled: true });
          try {
            const type = isVideo || (f.type || "").startsWith("video/") ? "video" : "image";
            await saveWallpaperBlob(f, type);
            if (currentWpObjectUrl) {
              try { URL.revokeObjectURL(currentWpObjectUrl); } catch (_) {}
            }
            currentWpObjectUrl = URL.createObjectURL(f);
            saveStateLocal({ wallpaperType: type });
            resolve({ ok: true, type, name: f.name || "", url: currentWpObjectUrl });
          } catch (e) {
            reject(e);
          }
        };
        inp.click();
      });
    },
    clearWallpaper: async () => {
      await clearWallpaperBlob();
      saveStateLocal({ wallpaperType: "" });
      return { ok: true };
    },
    exportBackup: async () => {
      const st = loadStateLocal();
      const payload = {
        app: "Sakura",
        schema: 1,
        exportedAt: new Date().toISOString(),
        favorites: st.favorites || [],
        playlists: st.playlists || [],
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Sakura-歌单备份-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { ok: true, favCount: payload.favorites.length, plCount: payload.playlists.length };
    },
    importBackup: async () => {
      return await new Promise((resolve, reject) => {
        const inp = document.createElement("input");
        inp.type = "file";
        inp.accept = ".json,application/json";
        inp.onchange = () => {
          const f = inp.files && inp.files[0];
          if (!f) return resolve({ canceled: true });
          const reader = new FileReader();
          reader.onload = () => {
            try {
              const parsed = JSON.parse(String(reader.result || ""));
              if (!parsed || (!Array.isArray(parsed.favorites) && !Array.isArray(parsed.playlists))) {
                return reject(new Error("备份文件格式不正确"));
              }
              resolve({
                ok: true,
                favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
                playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
              });
            } catch (e) {
              reject(new Error("备份文件解析失败"));
            }
          };
          reader.onerror = () => reject(new Error("读取备份文件失败"));
          reader.readAsText(f);
        };
        inp.click();
      });
    },

    getUpdaterInfo: async () => {
      await syncNativeOtaInfo();
      const st = loadStateLocal();
      const effectiveVer = compareVer(activeWebVer, activeNativeVer) > 0 ? activeWebVer : activeNativeVer;
      const validStaged = stagedOtaVersion && compareVer(stagedOtaVersion, effectiveVer) > 0 ? stagedOtaVersion : "";
      return {
        version: effectiveVer,
        nativeVersion: activeNativeVer,
        stagedOtaVersion: validStaged,
        updateFeedUrl: _isMobileAdminActive() ? (st.updateFeedUrl || META.defaultUpdateFeedUrl || "") : "",
        autoCheckUpdate: st.autoCheckUpdate !== false,
        latestInfo: latestUpdateInfo,
        downloadedInstallerPath: "",
      };
    },
    saveUpdaterConfig: async (cfg) => {
      const patch = { autoCheckUpdate: cfg?.autoCheckUpdate !== false };
      if (typeof cfg?.updateFeedUrl === "string") {
        if (!_isMobileAdminActive()) throw new Error("未授权操作：请先通过管理员身份验证");
        patch.updateFeedUrl = cfg.updateFeedUrl.trim();
      }
      saveStateLocal(patch);
      return patch;
    },
    checkForUpdates: (feed) => checkMobileUpdate(_isMobileAdminActive() ? feed : "", false),
    downloadUpdate: async () => {
      if (!latestUpdateInfo?.downloadUrl) throw new Error("未获取到新版 APK 下载地址");
      const effectiveVer = compareVer(activeWebVer, activeNativeVer) > 0 ? activeWebVer : activeNativeVer;
      const targetVer = latestUpdateInfo.version || "latest";
      const ghMatch = String(latestUpdateInfo.downloadUrl).match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
      const extraPrimary = [
        ...(latestUpdateInfo.cnDownloadUrl ? [latestUpdateInfo.cnDownloadUrl] : []),
        ...(Array.isArray(latestUpdateInfo.cdnUrls) ? latestUpdateInfo.cdnUrls : []),
      ];
      const urls = buildMobileMirrorUrls(
        latestUpdateInfo.downloadUrl,
        ghMatch ? ghMatch[1] : "",
        ghMatch ? ghMatch[2] : "",
        "Sakura-latest.apk",
        extraPrimary
      );

      // 优先走 Android 原生应用内直下 + 一键唤起系统安装器（不再跳去外部浏览器！）
      if (CapOta && typeof CapOta.downloadAndInstallApk === "function") {
        let listenerHandle = null;
        try {
          if (typeof CapOta.addListener === "function") {
            listenerHandle = await CapOta.addListener("apkDownloadProgress", (p) => {
              emit("updaterStatus", {
                state: "downloading",
                currentVersion: effectiveVer,
                latestVersion: targetVer,
                percent: Number(p?.percent) || 0,
                received: Number(p?.received) || 0,
                total: Number(p?.total) || latestUpdateInfo.size || 0,
                speed: Number(p?.speed) || 0,
              });
            });
          }
          emit("updaterStatus", {
            state: "downloading",
            currentVersion: effectiveVer,
            latestVersion: targetVer,
            percent: 0,
            received: 0,
            total: latestUpdateInfo.size || 0,
            speed: 0,
          });
          const res = await CapOta.downloadAndInstallApk({
            urls,
            version: targetVer,
            expectedSha256: latestUpdateInfo.sha256 || "",
          });
          emit("updaterStatus", {
            state: "downloaded",
            currentVersion: effectiveVer,
            latestVersion: targetVer,
            filePath: res?.filePath || "",
            message: res?.needPermission
              ? "请先开启「允许安装应用」权限，返回后点击「立即安装」"
              : "安装包已下载完成，正在拉起系统安装",
          });
          return { ok: true, filePath: res?.filePath || "", needPermission: Boolean(res?.needPermission) };
        } catch (err) {
          emit("updaterStatus", {
            state: "error",
            currentVersion: effectiveVer,
            latestVersion: targetVer,
            message: err?.message || "软件内下载更新失败",
          });
          throw err;
        } finally {
          if (listenerHandle && typeof listenerHandle.remove === "function") {
            listenerHandle.remove().catch(() => {});
          }
        }
      }
      // 仅旧壳降级：优先给加速链接
      window.open(urls[0] || latestUpdateInfo.downloadUrl, "_system");
      return { ok: true };
    },
    installUpdateNow: async () => {
      if (CapOta && typeof CapOta.installDownloadedApk === "function") {
        const res = await CapOta.installDownloadedApk();
        return { ok: true, needPermission: Boolean(res?.needPermission) };
      }
      if (latestUpdateInfo?.downloadUrl) window.open(latestUpdateInfo.downloadUrl, "_system");
      return { ok: true };
    },
    otaMarkReady: async () => {
      await syncNativeOtaInfo();
      const effectiveVer = compareVer(activeWebVer, activeNativeVer) > 0 ? activeWebVer : activeNativeVer;
      if (stagedOtaVersion && compareVer(stagedOtaVersion, effectiveVer) <= 0) {
        stagedOtaVersion = "";
      }
      if (CapOta && typeof CapOta.markReady === "function") {
        await CapOta.markReady().catch(() => {});
      }
      return { ok: true };
    },
    otaApplyNow: async () => {
      stagedOtaVersion = "";
      if (CapOta && typeof CapOta.applyNow === "function") {
        await CapOta.applyNow();
        return { ok: true };
      }
      location.reload();
      return { ok: true };
    },
    onUpdaterStatus: (cb) => listeners.updaterStatus.push(cb),
    onOpenUpdaterModal: () => {},
  };

  // ==================== 移动端全机型屏幕自动适配与底部导航栏/物理返回键 ====================
  function syncMobileViewport() {
    const vv = window.visualViewport;
    const rawW = vv && vv.width ? Math.min(window.innerWidth || vv.width, vv.width) : (window.innerWidth || document.documentElement.clientWidth || 360);
    const rawH = vv && vv.height ? Math.min(window.innerHeight || vv.height, vv.height) : (window.innerHeight || document.documentElement.clientHeight || 640);
    const w = Math.max(280, Math.floor(rawW));
    const h = Math.max(420, Math.floor(rawH));
    const root = document.documentElement;
    root.style.setProperty("--mb-vw", `${w}px`);
    root.style.setProperty("--mb-vh", `${h}px`);
    root.classList.toggle("is-compact-mobile", w <= 360);
  }
  syncMobileViewport();
  window.addEventListener("resize", syncMobileViewport, { passive: true });
  window.addEventListener("pageshow", syncMobileViewport, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncMobileViewport, { passive: true });
  }

  window.addEventListener("DOMContentLoaded", () => {
    syncMobileViewport();
    const appEl = document.getElementById("app");
    const mask = document.getElementById("mobile-drawer-mask");
    const closeSidebar = () => {
      appEl.classList.remove("mb-sidebar-open");
      if (mask) mask.classList.add("hidden");
    };
    const openSidebar = () => {
      appEl.classList.add("mb-sidebar-open");
      if (mask) mask.classList.remove("hidden");
    };

    if (mask) mask.addEventListener("click", closeSidebar);

    document.querySelectorAll("#mobile-bottom-nav .mb-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const v = btn.dataset.mbView;
        if (typeof window.switchAppView === "function") {
          window.switchAppView(v);
        } else {
          const navBtn = document.querySelector(`.sidebar .nav-item[data-view="${v}"]`);
          if (navBtn) navBtn.click();
        }
        closeSidebar();
      });
    });

    // 状态栏黑白主题同步
    const syncStatusBar = () => {
      if (!CapStatusBar) return;
      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      CapStatusBar.setStyle({ style: isLight ? "LIGHT" : "DARK" }).catch(() => {});
      CapStatusBar.setBackgroundColor({ color: isLight ? "#f6f7f9" : "#09090b" }).catch(() => {});
    };
    const themeObs = new MutationObserver(syncStatusBar);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    syncStatusBar();

    // 手机从后台切回前台时，若距离上次检查超过 60 秒自动静默复查更新，保证即时收到新版本推送
    let lastResumeCheckAt = Date.now();
    if (CapApp && typeof CapApp.addListener === "function") {
      CapApp.addListener("appStateChange", (st) => {
        if (st && st.isActive && Date.now() - lastResumeCheckAt > 60000) {
          lastResumeCheckAt = Date.now();
          if (loadStateLocal().autoCheckUpdate !== false) {
            checkMobileUpdate("", true);
          }
        }
      });
    }

    // Android 物理返回键智能逐层收起（弹窗 -> 菜单 -> 抽屉 -> 全屏舞台 -> 页面历史栈返回 -> 退到后台）
    if (CapApp && typeof CapApp.addListener === "function") {
      CapApp.addListener("backButton", () => {
        const updModal = document.getElementById("updater-modal");
        if (updModal && !updModal.classList.contains("hidden") && updModal.classList.contains("force-update")) {
          return; // 强制更新弹窗禁止物理返回键跳过
        }
        const modals = [
          "admin-auth-modal", "updater-modal", "import-pl-modal", "replace-src-modal",
          "prompt-modal", "pick-pl-modal", "vars-modal", "context-menu",
          "stage-style-popover", "quality-popover", "eq-popover",
        ];
        for (const id of modals) {
          const el = document.getElementById(id);
          if (el && !el.classList.contains("hidden")) { el.classList.add("hidden"); return; }
        }
        const cmt = document.getElementById("comments-drawer");
        if (cmt && !cmt.classList.contains("hidden")) {
          cmt.classList.add("hidden");
          document.getElementById("comment-toggle-btn")?.classList.remove("active");
          return;
        }
        const qd = document.getElementById("queue-drawer");
        if (qd && !qd.classList.contains("hidden")) {
          qd.classList.add("hidden");
          document.getElementById("queue-toggle-btn")?.classList.remove("active");
          return;
        }
        if (appEl.classList.contains("mb-sidebar-open")) { closeSidebar(); return; }
        const stage = document.getElementById("stage-overlay");
        if (stage && !stage.classList.contains("hidden")) {
          if (typeof window.setStageOverlayOpen === "function") {
            window.setStageOverlayOpen(false);
          } else {
            stage.classList.add("hidden");
            appEl.classList.remove("stage-open");
          }
          return;
        }
        if (typeof window.mobileGoBack === "function" && window.mobileGoBack()) {
          return;
        }
        CapApp.minimizeApp?.();
      });
    }
  });
})();
