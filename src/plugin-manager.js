const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const zlib = require("zlib");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const cheerio = require("cheerio");
const he = require("he");
const qs = require("qs");
const dayjs = require("dayjs");
const bigInt = require("big-integer");
const { encryptVaultPayload, decryptVaultPayload, decryptStringFromBase64 } = require("./vault");

const LX_SOURCE_NAMES = {
  wy: "网易云",
  tx: "QQ音乐",
  kw: "酷我",
  kg: "酷狗",
  mg: "咪咕",
};

const QUALITY_MAP_TO_LX = {
  low: "128k",
  standard: "320k",
  high: "flac",
  super: "flac24bit",
};

function createCompatAxios() {
  const fn = (...args) => axios(...args);
  Object.assign(fn, axios);
  fn.default = fn;
  return fn;
}

const compatAxios = createCompatAxios();

function parseLxHeaderMeta(code) {
  const getTag = (tag) => {
    const m = code.match(new RegExp(`@${tag}\\s+(.+)`));
    return m ? m[1].trim() : "";
  };
  return {
    name: getTag("name") || "LX 自定义源",
    version: getTag("version") || "1.0.0",
    author: getTag("author") || "未知",
    description: getTag("description") || "洛雪音乐自定义源脚本",
  };
}

function detectScriptType(code) {
  if (/globalThis\.lx|window\.lx|EVENT_NAMES\.request|lx\.send\s*\(/.test(code)) {
    return "lx";
  }
  return "musicfree";
}

function formatIntervalStr(sec) {
  if (!sec || isNaN(sec)) return "03:30";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fixImg(url) {
  if (!url) return "";
  let u = String(url).trim();
  if (u.startsWith("//")) u = `https:${u}`;
  else if (u.startsWith("http://")) u = u.replace("http://", "https://");
  // 自动升级各大音乐平台缩略图为最高原画高清封面
  if (/music\.126\.net/i.test(u)) {
    u = u.replace(/\?param=\d+y\d+/i, "");
  } else if (/y\.gtimg\.cn\/music\/photo_new\//i.test(u)) {
    u = u.replace(/T002R\d+x\d+M000/i, "T002R800x800M000");
  } else if (/kuwo\.cn\/star\/albumcover\//i.test(u)) {
    u = u.replace(/albumcover\/(120|240|300)\//i, "albumcover/500/");
  } else if (u.includes("{size}")) {
    u = u.replace(/\{size\}/g, "480");
  }
  return u;
}

function probeAudioUrlValid(targetUrl, headers = {}, expectedDuration = 0, redirectsLeft = 3) {
  if (!/^https?:\/\//i.test(targetUrl) || /\.html?(\?|$)/i.test(targetUrl)) {
    return Promise.resolve(false);
  }
  // 直接拦截网易云外链 404 假跳转与 QQ 音乐 RS02 30 秒试听链接
  if (/music\.163\.com\/song\/media\/outer\/url/i.test(targetUrl)) {
    return Promise.resolve(false);
  }
  if (/\/RS02[0-9A-Za-z]+\.(mp3|m4a)/i.test(targetUrl)) {
    return Promise.resolve(false);
  }
  // 网易云 m701/m801 等直连音频 CDN 稳定可靠跳过二次探测；酷我与 QQ 音乐直链做极速 1.8s 真实状态校验拦截 404 与 11 秒试听
  if (!/kuwo\.cn|sycdn\.kuwo|kwcdn|qqmusic\.qq\.com|tc\.qq\.com/i.test(targetUrl)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_) {
      return resolve(false);
    }
    const client = parsed.protocol === "https:" ? require("https") : require("http");
    const req = client.get(
      parsed,
      {
        headers: Object.assign(
          {
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            range: "bytes=0-127",
          },
          headers || {}
        ),
        timeout: 1800,
      },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const next = new URL(res.headers.location, targetUrl).toString();
          return probeAudioUrlValid(next, headers, expectedDuration, redirectsLeft - 1).then(resolve);
        }
        const ct = String(res.headers["content-type"] || "").toLowerCase();
        const contentRange = String(res.headers["content-range"] || "");
        const rangeTotalMatch = contentRange.match(/\/(\d+)$/);
        const totalBytes = rangeTotalMatch
          ? Number(rangeTotalMatch[1])
          : code === 200 && res.headers["content-length"]
          ? Number(res.headers["content-length"])
          : 0;
        res.destroy();
        if (code < 200 || code >= 300) return resolve(false);
        if (ct.includes("text/html") || ct.includes("application/json") || ct.includes("text/plain")) {
          return resolve(false);
        }
        // 拦截酷我 11 秒试听提示音（约 185KB）以及 30 秒残缺试听版，绝不放行假音频！
        if (totalBytes > 0) {
          const dur = Number(expectedDuration) || 0;
          const minBytes =
            dur >= 90
              ? Math.min(1050000, Math.round(dur * 6000))
              : dur >= 45
              ? 420000
              : 260000;
          if (totalBytes < minBytes) {
            return resolve(false);
          }
        }
        resolve(true);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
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

// 为用户导入的 LX 自定义源提供各大平台搜索能力（QQ 音乐单页上限 20，超过会返回 2001）
async function searchForLxSource(sourceKey, query, page = 1) {
  const pageSize = 20;
  try {
    if (sourceKey === "tx") {
      // 双接口备援：首选稳定的 shc6 search_for_qq_cp，失败回退 client_search_cp
      const txEndpoints = [
        {
          url: "https://shc6.y.qq.com/soso/fcgi-bin/search_for_qq_cp",
          params: { w: query, p: page, n: pageSize, format: "json" },
        },
        {
          url: "https://c.y.qq.com/soso/fcgi-bin/client_search_cp",
          params: { w: query, p: page, n: pageSize, format: "json", cr: 1, new_json: 1 },
        },
      ];
      for (const ep of txEndpoints) {
        try {
          const rawRes = (
            await axios.get(ep.url, {
              params: ep.params,
              headers: {
                referer: "https://y.qq.com/",
                "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              },
              timeout: 10000,
            })
          ).data;
          const res =
            typeof rawRes === "string"
              ? JSON.parse(rawRes.replace(/^[^({]*\(/, "").replace(/\)\s*;?\s*$/, ""))
              : rawRes;
          const list = res?.data?.song?.list || [];
          const total = res?.data?.song?.totalnum || 0;
          if (!list.length) continue;
          return {
            isEnd: total <= page * pageSize,
            data: list.map((s) => {
              const mid = s.mid || s.songmid || String(s.id || s.songid || "");
              const albMid = s.album?.mid || s.albummid || "";
              return {
                id: mid,
                songmid: mid,
                title: he.decode(s.title || s.name || s.songname || ""),
                artist: (s.singer || []).map((x) => he.decode(x.name || "")).join(" / "),
                album: he.decode(s.album?.title || s.album?.name || s.albumname || ""),
                artwork: albMid
                  ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albMid}.jpg`
                  : "",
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
      const res = (
        await axios.get("https://music.163.com/api/cloudsearch/pc", {
          params: { s: query, type: 1, offset: (page - 1) * pageSize, limit: pageSize },
          headers: {
            referer: "https://music.163.com/",
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          timeout: 12000,
        })
      ).data;
      const list = res?.result?.songs || [];
      const total = res?.result?.songCount || 0;
      return {
        isEnd: page * pageSize >= total,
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
      const res = (
        await axios.get("http://search.kuwo.cn/r.s", {
          params: {
            client: "kt",
            all: query,
            pn: page - 1,
            rn: pageSize,
            uid: 794762570,
            ver: "kwplayer_ar_9.2.2.1",
            vipver: 1,
            ft: "music",
            cluster: 0,
            strategy: 2012,
            encoding: "utf8",
            rformat: "json",
            vermerge: 1,
            mobi: 1,
          },
          timeout: 12000,
        })
      ).data;
      const parsed = typeof res === "string" ? JSON.parse(res.replace(/'/g, '"')) : res;
      const list = parsed?.abslist || [];
      return {
        isEnd: list.length < pageSize,
        data: list.map((s) => {
          const rid = String(s.MUSICRID || "").replace(/^MUSIC_/, "");
          return {
            id: rid,
            songmid: rid,
            title: he.decode(s.SONGNAME || s.NAME || ""),
            artist: he.decode(s.ARTIST || ""),
            album: he.decode(s.ALBUM || ""),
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
      const res = (
        await axios.get("http://mobilecdn.kugou.com/api/v3/search/song", {
          params: { format: "json", keyword: query, page, pagesize: pageSize, showtype: 1 },
          timeout: 12000,
        })
      ).data;
      const list = res?.data?.info || [];
      return {
        isEnd: page * pageSize >= (res?.data?.total || 0),
        data: list.map((s) => ({
          id: s.hash,
          hash: s.hash,
          songmid: s.hash,
          title: s.songname || "",
          artist: s.singername || "",
          album: s.album_name || "",
          artwork: "",
          duration: s.duration || 0,
          lxSource: "kg",
        })),
      };
    }
  } catch (err) {
    console.warn(`[LX Search:${sourceKey}]`, err.message);
  }
  return { isEnd: true, data: [] };
}

// 公开榜单（用于配合用户导入的网易云 LX 源点播）
const PUBLIC_WY_CHARTS = [
  { id: "3778678", title: "热歌榜" },
  { id: "3779629", title: "新歌榜" },
  { id: "19723756", title: "飙升榜" },
  { id: "2884035", title: "原创榜" },
];

async function fetchPublicWyChart(chartId) {
  try {
    const res = (
      await axios.get(`https://music.163.com/api/v6/playlist/detail?id=${chartId}&n=50`, {
        headers: {
          referer: "https://music.163.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 10000,
      })
    ).data;
    const tracks = res?.playlist?.tracks || [];
    return tracks.slice(0, 50).map((s) => ({
      id: String(s.id),
      songmid: String(s.id),
      title: s.name || "",
      artist: (s.ar || []).map((a) => a.name).join(" / "),
      album: s.al?.name || "",
      artwork: fixImg(s.al?.picUrl || ""),
      duration: Math.round((s.dt || 0) / 1000),
      lxSource: "wy",
      _sourceId: "lx_auto::wy",
      _pluginId: "lx_auto",
      _lxSource: "wy",
      _platform: "网易云",
    }));
  } catch (_) {
    return [];
  }
}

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

function pickBestCandidate(song, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const targetTitle = normStr(song.title);
  const targetMain = normStr(stripTitleParens(song.title)) || targetTitle;
  if (!targetTitle) return null;
  const hasArtist = Boolean(normStr(song.artist) && !/未知歌手|本地音频/.test(String(song.artist)));
  const targetDur = Number(song.duration) || 0;
  let best = null;
  let bestScore = -1;

  for (const c of candidates) {
    const cTitle = normStr(c.title);
    const cMain = normStr(stripTitleParens(c.title)) || cTitle;
    if (!cTitle) continue;
    // 淘汰 45 秒以下的短视频切片 / 铃声 / 残缺试听
    if ((targetDur === 0 || targetDur >= 60) && c.duration > 0 && c.duration < 45) continue;
    const titleExact = cTitle === targetTitle || (targetMain.length >= 2 && cMain === targetMain);
    const titleSub =
      cTitle.includes(targetTitle) ||
      targetTitle.includes(cTitle) ||
      (targetMain.length >= 2 && (cMain.includes(targetMain) || targetMain.includes(cMain)));
    const artOk = hasArtist ? artistMatches(song.artist, c.artist) : true;
    const durDiff = targetDur > 0 && c.duration > 0 ? Math.abs(targetDur - c.duration) : 999;
    // 中英文歌手别名差异时，若主标题一致且时长误差 <= 6 秒仍放行
    if (!artOk && !(titleExact && durDiff <= 6)) continue;
    let score = 0;
    if (cTitle === targetTitle) score += 110;
    else if (titleExact) score += 95;
    else if (artOk && titleSub) score += 55;
    else continue;
    if (hasArtist && artOk) {
      score += 60;
      const rawArt = String(c.artist || "");
      if (normStr(rawArt) === normStr(song.artist) && !/\.\s*($|\/)/.test(rawArt)) {
        score += 25;
      } else if (/\.\s*($|\/)/.test(rawArt)) {
        score -= 45;
      }
    }
    if (durDiff <= 3) score += 30;
    else if (durDiff <= 8) score += 15;
    else if (durDiff > 25 && durDiff < 900) score -= 20;
    const remixRe = /dj|伴奏|live|现场|翻唱|remix|治愈版|女生版|男生版|片段|铃声|加速|慢放|纯音乐|cover/i;
    if (!remixRe.test(String(song.title || "")) && remixRe.test(String(c.title || ""))) {
      score -= 45;
    }
    if (c.artwork) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

async function fetchQQLyricByMid(songmid) {
  if (!songmid) return "";
  try {
    const res = (
      await axios.get("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg", {
        params: { songmid, format: "json", nobase64: 0, g_tk: 5381 },
        headers: {
          referer: "https://y.qq.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 8000,
      })
    ).data;
    const parsed = typeof res === "string" ? JSON.parse(res.replace(/^[^({]*\(/, "").replace(/\)\s*;?\s*$/, "")) : res;
    if (parsed?.lyric) {
      return Buffer.from(parsed.lyric, "base64").toString("utf8");
    }
  } catch (_) {}
  return "";
}

async function fetchKuwoInfoAndLyric(rid) {
  if (!rid) return { rawLrc: "", artwork: "" };
  try {
    const res = (
      await axios.get("http://m.kuwo.cn/newh5/singles/songinfoandlrc", {
        params: { musicId: rid, httpStatus: 1 },
        timeout: 8000,
      })
    ).data;
    const lrcList = res?.data?.lrclist || [];
    const rawLrc = lrcList
      .map((item) => {
        const sec = parseFloat(item.time);
        if (isNaN(sec)) return "";
        const m = String(Math.floor(sec / 60)).padStart(2, "0");
        const s = (sec % 60).toFixed(2).padStart(5, "0");
        return `[${m}:${s}]${item.lineLyric || ""}`;
      })
      .filter(Boolean)
      .join("\n");
    let pic = res?.data?.songinfo?.pic || "";
    if (pic) {
      pic = pic.replace(/starheads\/\d+/, "starheads/800").replace(/albumcover\/\d+/, "albumcover/800");
    }
    return { rawLrc, artwork: fixImg(pic) };
  } catch (_) {
    return { rawLrc: "", artwork: "" };
  }
}

async function fetchKugouLyricByHash(hash, title, durationSec) {
  if (!hash) return { rawLrc: "", artwork: "" };
  let rawLrc = "";
  let artwork = "";
  try {
    const searchRes = (
      await axios.get("http://krcs.kugou.com/search", {
        params: {
          ver: 1,
          man: "yes",
          client: "mobi",
          keyword: title || "",
          duration: (Number(durationSec) || 0) * 1000,
          hash,
        },
        timeout: 8000,
      })
    ).data;
    const cand = searchRes?.candidates?.[0];
    if (cand?.id && cand?.accesskey) {
      const dlRes = (
        await axios.get("http://lyrics.kugou.com/download", {
          params: { ver: 1, client: "pc", id: cand.id, accesskey: cand.accesskey, fmt: "lrc", charset: "utf8" },
          timeout: 8000,
        })
      ).data;
      if (dlRes?.content) {
        rawLrc = Buffer.from(dlRes.content, "base64").toString("utf8");
      }
    }
  } catch (_) {}
  try {
    const infoRes = (
      await axios.get("https://wwwapi.kugou.com/yy/index.php", {
        params: { r: "play/getdata", hash },
        headers: {
          referer: "https://www.kugou.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 8000,
      })
    ).data;
    if (infoRes?.data?.img) artwork = fixImg(infoRes.data.img);
    if (!rawLrc && infoRes?.data?.lyrics) rawLrc = infoRes.data.lyrics;
  } catch (_) {}
  return { rawLrc, artwork };
}

async function fetchWyLyricById(id) {
  if (!id) return "";
  try {
    const lrcRes = (
      await axios.get("https://music.163.com/api/song/lyric", {
        params: { id, lv: 1, tv: -1 },
        headers: { referer: "https://music.163.com/" },
        timeout: 8000,
      })
    ).data;
    return lrcRes?.lrc?.lyric || "";
  } catch (_) {
    return "";
  }
}

async function fetchPublicLyricAndMeta(song) {
  let rawLrc = "";
  let artwork = song.artwork || "";
  const src = song._lxSource || song.lxSource || "";

  try {
    // 1. 优先按原平台原生精准 ID 拉取 100% 原版歌词与封面
    if (src === "wy" && /^\d+$/.test(String(song.id || ""))) {
      rawLrc = await fetchWyLyricById(song.id);
      if (!artwork) {
        const d = (
          await axios.post(
            "https://music.163.com/api/v3/song/detail",
            `c=${encodeURIComponent(JSON.stringify([{ id: Number(song.id) }]))}`,
            { headers: { referer: "https://music.163.com/", "content-type": "application/x-www-form-urlencoded" }, timeout: 8000 }
          )
        ).data;
        if (d?.songs?.[0]?.al?.picUrl) artwork = fixImg(d.songs[0].al.picUrl);
      }
    } else if (src === "tx" && (song.songmid || song.id)) {
      rawLrc = await fetchQQLyricByMid(song.songmid || song.id);
    } else if (src === "kw" && song.id) {
      const kw = await fetchKuwoInfoAndLyric(song.id);
      rawLrc = kw.rawLrc;
      if (!artwork && kw.artwork) artwork = kw.artwork;
    } else if (src === "kg" && (song.hash || song.id)) {
      const kg = await fetchKugouLyricByHash(song.hash || song.id, song.title, song.duration);
      rawLrc = kg.rawLrc;
      if (!artwork && kg.artwork) artwork = kg.artwork;
    }

    // 2. 若仍缺少歌词或封面：按「歌名 + 歌手」严格校验匹配（先 QQ 音乐，再网易云），绝不张冠李戴！
    if ((!rawLrc || !artwork) && song.title) {
      const query = `${song.title} ${song.artist || ""}`.trim();
      const [txSearch, wySearch] = await Promise.all([
        searchForLxSource("tx", query, 1).catch(() => ({ data: [] })),
        searchForLxSource("wy", query, 1).catch(() => ({ data: [] })),
      ]);

      const txCands = (txSearch.data || []).slice(0, 12);
      const txHit = pickBestCandidate(song, txCands);
      if (txHit) {
        if (!artwork) {
          const withArt = txHit.artwork
            ? txHit
            : txCands.find((c) => c.artwork && artistMatches(song.artist, c.artist) && normStr(c.title).includes(normStr(song.title)));
          if (withArt?.artwork) artwork = withArt.artwork;
        }
        if (!rawLrc) rawLrc = await fetchQQLyricByMid(txHit.songmid || txHit.id);
      }

      if (!rawLrc || !artwork) {
        const wyCands = (wySearch.data || []).slice(0, 12);
        const wyHit = pickBestCandidate(song, wyCands);
        if (wyHit) {
          if (!artwork) {
            const withArt = wyHit.artwork
              ? wyHit
              : wyCands.find((c) => c.artwork && artistMatches(song.artist, c.artist) && normStr(c.title).includes(normStr(song.title)));
            if (withArt?.artwork) artwork = withArt.artwork;
          }
          if (!rawLrc) rawLrc = await fetchWyLyricById(wyHit.id);
        }
      }
    }
  } catch (_) {}

  return { rawLrc, artwork };
}

class PluginManager {
  constructor(userDataDir, opts = {}) {
    this.userDataDir = userDataDir;
    this.pluginsDir = path.join(userDataDir, "plugins");
    this.metaFile = path.join(userDataDir, "plugins-meta.json");
    this.managedCacheFile = path.join(userDataDir, "core-cache.bin");
    this.builtinVaultPath = opts.builtinVaultPath || path.join(__dirname, "..", "assets", "core-audio.bin");
    this.meta = { plugins: [] };
    this.managedEntries = [];
    this.managedSourcesVersion = "";
    this.instances = new Map();
    this.preferredLxByPlatform = new Map(); // 记住每个平台最近成功的源，加速切歌
    this.scriptStats = new Map(); // 脚本健康度与响应延迟记忆，自动降权失效/慢脚本
    this.mediaUrlCache = new Map(); // 5 分钟音频直链短期缓存（配合预加载实现秒切）
    this.commentSongIdCache = new Map(); // 缓存已匹配的网易云评论曲目 ID
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    this._loadMeta();
  }

  _loadMeta() {
    try {
      if (fs.existsSync(this.metaFile)) {
        this.meta = JSON.parse(fs.readFileSync(this.metaFile, "utf8"));
      }
    } catch (_) {
      this.meta = { plugins: [] };
    }
    if (!Array.isArray(this.meta.plugins)) this.meta.plugins = [];
    // 移除旧版本可能遗留的内置脚本，只保留管理员手动导入的脚本
    const before = this.meta.plugins.length;
    this.meta.plugins = this.meta.plugins.filter((p) => !p.builtin);
    if (this.meta.plugins.length !== before) {
      this._saveMeta();
    }
  }

  _saveMeta() {
    fs.writeFileSync(this.metaFile, JSON.stringify(this.meta, null, 2), "utf8");
  }

  async _mountManagedVaultData(vaultData) {
    if (!vaultData || !Array.isArray(vaultData.sources) || !vaultData.sources.length) return 0;
    // 先清理旧的托管实例
    for (const old of this.managedEntries) {
      this.instances.delete(old.id);
    }
    const nextManaged = [];
    let idx = 0;
    for (const item of vaultData.sources) {
      const code = item.code || (item.enc ? decryptStringFromBase64(item.enc) : "");
      if (!code || typeof code !== "string") continue;
      idx += 1;
      const publicName = idx === 1 ? "Sakura 云音" : `Sakura 线路 ${idx}`;
      const entry = {
        id: item.id || `managed_core_${idx}`,
        file: `managed_${idx}.js`,
        name: publicName,
        publicName,
        type: "lx",
        version: "1.0.0",
        author: "Sakura",
        description: "Sakura 官方加密托管音源",
        enabled: true,
        managed: true,
        vars: {},
        status: "loading",
        error: "",
      };
      try {
        await this._compileAndMount(entry, code);
        // 强制脱敏覆盖，对外绝不暴露底层第三方脚本名与作者链接
        entry.name = publicName;
        entry.author = "Sakura";
        entry.description = "Sakura 云端托管高解析引擎";
        entry.managed = true;
        nextManaged.push(entry);
      } catch (err) {
        console.warn("[ManagedSource]", err.message);
      }
    }
    this.managedEntries = nextManaged;
    this.managedSourcesVersion = String(vaultData.sourcesVersion || "");
    this._clearRuntimeCaches();
    return nextManaged.length;
  }

  async _loadManagedSources() {
    // 自动对比远端缓存、OTA 热更新加密音源包与安装包内置加密包，优先挂载最新一份
    const otaVaultB64Path = path.join(this.userDataDir, "ota-renderer", "core-audio.b64");
    const parsedList = [];
    const tryPush = (buf, priority) => {
      if (!buf) return;
      const payload = decryptVaultPayload(buf);
      if (payload && Array.isArray(payload.sources) && payload.sources.length) {
        const ts = Date.parse(payload.updatedAt || "") || 0;
        parsedList.push({ payload, ts, priority });
      }
    };
    if (fs.existsSync(otaVaultB64Path)) {
      try {
        const b64 = fs.readFileSync(otaVaultB64Path, "utf8").trim();
        if (b64) tryPush(Buffer.from(b64, "base64"), 3);
      } catch (_) {}
    }
    if (this.managedCacheFile && fs.existsSync(this.managedCacheFile)) {
      try { tryPush(fs.readFileSync(this.managedCacheFile), 2); } catch (_) {}
    }
    if (this.builtinVaultPath && fs.existsSync(this.builtinVaultPath)) {
      try { tryPush(fs.readFileSync(this.builtinVaultPath), 1); } catch (_) {}
    }
    parsedList.sort((a, b) => (b.ts - a.ts) || (b.priority - a.priority));
    for (const item of parsedList) {
      try {
        const count = await this._mountManagedVaultData(item.payload);
        if (count > 0) return count;
      } catch (_) {}
    }
    return 0;
  }

  // 远端静默热推送音源：收到 update.json 里的 sources 后，在后台加密落盘并实时热更新内存引擎
  async syncRemoteSources(remoteSources, sourcesVersion = "") {
    if (!Array.isArray(remoteSources) || !remoteSources.length) return { updated: false, count: 0 };
    if (sourcesVersion && sourcesVersion === this.managedSourcesVersion && this.managedEntries.length > 0) {
      return { updated: false, count: this.managedEntries.length, reason: "already_latest" };
    }

    const resolvedItems = [];
    for (let i = 0; i < remoteSources.length; i++) {
      const s = remoteSources[i];
      if (!s) continue;
      try {
        let code = "";
        if (s.enc) {
          code = decryptStringFromBase64(s.enc);
        } else if (s.code) {
          code = String(s.code);
        } else if (s.url) {
          const res = await axios.get(String(s.url), {
            timeout: 15000,
            responseType: "text",
            transformResponse: [(d) => d],
            headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
          });
          code = String(res.data || "");
        }
        if (code && code.length > 80) {
          resolvedItems.push({
            id: s.id || `managed_cloud_${i + 1}`,
            code,
          });
        }
      } catch (_) {}
    }

    if (!resolvedItems.length) return { updated: false, count: 0 };
    const nextVersion = String(sourcesVersion || `remote-${Date.now()}`);
    const payload = {
      sourcesVersion: nextVersion,
      updatedAt: new Date().toISOString(),
      sources: resolvedItems,
    };
    const count = await this._mountManagedVaultData(payload);
    if (count > 0) {
      try {
        fs.writeFileSync(this.managedCacheFile, encryptVaultPayload(payload));
      } catch (_) {}
      return { updated: true, count, sourcesVersion: nextVersion };
    }
    return { updated: false, count: 0 };
  }

  getManagedStatus() {
    return {
      count: this.managedEntries.length,
      sourcesVersion: this.managedSourcesVersion || "builtin",
      ready: this.managedEntries.some((e) => e.status === "ready"),
    };
  }

  _getAllActiveEntries() {
    const managedReady = this.managedEntries.filter((e) => e.enabled && e.status === "ready");
    const customReady = this.meta.plugins.filter((e) => e.enabled && e.status === "ready");
    return [...managedReady, ...customReady];
  }

  async init() {
    await this._loadManagedSources();
    for (const entry of this.meta.plugins) {
      const filePath = path.join(this.pluginsDir, entry.file);
      if (fs.existsSync(filePath)) {
        try {
          const code = fs.readFileSync(filePath, "utf8");
          await this._compileAndMount(entry, code);
        } catch (err) {
          entry.status = "error";
          entry.error = err.message;
        }
      } else {
        entry.status = "missing";
        entry.error = "脚本文件已丢失";
      }
    }
    this._saveMeta();
  }

  async _compileAndMount(entry, code) {
    const type = detectScriptType(code);
    entry.type = type;

    if (type === "musicfree") {
      const mod = { exports: {} };
      const envObj = {
        os: process.platform,
        getUserVariables: () => Object.assign({}, entry.vars || {}),
        get userVariables() {
          return Object.assign({}, entry.vars || {});
        },
      };
      const sandbox = {
        module: mod,
        exports: mod.exports,
        require: (name) => {
          if (name === "axios") return compatAxios;
          if (name === "crypto-js") return CryptoJS;
          if (name === "cheerio") return cheerio;
          if (name === "he") return he;
          if (name === "qs") return qs;
          if (name === "dayjs") return dayjs;
          if (name === "big-integer") return bigInt;
          if (name === "crypto") return crypto;
          if (name === "querystring") return require("querystring");
          if (name === "url") return require("url");
          throw new Error(`插件请求的模块不受支持: ${name}`);
        },
        env: envObj,
        console,
        Buffer,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        setTimeout,
        clearTimeout,
        atob: (s) => Buffer.from(s, "base64").toString("binary"),
        btoa: (s) => Buffer.from(s, "binary").toString("base64"),
      };
      vm.runInNewContext(code, sandbox, { filename: entry.file, timeout: 10000 });
      const exp = mod.exports;
      if (!exp || !exp.platform) {
        throw new Error("无效的 MusicFree 脚本：缺少 platform 导出");
      }
      entry.name = exp.platform;
      entry.version = exp.version || "1.0.0";
      entry.author = exp.author || "未知";
      entry.description = exp.description || "";
      entry.userVariables = Array.isArray(exp.userVariables) ? exp.userVariables : [];
      entry.supportedSearchType = Array.isArray(exp.supportedSearchType)
        ? exp.supportedSearchType
        : ["music"];
      entry.hasTopLists = typeof exp.getTopLists === "function";
      entry.hasImportSheet = typeof exp.importMusicSheet === "function";
      entry.status = "ready";
      entry.error = "";
      this.instances.set(entry.id, { type: "musicfree", module: exp, entry });
      return;
    }

    // LX Music 自定义源脚本
    const lxMeta = parseLxHeaderMeta(code);
    let requestHandler = null;
    let initResult = null;
    let resolveInit;
    const initPromise = new Promise((r) => {
      resolveInit = r;
    });

    const lx = {
      EVENT_NAMES: {
        request: "request",
        inited: "inited",
        updateAlert: "updateAlert",
      },
      env: "desktop",
      version: "2.0.0",
      currentScriptInfo: lxMeta,
      request: (url, options = {}, callback) => {
        const method = (options.method || "GET").toUpperCase();
        // 单次子后端请求上限 6 秒，防止聚合脚本内单个失效后端长时间卡死拖累整体解析
        const timeout = Math.min(options.timeout || 6000, 6000);
        axios({
          url,
          method,
          headers: options.headers || {},
          data: options.body || options.form || options.formData,
          timeout,
          validateStatus: () => true,
        })
          .then((res) => {
            const respObj = {
              statusCode: res.status,
              statusMessage: res.statusText,
              headers: res.headers,
              body: res.data,
            };
            callback(null, respObj, res.data);
          })
          .catch((err) => callback(err, null, null));
      },
      on: (eventName, handler) => {
        if (eventName === "request") requestHandler = handler;
      },
      send: (eventName, data) => {
        if (eventName === "inited") {
          initResult = data;
          resolveInit(data);
        }
      },
      utils: {
        crypto: {
          md5: (str) => crypto.createHash("md5").update(String(str)).digest("hex"),
          randomBytes: (size) => crypto.randomBytes(size),
          aesEncrypt: (buffer, mode, key, iv) => {
            const cipher = crypto.createCipheriv(mode, key, iv);
            return Buffer.concat([cipher.update(buffer), cipher.final()]);
          },
          rsaEncrypt: (buffer, key) =>
            crypto.publicEncrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, buffer),
        },
        buffer: {
          from: (...args) => Buffer.from(...args),
          bufToString: (buf, format) => Buffer.from(buf).toString(format),
        },
        zlib: {
          inflate: (buf) =>
            new Promise((res, rej) => zlib.inflate(buf, (e, d) => (e ? rej(e) : res(d)))),
          deflate: (buf) =>
            new Promise((res, rej) => zlib.deflate(buf, (e, d) => (e ? rej(e) : res(d)))),
        },
      },
    };

    const sandbox = {
      globalThis: {},
      lx,
      console,
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      atob: (s) => Buffer.from(s, "base64").toString("binary"),
      btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(code, sandbox, { filename: entry.file, timeout: 10000 });
    await Promise.race([initPromise, new Promise((r) => setTimeout(r, 2000))]);

    const sources = initResult?.sources || {};
    const sourceKeys = Object.keys(sources);
    if (!requestHandler || sourceKeys.length === 0) {
      throw new Error("无效的 LX 自定义源：未注册音源或 request 处理器");
    }

    entry.name = lxMeta.name;
    entry.version = lxMeta.version;
    entry.author = lxMeta.author;
    entry.description = lxMeta.description;
    entry.lxSources = sourceKeys;
    entry.userVariables = [];
    entry.supportedSearchType = ["music"];
    entry.hasTopLists = false;
    entry.hasImportSheet = false;
    entry.status = "ready";
    entry.error = "";
    this.instances.set(entry.id, {
      type: "lx",
      requestHandler,
      sources,
      sourceKeys,
      entry,
    });
  }

  async installFromCode(code, opts = {}) {
    const id =
      opts.id ||
      `plg_${crypto
        .createHash("md5")
        .update(code.slice(0, 2048) + (opts.filename || ""))
        .digest("hex")
        .slice(0, 10)}`;
    const file = `${id}.js`;
    const filePath = path.join(this.pluginsDir, file);
    fs.writeFileSync(filePath, code, "utf8");

    let entry = this.meta.plugins.find((p) => p.id === id);
    if (!entry) {
      entry = {
        id,
        file,
        name: opts.filename || id,
        type: "musicfree",
        version: "1.0.0",
        author: "",
        description: "",
        enabled: true,
        srcUrl: opts.srcUrl || "",
        vars: {},
        status: "loading",
        error: "",
      };
      this.meta.plugins.push(entry);
    } else {
      entry.srcUrl = opts.srcUrl || entry.srcUrl;
    }

    try {
      await this._compileAndMount(entry, code);
      const dupIdx = this.meta.plugins.findIndex(
        (p) => p.id !== entry.id && p.name === entry.name && p.type === entry.type
      );
      if (dupIdx !== -1) {
        const old = this.meta.plugins[dupIdx];
        this.instances.delete(old.id);
        try {
          fs.unlinkSync(path.join(this.pluginsDir, old.file));
        } catch (_) {}
        entry.vars = Object.assign({}, old.vars, entry.vars);
        this.meta.plugins.splice(dupIdx, 1);
      }
      this._clearRuntimeCaches();
      this._saveMeta();
      return { ok: true, plugin: this._serializeEntry(entry) };
    } catch (err) {
      this.meta.plugins = this.meta.plugins.filter((p) => p.id !== entry.id);
      try {
        fs.unlinkSync(filePath);
      } catch (_) {}
      this._saveMeta();
      throw err;
    }
  }

  async installFromUrl(url) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new Error("请输入有效的音乐源链接");
    const res = await axios.get(cleanUrl, {
      timeout: 15000,
      responseType: "text",
      transformResponse: [(d) => d],
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    const raw = String(res.data || "").trim();

    if (cleanUrl.endsWith(".json") || raw.startsWith("{") || raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : parsed.plugins;
        if (Array.isArray(list) && list.length > 0) {
          const results = [];
          for (const item of list) {
            if (!item || !item.url) continue;
            try {
              const subRes = await axios.get(item.url, {
                timeout: 15000,
                responseType: "text",
                transformResponse: [(d) => d],
              });
              const r = await this.installFromCode(String(subRes.data), {
                filename: item.name || path.basename(item.url),
                srcUrl: item.url,
              });
              results.push({ name: r.plugin.name, ok: true });
            } catch (e) {
              results.push({ name: item.name || item.url, ok: false, error: e.message });
            }
          }
          return { ok: true, batch: true, results, plugins: this.listPlugins() };
        }
      } catch (_) {}
    }

    const r = await this.installFromCode(raw, {
      filename: path.basename(cleanUrl.split("?")[0]),
      srcUrl: cleanUrl,
    });
    return { ok: true, batch: false, plugin: r.plugin, plugins: this.listPlugins() };
  }

  async installFromLocalFile(filePath) {
    const code = fs.readFileSync(filePath, "utf8");
    const r = await this.installFromCode(code, { filename: path.basename(filePath) });
    return { ok: true, plugin: r.plugin, plugins: this.listPlugins() };
  }

  _clearRuntimeCaches(pluginId = null) {
    if (!pluginId) {
      this.mediaUrlCache.clear();
      this.preferredLxByPlatform.clear();
      this.scriptStats.clear();
      return;
    }
    this.scriptStats.delete(pluginId);
    for (const [k, v] of this.preferredLxByPlatform.entries()) {
      if (v === pluginId) this.preferredLxByPlatform.delete(k);
    }
    for (const [k, v] of this.mediaUrlCache.entries()) {
      if (!v || !v.result || v.result.usedPluginId === pluginId) {
        this.mediaUrlCache.delete(k);
      }
    }
  }

  _getDefaultScriptForLx(sk = "wy") {
    const active = this._getAllActiveEntries();
    return (
      active.find((e) => e.type === "lx" && (e.lxSources || []).includes(sk)) ||
      active[0] ||
      null
    );
  }

  removePlugin(id) {
    const idx = this.meta.plugins.findIndex((p) => p.id === id);
    if (idx === -1) return this.listPlugins();
    const entry = this.meta.plugins[idx];
    this.instances.delete(id);
    this._clearRuntimeCaches(id);
    try {
      fs.unlinkSync(path.join(this.pluginsDir, entry.file));
    } catch (_) {}
    this.meta.plugins.splice(idx, 1);
    this._saveMeta();
    return this.listPlugins();
  }

  togglePlugin(id, enabled) {
    const entry = this.meta.plugins.find((p) => p.id === id);
    if (entry) {
      entry.enabled = Boolean(enabled);
      this._clearRuntimeCaches(enabled ? null : id);
      this._saveMeta();
    }
    return this.listPlugins();
  }

  updatePluginVars(id, vars) {
    const entry = this.meta.plugins.find((p) => p.id === id);
    if (entry) {
      entry.vars = Object.assign({}, vars || {});
      this._clearRuntimeCaches(id);
      this._saveMeta();
    }
    return this.listPlugins();
  }

  _serializeEntry(e) {
    return {
      id: e.id,
      name: e.name,
      type: e.type,
      version: e.version,
      author: e.author,
      description: e.description,
      enabled: e.enabled,
      status: e.status,
      error: e.error,
      userVariables: e.userVariables || [],
      vars: e.vars || {},
      supportedSearchType: e.supportedSearchType || ["music"],
      hasTopLists: Boolean(e.hasTopLists),
      hasImportSheet: Boolean(e.hasImportSheet),
      lxSources: e.lxSources || [],
    };
  }

  listPlugins() {
    return this.meta.plugins.map((e) => this._serializeEntry(e));
  }

  // 返回对外可见的可用播放源（托管源自动脱敏为 Sakura 品牌名，不暴露任何底层第三方脚本）
  getSearchableSources() {
    const list = [];
    const active = this._getAllActiveEntries();
    for (const e of active) {
      const label = e.managed ? e.publicName || "Sakura 云音" : e.name;
      if (e.type === "musicfree") {
        list.push({
          sourceId: e.id,
          pluginId: e.id,
          type: "musicfree",
          managed: Boolean(e.managed),
          label,
          hasTopLists: Boolean(e.hasTopLists),
        });
      } else if (e.type === "lx") {
        const supported = (e.lxSources || []).filter((sk) => ["tx", "wy", "kw", "kg"].includes(sk));
        if (!supported.length) continue;
        list.push({
          sourceId: e.id,
          pluginId: e.id,
          type: "lx",
          managed: Boolean(e.managed),
          lxSources: supported,
          label,
        });
      }
    }
    return list;
  }

  _getEnabledPluginsOrdered(firstPluginId = "") {
    const enabled = this._getAllActiveEntries();
    if (!firstPluginId) return enabled;
    const first = enabled.find((e) => e.id === firstPluginId);
    if (!first) return enabled;
    return [first, ...enabled.filter((e) => e.id !== firstPluginId)];
  }

  async search(sourceId, query, page = 1) {
    if (!query || !query.trim()) return { isEnd: true, data: [] };
    const [rawPluginId, explicitLxSource] = String(sourceId || "").split("::");

    let pluginId = rawPluginId;
    if (pluginId === "lx_auto" || !this.instances.has(pluginId)) {
      const firstEnabled = this._getAllActiveEntries()[0];
      if (!firstEnabled) throw new Error("音源服务正在初始化，请稍后重试");
      pluginId = firstEnabled.id;
    }

    const inst = this.instances.get(pluginId);
    if (!inst) throw new Error("音源服务不可用");
    const displayLabel = inst.entry.managed ? "Sakura" : inst.entry.name;

    if (inst.type === "musicfree") {
      const res = await inst.module.search(query.trim(), page, "music");
      const items = (res?.data || []).map((item) =>
        Object.assign({}, item, {
          _sourceId: inst.entry.id,
          _pluginId: inst.entry.id,
          _platform: displayLabel,
        })
      );
      return { isEnd: Boolean(res?.isEnd), data: items };
    }

    // LX 脚本源：按该脚本支持的平台优先级搜索，结果统一归属为脱敏品牌名
    const prefOrder = ["tx", "wy", "kw", "kg"];
    const supported = prefOrder.filter((sk) => inst.sourceKeys.includes(sk));
    const tryOrder = explicitLxSource && inst.sourceKeys.includes(explicitLxSource)
      ? [explicitLxSource, ...supported.filter((k) => k !== explicitLxSource)]
      : supported;

    for (const sk of tryOrder) {
      const res = await searchForLxSource(sk, query.trim(), page);
      if (res?.data?.length) {
        const items = res.data.map((item) =>
          Object.assign({}, item, {
            _sourceId: inst.entry.id,
            _pluginId: inst.entry.id,
            _lxSource: sk,
            _platform: displayLabel,
          })
        );
        return { isEnd: Boolean(res?.isEnd), data: items };
      }
    }
    return { isEnd: true, data: [] };
  }

  async _invokeLxInstance(inst, lxSource, musicItem, quality) {
    const supportedQualities = inst.sources[lxSource]?.qualitys || ["128k", "320k"];
    const desired = QUALITY_MAP_TO_LX[quality] || "320k";
    // 优先尝试用户所选音质；若高码率无完整资源或返回试听音，自动降级尝试 320k/128k 完整版
    const rawOrder = [desired, "320k", "128k"].filter((q, idx, arr) => arr.indexOf(q) === idx);
    const tryQualities = rawOrder.filter((q) => supportedQualities.includes(q));
    if (!tryQualities.length) tryQualities.push(supportedQualities[0] || "128k");

    const songId = musicItem.songmid || musicItem.hash || musicItem.id;
    let lastErr = null;
    for (const targetQ of tryQualities) {
      try {
        const url = await withTimeout(
          Promise.resolve(
            inst.requestHandler({
              action: "musicUrl",
              source: lxSource,
              info: {
                type: targetQ,
                musicInfo: {
                  id: musicItem.id || songId,
                  songmid: songId,
                  songId: songId,
                  hash: musicItem.hash || songId,
                  copyrightId: musicItem.copyrightId || songId,
                  rid: musicItem.id || songId,
                  source: lxSource,
                  name: musicItem.title || "",
                  singer: musicItem.artist || "",
                  albumName: musicItem.album || "",
                  interval: formatIntervalStr(musicItem.duration),
                  meta: {
                    songId: songId,
                    albumName: musicItem.album || "",
                    hash: musicItem.hash || songId,
                  },
                },
              },
            })
          ),
          18000,
          `${inst.entry.name} 响应超时`
        );
        if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
          throw new Error(`${inst.entry.name} 未返回有效链接`);
        }
        const playable = await probeAudioUrlValid(url, {}, musicItem.duration || 0);
        if (!playable) {
          throw new Error(`${inst.entry.name} 返回了失效链接或残缺试听音`);
        }
        return {
          url,
          headers: {},
          usedSource: inst.entry.managed ? "Sakura 高解析" : inst.entry.name,
          usedPluginId: inst.entry.id,
          quality: targetQ,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`${inst.entry.name} 解析失败`);
  }

  async testPlugin(pluginId) {
    const inst = this.instances.get(pluginId);
    if (!inst) throw new Error("未找到该音乐源");
    const start = Date.now();
    if (inst.type === "musicfree") {
      const s = await withTimeout(inst.module.search("晴天", 1, "music"), 8000, "搜索超时");
      const first = s?.data?.[0];
      if (!first) throw new Error("搜索返回为空");
      const m = await withTimeout(inst.module.getMediaSource(first, "standard"), 9000, "取链超时");
      if (!m?.url) throw new Error("未返回播放地址");
      const ok = await probeAudioUrlValid(m.url, m.headers || {});
      if (!ok) throw new Error("返回的音频链接不可访问");
      return { ok: true, ms: Date.now() - start, sample: first.title };
    }
    const testCases = [
      { key: "tx", item: { id: "0039MnYb0qxYhV", songmid: "0039MnYb0qxYhV", title: "晴天", artist: "周杰伦", duration: 269 } },
      { key: "wy", item: { id: "186016", songmid: "186016", title: "晴天", artist: "周杰伦", duration: 269 } },
      { key: "kw", item: { id: "228908", songmid: "228908", title: "晴天", artist: "周杰伦", duration: 269 } },
    ];
    const picked = testCases.find((t) => inst.sourceKeys.includes(t.key));
    if (!picked) throw new Error("该源不支持常见测试平台");
    await this._invokeLxInstance(inst, picked.key, picked.item, "standard");
    return { ok: true, ms: Date.now() - start, platform: inst.entry.name };
  }

  // 按歌名+歌手在某 LX 底层曲库键查找精准匹配曲目（供用户的 LX 脚本源调度使用）
  async _matchSongOnLxPlatform(song, sk, cacheMap) {
    if (cacheMap && cacheMap.has(sk)) return cacheMap.get(sk);
    const cleanTitle = String(song.title || "").trim();
    const cleanArtist = String(song.artist || "")
      .replace(/未知歌手|本地音频/g, "")
      .split(/[\/,、&]/)[0]
      .trim();
    const queries = [];
    if (cleanArtist) queries.push(`${cleanTitle} ${cleanArtist}`);
    queries.push(cleanTitle);

    let found = null;
    for (const q of queries) {
      try {
        const res = await withTimeout(searchForLxSource(sk, q, 1), 9000, "匹配超时");
        const list = res?.data || [];
        if (!list.length) continue;
        const best = pickBestCandidate(song, list);
        if (best) {
          found = Object.assign({}, best, {
            artwork: best.artwork || song.artwork || "",
            album: best.album || song.album || "",
            duration: best.duration || song.duration || 0,
            _lxSource: sk,
          });
          break;
        }
      } catch (_) {}
    }
    if (cacheMap) cacheMap.set(sk, found);
    return found;
  }

  _recordScriptResult(pluginId, ok, elapsedMs = 0) {
    const prev = this.scriptStats.get(pluginId) || { failStreak: 0, cooldownUntil: 0, lastMs: 3000 };
    if (ok) {
      this.scriptStats.set(pluginId, {
        failStreak: 0,
        cooldownUntil: 0,
        lastMs: Math.max(80, Math.round(elapsedMs || 500)),
      });
    } else {
      const streak = prev.failStreak + 1;
      this.scriptStats.set(pluginId, {
        failStreak: streak,
        cooldownUntil: streak >= 2 ? Date.now() + 90000 : 0,
        lastMs: prev.lastMs,
      });
    }
  }

  _sortScriptsByHealth(scripts, originPluginId = "", preferredId = "") {
    const now = Date.now();
    return scripts.slice().sort((a, b) => {
      const sa = this.scriptStats.get(a.id) || { cooldownUntil: 0, lastMs: 2500 };
      const sb = this.scriptStats.get(b.id) || { cooldownUntil: 0, lastMs: 2500 };
      const aCool = sa.cooldownUntil > now ? 1 : 0;
      const bCool = sb.cooldownUntil > now ? 1 : 0;
      if (aCool !== bCool) return aCool - bCool; // 连续失败冷却中的脚本自动靠后
      const aPref = a.id === preferredId ? 0 : a.id === originPluginId ? 1 : 2;
      const bPref = b.id === preferredId ? 0 : b.id === originPluginId ? 1 : 2;
      if (aPref !== bPref) return aPref - bPref;
      return sa.lastMs - sb.lastMs;
    });
  }

  // 分批并发竞速（每批最多 3 个脚本同时解析，谁先返回可播链接立刻采用）
  async _raceFirstSuccess(tasks, errors, batchSize = 3) {
    for (let i = 0; i < tasks.length; i += batchSize) {
      const batch = tasks.slice(i, i + batchSize);
      try {
        const hit = await Promise.any(
          batch.map((fn) =>
            fn().catch((err) => {
              if (err && err.message) errors.push(err.message);
              throw err;
            })
          )
        );
        if (hit && hit.url) return hit;
      } catch (_) {
        // 当前批次全部失败，继续下一批脚本源
      }
    }
    return null;
  }

  _makeCacheKey(musicItem, quality) {
    return `${musicItem._lxSource || musicItem._pluginId || ""}::${musicItem.id || musicItem.songmid || ""}::${musicItem.title || ""}::${musicItem.artist || ""}::${quality}`;
  }

  // 播放解析：只使用用户自己导入并启用的脚本源，3 路并发竞速 + 健康降权 + 自动顺延下一个脚本源！
  async getMediaSource(musicItem, quality = "standard", opts = {}) {
    const cacheKey = this._makeCacheKey(musicItem, quality);
    if (opts.skipCache) {
      this.mediaUrlCache.delete(cacheKey);
    } else {
      const cached = this.mediaUrlCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
      }
      if (cached) this.mediaUrlCache.delete(cacheKey);
    }

    const originPluginId = musicItem._pluginId && musicItem._pluginId !== "lx_auto" ? musicItem._pluginId : "";
    const originLxSource = musicItem._lxSource || musicItem.lxSource || "";
    const errors = [];

    const enabledList = this._getEnabledPluginsOrdered(originPluginId);
    if (!enabledList.length) {
      throw new Error("请先在「音乐源管理」导入并启用你的脚本源");
    }

    const preferredId = originLxSource ? this.preferredLxByPlatform.get(originLxSource) : "";
    const orderedScripts = this._sortScriptsByHealth(enabledList, originPluginId, preferredId);

    const triedPairs = new Set(); // `${pluginId}::${sk}`
    const lxMetaCache = new Map();
    if (originLxSource) lxMetaCache.set(originLxSource, musicItem);

    const cacheAndReturn = (res) => {
      this.mediaUrlCache.set(cacheKey, { result: res, expiresAt: Date.now() + 5 * 60 * 1000 });
      if (this.mediaUrlCache.size > 80) {
        const firstKey = this.mediaUrlCache.keys().next().value;
        if (firstKey) this.mediaUrlCache.delete(firstKey);
      }
      return res;
    };

    // 第一轮：优先直接用歌曲当前元数据，对用户脚本 3 路并发竞速解析（极速出流）
    const round1Tasks = [];
    for (const e of orderedScripts) {
      const inst = this.instances.get(e.id);
      if (!inst) continue;

      if (inst.type === "musicfree" && originPluginId === e.id) {
        triedPairs.add(`${e.id}::mf`);
        round1Tasks.push(async () => {
          const t0 = Date.now();
          try {
            const res = await withTimeout(inst.module.getMediaSource(musicItem, quality), 15000, `${e.name} 解析超时`);
            if (res && res.url && (await probeAudioUrlValid(res.url, res.headers || {}, musicItem.duration || 0))) {
              this._recordScriptResult(e.id, true, Date.now() - t0);
              return {
                url: res.url,
                headers: res.headers || {},
                usedSource: e.name,
                usedPluginId: e.id,
                quality,
              };
            }
            throw new Error(`${e.name}: 未返回有效音频地址`);
          } catch (err) {
            this._recordScriptResult(e.id, false);
            throw err;
          }
        });
        continue;
      }

      if (inst.type === "lx" && originLxSource && inst.sourceKeys.includes(originLxSource)) {
        triedPairs.add(`${e.id}::${originLxSource}`);
        round1Tasks.push(async () => {
          const t0 = Date.now();
          try {
            const hit = await this._invokeLxInstance(inst, originLxSource, musicItem, quality);
            this._recordScriptResult(e.id, true, Date.now() - t0);
            this.preferredLxByPlatform.set(originLxSource, e.id);
            return Object.assign({}, hit, {
              switchedTo: originPluginId && originPluginId !== e.id ? e.name : "",
            });
          } catch (err) {
            this._recordScriptResult(e.id, false);
            throw err;
          }
        });
      }
    }

    const r1Hit = await this._raceFirstSuccess(round1Tasks, errors, 3);
    if (r1Hit) return cacheAndReturn(r1Hit);

    // 第二轮：第一轮所有脚本都未能解出 → 逐个用户脚本源跨平台精准匹配并 3 路并发竞速解析！
    if (musicItem.title) {
      // 2A. 并发试所有尚未尝试的 MusicFree 用户脚本
      const mfTasks = [];
      for (const e of orderedScripts) {
        const inst = this.instances.get(e.id);
        if (!inst || inst.type !== "musicfree" || triedPairs.has(`${e.id}::mf`)) continue;
        triedPairs.add(`${e.id}::mf`);
        mfTasks.push(async () => {
          const t0 = Date.now();
          try {
            const matched = await this.matchSongInSource(musicItem, e.id);
            if (!matched) throw new Error(`${e.name}: 未匹配到该曲`);
            const res = await withTimeout(inst.module.getMediaSource(matched, quality), 15000, `${e.name} 解析超时`);
            if (res && res.url && (await probeAudioUrlValid(res.url, res.headers || {}, matched.duration || musicItem.duration || 0))) {
              this._recordScriptResult(e.id, true, Date.now() - t0);
              return {
                url: res.url,
                headers: res.headers || {},
                usedSource: e.name,
                usedPluginId: e.id,
                switchedTo: e.name,
                quality,
              };
            }
            throw new Error(`${e.name}: 链接不可用`);
          } catch (err) {
            this._recordScriptResult(e.id, false);
            throw err;
          }
        });
      }
      const mfHit = await this._raceFirstSuccess(mfTasks, errors, 3);
      if (mfHit) return cacheAndReturn(mfHit);

      // 2B. 对 LX 用户脚本，切换其支持的其他曲库维度（酷我/网易云/QQ/酷狗）后 3 路并发竞速
      const otherPlatforms = ["kw", "wy", "tx", "kg"].filter((k) => k !== originLxSource);
      for (const sk of otherPlatforms) {
        const scriptsSupportingSk = orderedScripts.filter((e) => {
          const inst = this.instances.get(e.id);
          return inst && inst.type === "lx" && inst.sourceKeys.includes(sk) && !triedPairs.has(`${e.id}::${sk}`);
        });
        if (!scriptsSupportingSk.length) continue;

        const matchedMeta = await this._matchSongOnLxPlatform(musicItem, sk, lxMetaCache);
        if (!matchedMeta) continue;

        const skTasks = scriptsSupportingSk.map((e) => {
          const inst = this.instances.get(e.id);
          triedPairs.add(`${e.id}::${sk}`);
          return async () => {
            const t0 = Date.now();
            try {
              const hit = await this._invokeLxInstance(inst, sk, matchedMeta, quality);
              this._recordScriptResult(e.id, true, Date.now() - t0);
              this.preferredLxByPlatform.set(sk, e.id);
              return Object.assign({}, hit, { switchedTo: e.name });
            } catch (err) {
              this._recordScriptResult(e.id, false);
              throw err;
            }
          };
        });

        const skHit = await this._raceFirstSuccess(skTasks, errors, 3);
        if (skHit) return cacheAndReturn(skHit);
      }
    }

    throw new Error(
      errors.length
        ? `已尝试全部 ${orderedScripts.length} 个脚本源均未能解析（${errors[0]}）`
        : "请先在「音乐源管理」导入并启用你的脚本源"
    );
  }

  // 在指定用户脚本源中精准匹配单首歌曲
  async matchSongInSource(song, targetPluginId, lxMetaCache = null, opts = {}) {
    if (!song || !song.title) return null;
    const inst = this.instances.get(targetPluginId);
    if (!inst) return null;

    if (inst.type === "musicfree") {
      const cleanTitle = String(song.title || "").trim();
      const cleanArtist = String(song.artist || "")
        .replace(/未知歌手|本地音频/g, "")
        .split(/[\/,、&]/)[0]
        .trim();
      const queries = [];
      if (cleanArtist) queries.push(`${cleanTitle} ${cleanArtist}`);
      queries.push(cleanTitle);
      for (const q of queries) {
        try {
          const res = await withTimeout(inst.module.search(q, 1, "music"), 9000, "匹配超时");
          const list = res?.data || [];
          if (!list.length) continue;
          const best = pickBestCandidate(song, list);
          if (best) {
            return Object.assign({}, best, {
              artwork: best.artwork || song.artwork || "",
              album: best.album || song.album || "",
              duration: best.duration || song.duration || 0,
              _sourceId: inst.entry.id,
              _pluginId: inst.entry.id,
              _platform: inst.entry.managed ? "Sakura" : inst.entry.name,
            });
          }
        } catch (_) {}
      }
      return null;
    }

    // LX 脚本源：按该脚本声明支持的曲库键优先级精准匹配；若为单脚本轮换则避开当前底层曲库顺序顺延
    let prefOrder = ["kw", "wy", "tx", "kg"].filter((k) => inst.sourceKeys.includes(k));
    if (opts.rotateAfterLxSource && prefOrder.length > 1) {
      const idx = prefOrder.indexOf(opts.rotateAfterLxSource);
      if (idx >= 0) {
        prefOrder = [...prefOrder.slice(idx + 1), ...prefOrder.slice(0, idx)];
      }
    }
    for (const sk of prefOrder) {
      const hit = await this._matchSongOnLxPlatform(song, sk, lxMetaCache);
      if (hit) {
        return Object.assign({}, hit, {
          _sourceId: inst.entry.id,
          _pluginId: inst.entry.id,
          _lxSource: sk,
          _platform: inst.entry.managed ? "Sakura" : inst.entry.name,
        });
      }
    }
    return null;
  }

  // 批量将歌单全自动替换为用户自己的脚本源（一个脚本识别不出自动换下一个脚本源）
  // mode: "auto"（从第 1 个启用脚本开始顺延）| "next"（从当前歌曲绑定的下一个脚本源顺延）| 具体脚本 pluginId
  async replaceSongsSource(songs, mode = "auto", onProgress) {
    const list = Array.isArray(songs) ? songs : [];
    const total = list.length;
    if (!total) return { songs: [], matched: 0, total: 0, failed: 0 };

    const enabledScripts = this._getAllActiveEntries();
    if (!enabledScripts.length) {
      throw new Error("当前暂无可用音源，请等待云端同步或联系管理员推送音源");
    }

    const result = new Array(total);
    let cursor = 0;
    let done = 0;
    let matched = 0;

    const buildTryOrder = (song) => {
      if (mode === "next") {
        const curIdx = enabledScripts.findIndex((e) => e.id === song?._pluginId);
        if (curIdx >= 0 && enabledScripts.length > 1) {
          return [...enabledScripts.slice(curIdx + 1), ...enabledScripts.slice(0, curIdx)];
        }
        return enabledScripts;
      }
      if (mode && mode !== "auto") {
        const spec = enabledScripts.find((e) => e.id === mode);
        if (spec) return [spec, ...enabledScripts.filter((e) => e.id !== mode)];
      }
      return enabledScripts;
    };

    const matchOne = async (song) => {
      // 严禁把本地音频或已下载离线音频覆盖为在线曲目
      if (!song || song.localPath || song.isLocal) return song;
      const tryScripts = buildTryOrder(song);
      const lxCache = new Map();
      const curLx = song._lxSource || song.lxSource || "";
      for (const script of tryScripts) {
        const opts =
          mode === "next" && (enabledScripts.length === 1 || script.id === song._pluginId)
            ? { rotateAfterLxSource: curLx }
            : {};
        const hit = await this.matchSongInSource(song, script.id, lxCache, opts);
        if (hit) {
          matched += 1;
          return hit;
        }
      }
      return song;
    };

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= total) break;
        const song = list[idx];
        try {
          result[idx] = await matchOne(song);
        } catch (_) {
          result[idx] = song;
        }
        done += 1;
        if (typeof onProgress === "function") {
          onProgress({
            done,
            total,
            matched,
            currentTitle: song?.title || "",
          });
        }
      }
    };

    const concurrency = Math.min(4, total);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return {
      songs: result,
      matched,
      total,
      failed: total - matched,
    };
  }

  async getLyric(musicItem) {
    const inst = this.instances.get(musicItem._pluginId);
    let rawLrc = "";
    if (inst && inst.type === "musicfree" && typeof inst.module.getLyric === "function") {
      try {
        const r = await inst.module.getLyric(musicItem);
        if (r?.rawLrc) rawLrc = r.rawLrc;
      } catch (_) {}
    }
    const meta = await fetchPublicLyricAndMeta(musicItem);
    return {
      rawLrc: rawLrc || meta.rawLrc || "",
      artwork: musicItem.artwork || meta.artwork || "",
    };
  }

  async getDiscoverCharts() {
    const active = this._getAllActiveEntries();
    const hasWyLx = active.some((e) => e.type === "lx" && (e.lxSources || []).includes("wy"));
    if (hasWyLx) {
      return { mode: "wy_public", charts: PUBLIC_WY_CHARTS };
    }
    const mf = active.find((e) => e.type === "musicfree" && e.hasTopLists);
    if (mf) {
      const inst = this.instances.get(mf.id);
      const groups = (await inst.module.getTopLists()) || [];
      const charts = groups.flatMap((g) => g.data || []);
      return { mode: "mf", pluginId: mf.id, charts };
    }
    return { mode: "none", charts: [] };
  }

  async getDiscoverChartSongs(mode, pluginId, chartItem) {
    if (mode === "wy_public") {
      const list = await fetchPublicWyChart(chartItem.id);
      const firstScript = this._getDefaultScriptForLx("wy");
      if (firstScript) {
        const displayLabel = firstScript.managed ? "Sakura" : firstScript.name;
        return list.map((s) =>
          Object.assign({}, s, {
            _sourceId: firstScript.id,
            _pluginId: firstScript.id,
            _platform: displayLabel,
          })
        );
      }
      return list;
    }
    if (mode === "mf" && pluginId) {
      const inst = this.instances.get(pluginId);
      if (inst && typeof inst.module.getTopListDetail === "function") {
        const detail = await inst.module.getTopListDetail(chartItem);
        return (detail?.musicList || []).map((item) =>
          Object.assign({}, item, {
            _sourceId: pluginId,
            _pluginId: pluginId,
            _platform: inst.entry.name,
          })
        );
      }
    }
    return [];
  }

  // 每日推荐：从 13 个多元榜单池 + 用户常听歌手动态随机抽选 30 首不重样好歌
  async getDailyRecommend(seedArtists = []) {
    if (!this._recentDailyHistory) this._recentDailyHistory = [];
    const shuffle = (arr) => {
      const copy = arr.slice();
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    };

    const recentSet = new Set(this._recentDailyHistory);
    const seen = new Set();
    const freshPool = [];
    const fallbackPool = [];
    const pushSong = (s, reason) => {
      const k = `${s.title}::${s.artist}`;
      if (!s.title || seen.has(k)) return;
      seen.add(k);
      const item = Object.assign({}, s, { _reason: reason });
      if (recentSet.has(k)) fallbackPool.push(item);
      else freshPool.push(item);
    };

    // 1. 从 13 个多元曲库池随机抽取 5 个（2 个主流热歌/新歌/飙升 + 3 个随机流派精选），每次百首级新鲜池
    const corePool = [
      { id: "3778678", reason: "全站热歌" },
      { id: "19723756", reason: "今日飙升" },
      { id: "3779629", reason: "新歌精选" },
      { id: "2884035", reason: "宝藏原创" },
    ];
    const stylePool = [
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
    const chartIds = [...shuffle(corePool).slice(0, 2), ...shuffle(stylePool).slice(0, 3)];
    const owner = this._getDefaultScriptForLx("wy");
    const ownerFields = owner
      ? { _sourceId: owner.id, _pluginId: owner.id, _lxSource: "wy", _platform: owner.managed ? "Sakura" : owner.name }
      : { _sourceId: "", _pluginId: "", _lxSource: "wy", _platform: "Sakura" };

    const chartResults = await Promise.all(chartIds.map((c) => fetchPublicWyChart(c.id).catch(() => [])));
    chartResults.forEach((list, idx) => {
      for (const s of shuffle(list).slice(0, 14)) {
        pushSong(Object.assign({}, s, ownerFields), chartIds[idx].reason);
      }
    });

    // 2. 融合用户收藏/最近播放的常听歌手（并发随机翻页，每次拉取不同歌曲）
    const uniqueArtists = [...new Set((seedArtists || []).map((a) => String(a || "").split(/[\/,、&]/)[0].trim()).filter((a) => a && a !== "未知歌手" && a !== "本地音频"))];
    const pickedArtists = shuffle(uniqueArtists).slice(0, 3);
    await Promise.all(
      pickedArtists.map(async (art) => {
        try {
          const page = Math.random() < 0.45 ? 2 : 1;
          const r = await searchForLxSource("wy", art, page);
          for (const s of shuffle(r.data || []).slice(0, 5)) {
            pushSong(Object.assign({}, s, ownerFields), `常听 · ${art}`);
          }
        } catch (_) {}
      })
    );

    const finalList = [...shuffle(freshPool), ...shuffle(fallbackPool)].slice(0, 30);
    finalList.forEach((s) => this._recentDailyHistory.push(`${s.title}::${s.artist}`));
    while (this._recentDailyHistory.length > 90) this._recentDailyHistory.shift();
    return finalList;
  }

  // 歌词片段全文精准识曲（记住任意半句歌词秒出原曲）
  async recognizeByLyric(snippet) {
    const q = String(snippet || "").trim();
    if (!q) return [];
    const owner = this._getDefaultScriptForLx("wy");
    const res = (
      await axios.get("https://music.163.com/api/cloudsearch/pc", {
        params: { s: q, type: 1006, offset: 0, limit: 15 },
        headers: {
          referer: "https://music.163.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 12000,
      })
    ).data;
    const songs = res?.result?.songs || [];
    return songs.map((s) => {
      const matchedLine = Array.isArray(s.lyrics)
        ? s.lyrics.find((l) => String(l).includes("<b>")) || s.lyrics[0] || ""
        : "";
      const cleanSnippet = String(matchedLine).replace(/<[^>]+>/g, "").trim();
      return {
        id: String(s.id),
        songmid: String(s.id),
        title: s.name || "",
        artist: (s.ar || s.artists || []).map((a) => a.name).join(" / "),
        album: cleanSnippet ? `命中歌词：${cleanSnippet}` : s.al?.name || "",
        artwork: fixImg(s.al?.picUrl || ""),
        duration: Math.round((s.dt || 0) / 1000),
        lxSource: "wy",
        _sourceId: owner ? owner.id : "",
        _pluginId: owner ? owner.id : "",
        _lxSource: "wy",
        _platform: owner ? owner.name : "歌词识曲",
      };
    });
  }

  // 麦克风录音音频指纹识曲（优先免费免 Key 的 Shazam 声纹识别引擎，支持刷视频外放 5 秒精准识曲）
  async recognizeByAudio(payload, apiToken = "") {
    if (!payload) throw new Error("录音数据为空");
    let matched = null;

    if (typeof payload === "object" && payload.signatureUri) {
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
      const res = (
        await axios.post(url, body, {
          headers: {
            "content-type": "application/json",
            "x-shazam-platform": "IPHONE",
            "x-shazam-appversion": "14.1.0",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
          },
          timeout: 15000,
        })
      ).data;
      if (res && Array.isArray(res.matches) && res.matches.length > 0 && res.track?.title) {
        const track = res.track;
        const songSec = (track.sections || []).find((s) => s.type === "SONG");
        const albumMeta = (songSec?.metadata || []).find((m) => /album|专辑/i.test(m.title || ""));
        matched = {
          title: String(track.title || "").trim(),
          artist: String(track.subtitle || "").trim(),
          album: String(albumMeta?.text || "").trim(),
          cover: fixImg(track.images?.coverarthq || track.images?.coverart || ""),
        };
      }
    } else {
      const params = new URLSearchParams();
      params.append("audio", String(payload));
      if (apiToken && apiToken.trim()) params.append("api_token", apiToken.trim());
      const res = (
        await axios.post("https://api.audd.io/", params.toString(), {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          timeout: 18000,
        })
      ).data;
      if (!res) throw new Error("识别服务无响应");
      if (res.status === "error") throw new Error(res.error?.error_message || "识别服务返回错误");
      if (res.result?.title) {
        matched = { title: res.result.title, artist: res.result.artist || "", album: res.result.album || "" };
      }
    }

    if (!matched || !matched.title) {
      return { matched: null, songs: [] };
    }
    const keyword = `${matched.title} ${matched.artist || ""}`.trim();
    const owner = this._getDefaultScriptForLx("wy");
    const [wyRes, txRes] = await Promise.all([
      searchForLxSource("wy", keyword, 1).catch(() => ({ data: [] })),
      searchForLxSource("tx", keyword, 1).catch(() => ({ data: [] })),
    ]);
    const seen = new Set();
    const merged = [...(wyRes.data || []).slice(0, 6), ...(txRes.data || []).slice(0, 6)].filter((s) => {
      const k = `${s.title}::${s.artist}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const songs = merged.slice(0, 12).map((s) =>
      Object.assign({}, s, {
        artwork: s.artwork || matched.cover || "",
        _sourceId: owner ? owner.id : "",
        _pluginId: owner ? owner.id : "",
        _lxSource: s.lxSource || "wy",
        _platform: owner && !owner.managed ? owner.name : "Sakura",
      })
    );
    return { matched, songs };
  }

  // 解析短链重定向，获取最终真实链接
  async _resolveShortUrl(url) {
    try {
      const res = await axios.get(url, {
        maxRedirects: 5,
        timeout: 10000,
        validateStatus: () => true,
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      });
      return res?.request?.res?.responseUrl || url;
    } catch (_) {
      return url;
    }
  }

  // 网易云完整歌单导入（通过 trackIds 分批拉取 song/detail，支持上千首大歌单）
  async _importNeteasePlaylist(playlistId) {
    const headers = {
      referer: "https://music.163.com/",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    };
    const detailRes = (
      await axios.get(`https://music.163.com/api/v6/playlist/detail?id=${playlistId}&n=1000`, {
        headers,
        timeout: 12000,
      })
    ).data;
    const pl = detailRes?.playlist;
    if (!pl) throw new Error("未获取到网易云歌单信息，请确认歌单已公开");
    const name = pl.name || `网易云歌单 ${playlistId}`;
    const trackIds = (pl.trackIds || []).map((t) => t.id).filter(Boolean);

    let allTracks = [];
    if (trackIds.length > (pl.tracks || []).length && trackIds.length > 0) {
      // 分批拉取完整曲目（每批 200 首，上限 2000 首）
      const ids = trackIds.slice(0, 2000);
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        try {
          const cParam = JSON.stringify(chunk.map((id) => ({ id })));
          const r = (
            await axios.post(
              "https://music.163.com/api/v3/song/detail",
              `c=${encodeURIComponent(cParam)}`,
              {
                headers: Object.assign({}, headers, { "content-type": "application/x-www-form-urlencoded" }),
                timeout: 12000,
              }
            )
          ).data;
          if (Array.isArray(r?.songs)) allTracks.push(...r.songs);
        } catch (_) {}
      }
    } else {
      allTracks = pl.tracks || [];
    }

    const songs = allTracks.map((s) => ({
      id: String(s.id),
      songmid: String(s.id),
      title: s.name || "",
      artist: (s.ar || s.artists || []).map((a) => a.name).join(" / "),
      album: s.al?.name || s.album?.name || "",
      artwork: fixImg(s.al?.picUrl || ""),
      duration: Math.round((s.dt || s.duration || 0) / 1000),
      lxSource: "wy",
      _sourceId: "lx_auto::wy",
      _pluginId: "lx_auto",
      _lxSource: "wy",
      _platform: "网易云",
    }));
    return { name, platform: "网易云音乐", songs };
  }

  // QQ音乐完整歌单导入
  async _importQQPlaylist(disstid) {
    const raw = (
      await axios.get("https://i.y.qq.com/qzone-music/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg", {
        params: {
          type: 1,
          json: 1,
          utf8: 1,
          onlysong: 0,
          nosign: 1,
          disstid,
          format: "json",
        },
        headers: {
          referer: "https://y.qq.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 12000,
      })
    ).data;
    const parsed =
      typeof raw === "string"
        ? JSON.parse(raw.replace(/^[^({]*\(/, "").replace(/\)\s*;?\s*$/, ""))
        : raw;
    const cd = parsed?.cdlist?.[0];
    if (!cd || !Array.isArray(cd.songlist)) {
      throw new Error("未获取到 QQ 音乐歌单，请确认歌单已公开");
    }
    const name = he.decode(cd.dissname || `QQ音乐歌单 ${disstid}`);
    const songs = cd.songlist.map((s) => ({
      id: s.songmid || String(s.songid),
      songmid: s.songmid || String(s.songid),
      title: he.decode(s.songname || ""),
      artist: (s.singer || []).map((x) => he.decode(x.name || "")).join(" / "),
      album: he.decode(s.albumname || ""),
      artwork: s.albummid
        ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${s.albummid}.jpg`
        : "",
      duration: s.interval || 0,
      lxSource: "tx",
      _sourceId: "lx_auto::tx",
      _pluginId: "lx_auto",
      _lxSource: "tx",
      _platform: "QQ音乐",
    }));
    return { name, platform: "QQ音乐", songs };
  }

  // 酷我音乐歌单导入
  async _importKuwoPlaylist(pid) {
    const songs = [];
    let name = `酷我歌单 ${pid}`;
    for (let pn = 0; pn < 10; pn++) {
      const res = (
        await axios.get("http://nplserver.kuwo.cn/pl.svc", {
          params: {
            op: "getlistinfo",
            pid,
            pn,
            rn: 100,
            encode: "utf8",
            keyset: "pl2012",
            identity: "kuwo",
            pcmp4: 1,
            vipver: "MUSIC_9.0.5.0_W1",
          },
          timeout: 12000,
        })
      ).data;
      if (pn === 0 && res?.title) name = he.decode(res.title);
      const list = res?.musiclist || [];
      for (const s of list) {
        const rid = String(s.id || "").replace(/^MUSIC_/, "");
        const pic = s.pic
          ? fixImg(s.pic)
          : s.web_albumpic_short
          ? `https://img4.kuwo.cn/star/albumcover/${String(s.web_albumpic_short).replace(/^120\//, "500/")}`
          : "";
        songs.push({
          id: rid,
          songmid: rid,
          title: he.decode(s.name || ""),
          artist: he.decode(s.artist || ""),
          album: he.decode(s.album || ""),
          artwork: pic,
          duration: Number(s.duration) || 0,
          lxSource: "kw",
          _sourceId: "lx_auto::kw",
          _pluginId: "lx_auto",
          _lxSource: "kw",
          _platform: "酷我",
        });
      }
      if (list.length < 100) break;
    }
    if (!songs.length) throw new Error("未获取到酷我歌单歌曲");
    return { name, platform: "酷我音乐", songs };
  }

  // 酷狗歌单 / 酷狗码导入
  async _importKugouByCode(code) {
    const res = (
      await axios.post(
        "http://t.kugou.com/command/",
        {
          appid: 1001,
          clientver: 9020,
          mid: "21511157a05844bd085308bc76ef3343",
          clienttime: Math.floor(Date.now() / 1000),
          key: "36164c4015e704673c588ee202b9ecb8",
          data: code,
        },
        { timeout: 12000 }
      )
    ).data;
    const info = res?.data?.info;
    if (!info || !info.userid) throw new Error("未识别到有效的酷狗码歌单");
    const name = info.name || `酷狗歌单 ${code}`;
    const listRes = (
      await axios.post(
        "http://www2.kugou.kugou.com/apps/kucodeAndShare/app/",
        {
          appid: 1001,
          clientver: 10112,
          mid: "70a02aad1ce4648e7dca77f2afa7b182",
          clienttime: Math.floor(Date.now() / 1000),
          key: "381d7062030e8a5a94cfbe50bfe65433",
          data: { id: info.id, type: 3, userid: info.userid, collect_type: info.collect_type, page: 1, pagesize: info.count || 300 },
        },
        { timeout: 12000 }
      )
    ).data;
    const rawList = listRes?.data || [];
    const songs = rawList.map((s) => {
      const parts = String(s.filename || "").split(" - ");
      const rawPic = s.album_sizable_cover || s.trans_param?.union_cover || s.img || "";
      const artwork = rawPic ? fixImg(String(rawPic).replace("{size}", "400")) : "";
      return {
        id: s.hash,
        hash: s.hash,
        songmid: s.hash,
        title: parts.length >= 2 ? parts.slice(1).join(" - ").trim() : s.filename || "",
        artist: parts.length >= 2 ? parts[0].trim() : "",
        album: s.album_name || "",
        artwork,
        duration: Math.round((s.duration || 0) / 1000),
        lxSource: "kg",
        _sourceId: "lx_auto::kg",
        _pluginId: "lx_auto",
        _lxSource: "kg",
        _platform: "酷狗",
      };
    });
    if (!songs.length) throw new Error("该酷狗歌单暂无可导入歌曲");
    return { name, platform: "酷狗音乐", songs };
  }

  // 咪咕音乐歌单导入
  async _importMiguPlaylist(playlistId) {
    const headers = {
      referer: "https://m.music.migu.cn/",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    };
    let name = `咪咕歌单 ${playlistId}`;
    try {
      const infoRes = (
        await axios.get("https://m.music.migu.cn/migu/remoting/query_playlist_by_id_tag", {
          params: { onLine: 1, queryChannel: 0, createUserId: "migu", contentCountMin: 5, playListId: playlistId },
          headers,
          timeout: 10000,
        })
      ).data;
      const item = infoRes?.rsp?.playList?.[0];
      if (item?.playListName) name = item.playListName;
    } catch (_) {}

    const listRes = (
      await axios.get("https://m.music.migu.cn/migu/remoting/playlistcontents_query_tag", {
        params: { playListType: 2, playListId: playlistId, contentCount: 500 },
        headers,
        timeout: 12000,
      })
    ).data;
    const rawList = listRes?.contentList || [];
    const songs = rawList.map((s) => ({
      id: String(s.copyrightId || s.contentId || s.songId || ""),
      songmid: String(s.copyrightId || s.contentId || s.songId || ""),
      copyrightId: String(s.copyrightId || ""),
      title: s.contentName || s.songName || "",
      artist: s.singerName || "",
      album: s.albumName || "",
      artwork: "",
      duration: 0,
      lxSource: "mg",
      _sourceId: "lx_auto::mg",
      _pluginId: "lx_auto",
      _lxSource: "mg",
      _platform: "咪咕",
    }));
    if (!songs.length) throw new Error("未获取到咪咕歌单歌曲，请确认歌单已公开");
    return { name, platform: "咪咕音乐", songs };
  }

  // 汽水音乐歌单导入（解析公开分享页内嵌 SSR 数据）
  async _importQishuiPlaylist(url) {
    const res = await axios.get(url, {
      maxRedirects: 6,
      timeout: 12000,
      headers: {
        "user-agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1",
      },
    });
    const html = String(res.data || "");
    let name = "汽水音乐歌单";
    const songs = [];

    // 尝试从 _ROUTER_DATA 或内嵌 JSON 提取 trackList
    const routerMatch = html.match(/_ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
    if (routerMatch) {
      try {
        const data = JSON.parse(routerMatch[1]);
        const walk = (obj) => {
          if (!obj || typeof obj !== "object") return;
          if (obj.playlist && obj.playlist.title) name = obj.playlist.title;
          const list = obj.trackList || obj.tracks || obj.track_list;
          if (Array.isArray(list) && list.length && songs.length === 0) {
            for (const item of list) {
              const t = item.track || item;
              const title = t?.name || t?.title || "";
              const artist = Array.isArray(t?.artists)
                ? t.artists.map((a) => a.name).filter(Boolean).join(" / ")
                : t?.artist || "";
              if (title) {
                songs.push({
                  id: String(t.id || `${title}_${artist}`),
                  songmid: String(t.id || `${title}_${artist}`),
                  title,
                  artist,
                  album: t?.album?.name || "",
                  artwork: fixImg(t?.album?.url_cover?.urls?.[0] || t?.cover || ""),
                  duration: Math.round((t?.duration || 0) / (t?.duration > 10000 ? 1000 : 1)),
                  _platform: "汽水音乐",
                });
              }
            }
          }
          for (const v of Object.values(obj)) walk(v);
        };
        walk(data);
      } catch (_) {}
    }

    // 兜底正则从 HTML 提取标题
    if (!songs.length) {
      const $ = cheerio.load(html);
      const pageTitle = $("title").text().replace(/[-|_].*$/, "").trim();
      if (pageTitle) name = pageTitle;
      $("[class*='track'], [class*='song'], li").each((_, el) => {
        const txt = $(el).text().replace(/\s+/g, " ").trim();
        const m = txt.match(/^(.{1,40}?)\s*[-–—]\s*(.{1,30})$/);
        if (m && !songs.some((s) => s.title === m[1])) {
          songs.push({
            id: `qs_${songs.length}`,
            songmid: `qs_${songs.length}`,
            title: m[1].trim(),
            artist: m[2].trim(),
            album: "",
            artwork: "",
            duration: 0,
            _platform: "汽水音乐",
          });
        }
      });
    }

    if (!songs.length) {
      throw new Error("未能从汽水音乐链接提取到曲目，请确认歌单已公开，或直接复制歌单文字逐行粘贴导入");
    }
    return { name, platform: "汽水音乐", songs };
  }

  // B站收藏夹 / 歌单合集导入
  async _importBiliPlaylist(fid) {
    const songs = [];
    let name = `B站收藏夹 ${fid}`;
    for (let pn = 1; pn <= 10; pn++) {
      const res = (
        await axios.get("https://api.bilibili.com/x/v3/fav/resource/list", {
          params: { media_id: fid, pn, ps: 20, platform: "web" },
          headers: {
            referer: "https://www.bilibili.com/",
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          timeout: 12000,
        })
      ).data;
      if (pn === 1 && res?.data?.info?.title) name = res.data.info.title;
      const medias = res?.data?.medias || [];
      for (const m of medias) {
        if (!m || m.title === "已失效视频") continue;
        // 清洗常见 B 站音乐视频标题格式：【4K】歌手 - 歌名 (官方MV) / 《歌名》- 歌手
        let rawTitle = String(m.title || "")
          .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*(?:MV|Live|现场|无损|Hi-Res|4K|1080P|官方|纯享|完整版|歌词|字幕)[^)]*\)|（[^）]*(?:MV|Live|现场|无损|官方|纯享|完整版|歌词)[^）]*）/gi, "")
          .trim();
        let title = rawTitle || m.title;
        let artist = m.upper?.name || "";
        const bookMatch = rawTitle.match(/《([^》]+)》/);
        const dashParts = rawTitle.split(/\s*[-–—]\s*/);
        if (dashParts.length >= 2) {
          artist = dashParts[0].replace(/[《》]/g, "").trim();
          title = dashParts.slice(1).join(" - ").replace(/[《》]/g, "").trim();
        } else if (bookMatch) {
          title = bookMatch[1].trim();
          const rest = rawTitle.replace(bookMatch[0], "").replace(/^[\s\-–—/]+|[\s\-–—/]+$/g, "").trim();
          if (rest && rest.length <= 20) artist = rest;
        }
        songs.push({
          id: m.bvid || String(m.id),
          songmid: m.bvid || String(m.id),
          title,
          artist,
          album: "",
          artwork: fixImg(m.cover || ""),
          duration: Number(m.duration) || 0,
          _platform: "B站",
        });
      }
      if (!res?.data?.has_more || medias.length < 20) break;
    }
    if (!songs.length) throw new Error("未获取到 B 站收藏夹内容，请确认收藏夹已公开");
    return { name, platform: "B站收藏夹", songs };
  }

  // Spotify 公开歌单导入（利用官方 embed 页面免 Key 解析）
  async _importSpotifyPlaylist(playlistId) {
    const html = String(
      (
        await axios.get(`https://open.spotify.com/embed/playlist/${playlistId}`, {
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
          timeout: 12000,
        })
      ).data || ""
    );
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error("未获取到 Spotify 歌单数据，请确认网络可访问 Spotify 且歌单已公开");
    const json = JSON.parse(m[1]);
    const entity = json?.props?.pageProps?.state?.data?.entity;
    const name = entity?.name || `Spotify 歌单`;
    const list = entity?.trackList || [];
    const songs = list.map((t, i) => ({
      id: t.uri || `sp_${i}`,
      songmid: t.uri || `sp_${i}`,
      title: t.title || "",
      artist: String(t.subtitle || "").replace(/,\s*/g, " / "),
      album: "",
      artwork: "",
      duration: Math.round((t.duration || 0) / 1000),
      _platform: "Spotify",
    }));
    if (!songs.length) throw new Error("Spotify 歌单中没有可导入曲目");
    return { name, platform: "Spotify", songs };
  }

  // Apple Music 公开歌单导入
  async _importAppleMusicPlaylist(url) {
    const html = String(
      (
        await axios.get(url, {
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
          timeout: 12000,
        })
      ).data || ""
    );
    const $ = cheerio.load(html);
    let name = $("title").text().replace(/\s*[-–—]\s*Apple Music.*$/i, "").trim() || "Apple Music 歌单";
    const songs = [];
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const data = JSON.parse($(el).html() || "{}");
        if (data.name && !name) name = data.name;
        const tracks = Array.isArray(data.track) ? data.track : [];
        for (const t of tracks) {
          if (!t?.name) continue;
          const art = Array.isArray(t.byArtist)
            ? t.byArtist.map((a) => a.name).filter(Boolean).join(" / ")
            : t.byArtist?.name || "";
          songs.push({
            id: `am_${songs.length}`,
            songmid: `am_${songs.length}`,
            title: t.name,
            artist: art,
            album: t.inAlbum?.name || "",
            artwork: "",
            duration: 0,
            _platform: "Apple Music",
          });
        }
      } catch (_) {}
    });
    if (!songs.length) throw new Error("未能从 Apple Music 页面提取到歌曲，请确认歌单已公开");
    return { name, platform: "Apple Music", songs };
  }

  // 纯文本歌单解析（适配任意平台复制出的多行歌单，如「1. 晴天 - 周杰伦」）
  _importTextPlaylist(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^https?:\/\//i.test(l));
    const songs = [];
    for (const line of lines) {
      const cleaned = line.replace(/^\d+[\.、\)\s]+/, "").trim();
      if (!cleaned) continue;
      let title = cleaned;
      let artist = "";
      const m = cleaned.match(/^(.+?)\s*[-–—\/|]\s*(.+)$/);
      if (m) {
        title = m[1].trim();
        artist = m[2].trim();
      }
      songs.push({
        id: `txt_${songs.length}_${Date.now()}`,
        songmid: `txt_${songs.length}`,
        title,
        artist,
        album: "",
        artwork: "",
        duration: 0,
        _platform: "文本歌单",
      });
    }
    if (!songs.length) throw new Error("未在文本中识别到有效歌曲行");
    return { name: `导入歌单 (${songs.length}首)`, platform: "文本歌单", songs };
  }

  // 全平台歌单链接统一入口（网易云/QQ/酷我/酷狗/汽水/咪咕/B站/Spotify/Apple Music/自定义插件/纯文本歌单）
  async importPlaylistFromUrl(rawInput) {
    const text = String(rawInput || "").trim();
    if (!text) throw new Error("请粘贴任意平台的歌单分享链接、歌单 ID 或多行歌单文字");

    // 0. 若不包含 URL 且有多行文本，直接按纯文本歌单解析（适配所有小众/海外平台）
    const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
    if (!urlMatch && text.includes("\n")) {
      return this._importTextPlaylist(text);
    }

    // 1. 从分享文案中提取 URL 并自动解短链
    let target = urlMatch ? urlMatch[0] : text;
    if (/163cn\.tv|c6\.y\.qq\.com|t\.kugou\.com|b23\.tv|v\.douyin\.com|c\.migu\.cn|qishui\.douyin\.com/i.test(target)) {
      target = await this._resolveShortUrl(target);
    }

    // 2. 网易云音乐歌单
    if (/music\.163\.com|163cn/i.test(target)) {
      const m = target.match(/[?&]id=(\d+)/) || target.match(/playlist\/(\d+)/);
      if (m) return await this._importNeteasePlaylist(m[1]);
    }

    // 3. QQ 音乐歌单
    if (/qq\.com/i.test(target)) {
      const m =
        target.match(/playlist\/(\d+)/) ||
        target.match(/[?&](?:id|disstid|tid)=(\d+)/) ||
        target.match(/\/(\d{7,12})(?:\.html|\?|$)/);
      if (m) return await this._importQQPlaylist(m[1]);
    }

    // 4. 酷我音乐歌单
    if (/kuwo\.cn/i.test(target)) {
      const m = target.match(/playlist_detail\/(\d+)/) || target.match(/[?&](?:pid|id)=(\d+)/);
      if (m) return await this._importKuwoPlaylist(m[1]);
    }

    // 5. 酷狗音乐（链接或 6~10 位酷狗码）
    if (/kugou\.com/i.test(target)) {
      const codeMatch = target.match(/\/(\d{6,10})/) || target.match(/gcid=([a-zA-Z0-9]+)/);
      if (codeMatch && /^\d+$/.test(codeMatch[1])) {
        return await this._importKugouByCode(codeMatch[1]);
      }
    }

    // 6. 咪咕音乐歌单
    if (/migu\.cn/i.test(target)) {
      const m = target.match(/playlist\/(\d+)/) || target.match(/[?&](?:id|playListId)=(\d+)/);
      if (m) return await this._importMiguPlaylist(m[1]);
    }

    // 7. 汽水音乐歌单
    if (/qishui\.douyin\.com|music\.douyin\.com|luna\.douyin\.com/i.test(target)) {
      return await this._importQishuiPlaylist(target);
    }

    // 8. B站收藏夹 / 歌单合集
    if (/bilibili\.com/i.test(target)) {
      const m =
        target.match(/[?&](?:fid|media_id)=(\d+)/) ||
        target.match(/medialist\/detail\/ml(\d+)/i);
      if (m) return await this._importBiliPlaylist(m[1]);
    }

    // 9. Spotify 歌单
    if (/spotify\.com\/playlist\//i.test(target)) {
      const m = target.match(/playlist\/([a-zA-Z0-9]+)/);
      if (m) return await this._importSpotifyPlaylist(m[1]);
    }

    // 10. Apple Music 歌单
    if (/music\.apple\.com/i.test(target)) {
      return await this._importAppleMusicPlaylist(target);
    }

    // 11. 兜底调用可用 MusicFree 插件 importMusicSheet
    for (const e of this._getAllActiveEntries()) {
      if (e.type !== "musicfree" || !e.hasImportSheet) continue;
      const inst = this.instances.get(e.id);
      if (!inst || typeof inst.module.importMusicSheet !== "function") continue;
      try {
        const list = (await inst.module.importMusicSheet(target)) || [];
        if (list.length > 0) {
          const displayLabel = e.managed ? "Sakura" : e.name;
          return {
            name: `${displayLabel}导入歌单`,
            platform: displayLabel,
            songs: list.map((item) =>
              Object.assign({}, item, {
                _sourceId: e.id,
                _pluginId: e.id,
                _platform: displayLabel,
              })
            ),
          };
        }
      } catch (_) {}
    }

    // 12. 纯数字智能尝试（网易云 → QQ音乐 → 酷狗码 → 咪咕）
    if (/^\d{5,14}$/.test(text)) {
      try {
        return await this._importNeteasePlaylist(text);
      } catch (_) {}
      try {
        return await this._importQQPlaylist(text);
      } catch (_) {}
      try {
        return await this._importKugouByCode(text);
      } catch (_) {}
      try {
        return await this._importMiguPlaylist(text);
      } catch (_) {}
    }

    throw new Error(
      "暂无法识别该链接，支持网易云 / QQ音乐 / 酷我 / 酷狗 / 汽水 / 咪咕 / B站 / Spotify / Apple Music 公开链接，或直接粘贴多行「歌名 - 歌手」文本歌单"
    );
  }

  // 获取歌曲精彩热评与最新评论（支持热评独立翻页 + before 游标无限翻看全部评论）
  async getSongComments(song, page = 1, limit = 30, opts = {}) {
    if (!song || !song.title) {
      return { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] };
    }

    const cacheKey = `${song.title}::${song.artist || ""}`;
    let wyId = "";
    const curLx = song._lxSource || song.lxSource || "";
    if (curLx === "wy" && /^\d{4,}$/.test(String(song.id || ""))) {
      wyId = String(song.id);
    } else if (this.commentSongIdCache.has(cacheKey)) {
      wyId = this.commentSongIdCache.get(cacheKey);
    } else {
      const cleanTitle = String(song.title || "").trim();
      const stripParens = cleanTitle.replace(/[\(\[（【].*?[\)\]）】]/g, "").trim();
      const cleanArtist = String(song.artist || "")
        .replace(/未知歌手|本地音频/g, "")
        .split(/[\/,、&]/)[0]
        .trim();
      const queries = [
        cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle,
        stripParens && stripParens !== cleanTitle ? (cleanArtist ? `${stripParens} ${cleanArtist}` : stripParens) : "",
      ].filter(Boolean);
      for (const q of queries) {
        try {
          const res = await searchForLxSource("wy", q, 1);
          const best = pickBestCandidate(song, res?.data || []);
          if (best && /^\d{4,}$/.test(String(best.id || ""))) {
            wyId = String(best.id);
            this.commentSongIdCache.set(cacheKey, wyId);
            break;
          }
        } catch (_) {}
      }
    }

    if (!wyId) {
      return { total: 0, hasMore: false, hasMoreHot: false, hotComments: [], comments: [] };
    }

    const mapComment = (c) => {
      const replied =
        Array.isArray(c.beReplied) && c.beReplied[0] && c.beReplied[0].content
          ? {
              user: c.beReplied[0].user?.nickname || "乐迷",
              content: String(c.beReplied[0].content || ""),
            }
          : null;
      return {
        id: String(c.commentId || ""),
        user: c.user?.nickname || "云端乐迷",
        avatar: fixImg(c.user?.avatarUrl || ""),
        content: String(c.content || "").trim(),
        time: Number(c.time) || 0,
        timeStr: c.timeStr || (c.time ? dayjs(c.time).format("YYYY-MM-DD") : ""),
        likedCount: Number(c.likedCount) || 0,
        ip: c.ipLocation?.location || "",
        replied,
      };
    };

    const reqHeaders = {
      referer: "https://music.163.com/",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    };
    const safeLimit = Math.min(50, Math.max(10, Number(limit) || 30));
    const safePage = Math.max(1, Number(page) || 1);
    const tab = String(opts?.tab || "all");

    // 热评独立翻页接口（可完整翻看所有热门评论）
    if (tab === "hot" && safePage > 1) {
      const offset = (safePage - 1) * safeLimit;
      const data = (
        await axios.get(`https://music.163.com/api/v1/resource/hotcomments/R_SO_4_${wyId}`, {
          params: { limit: safeLimit, offset },
          headers: reqHeaders,
          timeout: 10000,
        })
      ).data;
      const hotList = (data?.hotComments || []).map(mapComment);
      return {
        total: Number(data?.total) || 0,
        hasMore: false,
        hasMoreHot: Boolean(data?.hasMore) && hotList.length > 0,
        hotComments: hotList,
        comments: [],
        matchedSongId: wyId,
      };
    }

    // 最新评论：优先使用 before 时间戳游标实现无上限翻页
    const beforeCursor = Number(opts?.before) || 0;
    const params =
      safePage > 1 && beforeCursor > 0
        ? { limit: safeLimit, offset: 0, before: beforeCursor }
        : { limit: safeLimit, offset: (safePage - 1) * safeLimit };

    const data = (
      await axios.get(`https://music.163.com/api/v1/resource/comments/R_SO_4_${wyId}`, {
        params,
        headers: reqHeaders,
        timeout: 10000,
      })
    ).data;

    const list = (data?.comments || []).map(mapComment);
    const hotList = safePage === 1 ? (data?.hotComments || []).map(mapComment) : [];
    const totalCount = Number(data?.total) || 0;
    return {
      total: totalCount,
      hasMore: Boolean(data?.more) && list.length > 0,
      hasMoreHot: safePage === 1 ? Boolean(data?.moreHot) || hotList.length >= 15 : false,
      hotComments: hotList,
      comments: list,
      matchedSongId: wyId,
    };
  }
}

module.exports = PluginManager;
