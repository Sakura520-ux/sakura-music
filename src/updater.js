const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn } = require("child_process");
const axios = require("axios");

const DEFAULT_UPDATE_FEED_URL = ""; // 可在打包前写入固定更新源，也可在软件「版本与更新」中随时热修改

function normalizeVersion(v) {
  return String(v || "0.0.0")
    .trim()
    .replace(/^v/i, "")
    .split("-")[0];
}

function compareVersions(a, b) {
  const pa = normalizeVersion(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function resolveDownloadUrl(rawUrl, feedUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  try {
    return new URL(s, feedUrl).toString();
  } catch (_) {
    return s;
  }
}

async function fetchUpdateManifest(feedUrl) {
  const raw = String(feedUrl || "").trim();
  if (!raw) throw new Error("尚未配置更新推送地址");

  const headers = {
    "user-agent": "Sakura-Music-Updater/1.0",
    "cache-control": "no-cache",
    pragma: "no-cache",
  };

  // 1. 自动识别 GitHub 仓库地址（优先读取 Release 附件中的 update.json 以支持 OTA 热更与音源推送）
  const ghRepoMatch = raw.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
  if (ghRepoMatch || /api\.github\.com\/repos\/.+\/releases\/latest/i.test(raw)) {
    const apiUrl = ghRepoMatch
      ? `https://api.github.com/repos/${ghRepoMatch[1]}/${ghRepoMatch[2].replace(/\.git$/i, "")}/releases/latest`
      : raw;
    const res = (await axios.get(apiUrl, { headers, timeout: 12000 })).data;
    const assets = Array.isArray(res?.assets) ? res.assets : [];
    const manifestAsset = assets.find((a) => /^update\.json$/i.test(a.name || ""));
    if (manifestAsset?.browser_download_url) {
      try {
        const sub = await fetchUpdateManifest(manifestAsset.browser_download_url);
        if (!sub.notes && res?.body) sub.notes = String(res.body).trim();
        return sub;
      } catch (_) {}
    }
    const exeAsset =
      assets.find((a) => /setup.*\.exe$/i.test(a.name || "")) ||
      assets.find((a) => /\.exe$/i.test(a.name || ""));
    const otaDesktopAsset = assets.find((a) => /^ota-desktop\.json$/i.test(a.name || ""));
    if (!res?.tag_name || (!exeAsset?.browser_download_url && !otaDesktopAsset?.browser_download_url)) {
      throw new Error("GitHub Release 中未找到可用更新包");
    }
    const ver = normalizeVersion(res.tag_name);
    return {
      version: ver,
      notes: String(res.body || "性能优化与问题修复").trim(),
      downloadUrl: exeAsset?.browser_download_url || "",
      sha256: "",
      size: Number(exeAsset?.size) || 0,
      pubDate: res.published_at || "",
      force: false,
      sources: [],
      sourcesVersion: "",
      ota: otaDesktopAsset?.browser_download_url
        ? {
            webVersion: ver,
            minNativeVersion: "1.0.3",
            desktop: { url: otaDesktopAsset.browser_download_url, sha256: "", size: Number(otaDesktopAsset.size) || 0 },
          }
        : null,
    };
  }

  // 2. 自动识别 Gitee 仓库地址（例如 https://gitee.com/user/repo）
  const giteeMatch = raw.match(/^https?:\/\/gitee\.com\/([^/\s]+)\/([^/\s#?]+)/i);
  if (giteeMatch || /gitee\.com\/api\/v5\/repos\/.+\/releases\/latest/i.test(raw)) {
    const apiUrl = giteeMatch
      ? `https://gitee.com/api/v5/repos/${giteeMatch[1]}/${giteeMatch[2].replace(/\.git$/i, "")}/releases/latest`
      : raw;
    const res = (await axios.get(apiUrl, { headers, timeout: 12000 })).data;
    const assets = Array.isArray(res?.assets) ? res.assets : [];
    const exeAsset =
      assets.find((a) => /setup.*\.exe$/i.test(a.name || "")) ||
      assets.find((a) => /\.exe$/i.test(a.name || ""));
    if (!res?.tag_name || !exeAsset?.browser_download_url) {
      throw new Error("Gitee Release 中未找到 .exe 安装包");
    }
    return {
      version: normalizeVersion(res.tag_name),
      notes: String(res.body || "性能优化与问题修复").trim(),
      downloadUrl: exeAsset.browser_download_url,
      sha256: "",
      size: 0,
      pubDate: res.created_at || "",
      force: false,
    };
  }

  // 3. 标准 update.json 直链（附带防缓存时间戳；同时支持静默热推送远端加密音源 sources）
  const sep = raw.includes("?") ? "&" : "?";
  const urlWithNoCache = `${raw}${sep}_t=${Date.now()}`;
  const data = (await axios.get(urlWithNoCache, { headers, timeout: 12000 })).data;
  const obj = typeof data === "string" ? JSON.parse(data) : data;
  if (!obj || (!obj.version && !Array.isArray(obj.sources))) {
    throw new Error("更新清单格式无效：缺少 version 或 sources 字段");
  }
  const dlUrl = resolveDownloadUrl(obj.downloadUrl || obj.url || obj.file || "", raw);
  const sources = Array.isArray(obj.sources)
    ? obj.sources.map((s) =>
        s && s.url ? Object.assign({}, s, { url: resolveDownloadUrl(s.url, raw) }) : s
      )
    : [];
  const rawOta = obj.ota && typeof obj.ota === "object" ? obj.ota : null;
  const ota = rawOta
    ? {
        webVersion: normalizeVersion(rawOta.webVersion || obj.version || "0.0.0"),
        minNativeVersion: normalizeVersion(rawOta.minNativeVersion || "1.0.3"),
        desktop: rawOta.desktop?.url
          ? {
              url: resolveDownloadUrl(rawOta.desktop.url, raw),
              sha256: String(rawOta.desktop.sha256 || "").trim().toLowerCase(),
              size: Number(rawOta.desktop.size) || 0,
            }
          : null,
        mobile: rawOta.mobile?.url
          ? {
              url: resolveDownloadUrl(rawOta.mobile.url, raw),
              sha256: String(rawOta.mobile.sha256 || "").trim().toLowerCase(),
              size: Number(rawOta.mobile.size) || 0,
            }
          : null,
      }
    : null;
  return {
    version: normalizeVersion(obj.version || "0.0.0"),
    notes: String(obj.notes || obj.changelog || "新版本已发布，推荐升级体验。").trim(),
    downloadUrl: dlUrl,
    sha256: String(obj.sha256 || "").trim().toLowerCase(),
    size: Number(obj.size) || 0,
    pubDate: String(obj.pubDate || obj.releaseDate || ""),
    force: Boolean(obj.force),
    sources,
    sourcesVersion: String(obj.sourcesVersion || (sources.length ? obj.version || "" : "")),
    ota,
  };
}

function downloadFileWithSha256(targetUrl, destPath, onProgress, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_) {
      return reject(new Error("安装包下载地址无效"));
    }
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(
      parsed,
      {
        headers: { "user-agent": "Sakura-Music-Updater/1.0" },
      },
      (res) => {
        req.setTimeout(0);
        const code = res.statusCode || 200;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          downloadFileWithSha256(nextUrl, destPath, onProgress, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return reject(new Error(`安装包下载失败 (HTTP ${code})`));
        }

        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const total = parseInt(res.headers["content-length"] || "0", 10);
        let received = 0;
        let lastEmit = Date.now();
        let lastBytes = 0;
        let idleTimer = null;
        const hash = crypto.createHash("sha256");
        const ws = fs.createWriteStream(destPath);

        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            res.destroy(new Error("安装包下载空闲超时"));
          }, 35000);
        };
        resetIdle();

        res.on("data", (chunk) => {
          resetIdle();
          hash.update(chunk);
          received += chunk.length;
          const now = Date.now();
          if (now - lastEmit >= 180) {
            const dt = Math.max(1, (now - lastEmit) / 1000);
            const speed = Math.round((received - lastBytes) / dt);
            lastEmit = now;
            lastBytes = received;
            const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0;
            if (onProgress) onProgress({ received, total, percent, speed });
          }
        });

        res.pipe(ws);
        ws.on("finish", () => {
          clearTimeout(idleTimer);
          ws.close(() => {
            const sha256 = hash.digest("hex");
            if (received < 1024) {
              try {
                fs.unlinkSync(destPath);
              } catch (_) {}
              return reject(new Error("下载的安装包异常偏小，请重试"));
            }
            if (onProgress) onProgress({ received, total: total || received, percent: 100, speed: 0 });
            resolve({ filePath: destPath, size: received, sha256 });
          });
        });
        ws.on("error", (err) => {
          clearTimeout(idleTimer);
          try {
            fs.unlinkSync(destPath);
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
      reject(new Error("连接更新服务器超时"));
    });
    req.on("error", reject);
  });
}

class LiveUpdater {
  constructor({ currentVersion, tempDir, userDataDir, getConfig, getActiveWebVersion, onStatus, onSourcesPush }) {
    this.currentVersion = normalizeVersion(currentVersion);
    this.tempDir = tempDir;
    this.userDataDir = userDataDir || tempDir;
    this.getConfig = getConfig;
    this.getActiveWebVersion = getActiveWebVersion;
    this.onStatus = onStatus;
    this.onSourcesPush = onSourcesPush;
    this.pollTimer = null;
    this.bootTimer = null;
    this.lastNotifiedVersion = "";
    this.isDownloading = false;
    this.isOtaStaging = false;
    this.downloadedInstallerPath = "";
    this.stagedOtaVersion = "";
    this.latestInfo = null;
  }

  getEffectiveVersion() {
    const activeWeb = typeof this.getActiveWebVersion === "function" ? normalizeVersion(this.getActiveWebVersion()) : this.currentVersion;
    return compareVersions(activeWeb, this.currentVersion) > 0 ? activeWeb : this.currentVersion;
  }

  _emit(payload) {
    if (typeof this.onStatus === "function") {
      this.onStatus(Object.assign({ currentVersion: this.getEffectiveVersion(), nativeVersion: this.currentVersion }, payload));
    }
  }

  async stageDesktopOta(otaInfo) {
    if (!otaInfo?.desktop?.url || this.isOtaStaging) return null;
    this.isOtaStaging = true;
    const targetVer = normalizeVersion(otaInfo.webVersion);
    const stagingPath = path.join(this.tempDir, "sakura-ota", `ota-desktop-${targetVer}.json`);
    try {
      const res = await downloadFileWithSha256(otaInfo.desktop.url, stagingPath, null);
      if (otaInfo.desktop.sha256 && res.sha256 !== otaInfo.desktop.sha256) {
        try { fs.unlinkSync(stagingPath); } catch (_) {}
        throw new Error("热更新包完整性校验（SHA-256）失败");
      }
      const bundle = JSON.parse(fs.readFileSync(stagingPath, "utf8"));
      if (!bundle || bundle.platform !== "desktop" || !bundle.files || !bundle.files["index.html"] || !bundle.files["app.js"]) {
        throw new Error("热更新包结构不完整");
      }
      const tmpDir = path.join(this.userDataDir, "ota-renderer-tmp");
      const finalDir = path.join(this.userDataDir, "ota-renderer");
      const metaPath = path.join(this.userDataDir, "ota-meta.json");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      for (const [fname, content] of Object.entries(bundle.files)) {
        // 严格防路径穿越：仅允许单层安全文件名
        const safeName = path.basename(fname);
        if (safeName !== fname || typeof content !== "string") continue;
        fs.writeFileSync(path.join(tmpDir, safeName), content, "utf8");
      }
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, finalDir);
      fs.writeFileSync(
        metaPath,
        JSON.stringify(
          {
            webVersion: targetVer,
            nativeVersion: this.currentVersion,
            status: "pending",
            updatedAt: Date.now(),
          },
          null,
          2
        ),
        "utf8"
      );
      try { fs.unlinkSync(stagingPath); } catch (_) {}
      this.stagedOtaVersion = targetVer;
      return { ok: true, webVersion: targetVer, size: res.size };
    } finally {
      this.isOtaStaging = false;
    }
  }

  startAutoPolling() {
    this.stopAutoPolling();
    // 启动 3 秒后自动首检，随后每 15 分钟后台实时轮询一次
    this.bootTimer = setTimeout(() => {
      this.check({ silent: true }).catch(() => {});
    }, 3000);
    this.pollTimer = setInterval(() => {
      const cfg = this.getConfig ? this.getConfig() : {};
      if (cfg.autoCheckUpdate === false) return;
      this.check({ silent: true }).catch(() => {});
    }, 15 * 60 * 1000);
  }

  stopAutoPolling() {
    clearTimeout(this.bootTimer);
    clearInterval(this.pollTimer);
    this.bootTimer = null;
    this.pollTimer = null;
  }

  async check({ silent = false, feedUrlOverride = "" } = {}) {
    const cfg = this.getConfig ? this.getConfig() : {};
    const feedUrl = String(feedUrlOverride || cfg.updateFeedUrl || DEFAULT_UPDATE_FEED_URL || "").trim();
    if (!feedUrl) {
      if (!silent) {
        const res = {
          state: "unconfigured",
          hasUpdate: false,
          currentVersion: this.currentVersion,
          message: "尚未配置更新推送地址，请先填入 update.json 链接或 GitHub/Gitee 仓库地址",
        };
        this._emit(res);
        return res;
      }
      return { state: "unconfigured", hasUpdate: false, currentVersion: this.currentVersion };
    }

    if (!silent) {
      this._emit({ state: "checking", message: "正在检查最新推送版本..." });
    }

    try {
      const manifest = await fetchUpdateManifest(feedUrl);
      // 若远端清单包含你推送的音源列表，静默热更新音源（无需升级软件版本，普通用户完全无感）
      let sourcesSyncResult = null;
      if (Array.isArray(manifest.sources) && manifest.sources.length && typeof this.onSourcesPush === "function") {
        try {
          sourcesSyncResult = await this.onSourcesPush(manifest.sources, manifest.sourcesVersion);
        } catch (_) {}
      }
      const effectiveVer = this.getEffectiveVersion();
      this.latestInfo = manifest;

      // 优先走应用内秒级热更新（OTA ~150KB，免下载 80MB 安装包，自动静默拉取就绪）
      const ota = manifest.ota;
      const canUseOta =
        ota &&
        ota.desktop &&
        ota.desktop.url &&
        compareVersions(ota.webVersion, effectiveVer) > 0 &&
        compareVersions(this.currentVersion, ota.minNativeVersion || "0.0.0") >= 0;

      if (canUseOta) {
        if (this.stagedOtaVersion !== ota.webVersion) {
          if (!silent) {
            this._emit({ state: "checking", message: `发现新版本 v${ota.webVersion}，正在静默同步热更新包...` });
          }
          try {
            await this.stageDesktopOta(ota);
          } catch (_) {}
        }
        if (this.stagedOtaVersion === ota.webVersion) {
          const isFirstPush = this.lastNotifiedVersion !== `ota:${ota.webVersion}`;
          this.lastNotifiedVersion = `ota:${ota.webVersion}`;
          const otaPayload = {
            state: "ota-ready",
            hasUpdate: true,
            isOta: true,
            silentPush: Boolean(silent && isFirstPush),
            currentVersion: effectiveVer,
            latestVersion: ota.webVersion,
            notes: manifest.notes,
            size: ota.desktop.size || 0,
            pubDate: manifest.pubDate,
          };
          if (!silent || isFirstPush) {
            this._emit(otaPayload);
          }
          return otaPayload;
        }
      }

      const hasUpdate = Boolean(manifest.downloadUrl) && compareVersions(manifest.version, effectiveVer) > 0;

      if (hasUpdate) {
        const isFirstPush = this.lastNotifiedVersion !== manifest.version;
        this.lastNotifiedVersion = manifest.version;
        const payload = {
          state: "available",
          hasUpdate: true,
          silentPush: Boolean(silent && isFirstPush),
          currentVersion: effectiveVer,
          latestVersion: manifest.version,
          notes: manifest.notes,
          downloadUrl: manifest.downloadUrl,
          sha256: manifest.sha256,
          size: manifest.size,
          pubDate: manifest.pubDate,
          force: manifest.force,
        };
        if (!silent || isFirstPush) {
          this._emit(payload);
        }
        return payload;
      }

      const upToDate = {
        state: "latest",
        hasUpdate: false,
        currentVersion: effectiveVer,
        latestVersion: manifest.version,
        notes: manifest.notes,
        message: `当前已是最新版本 v${effectiveVer}`,
      };
      if (!silent) this._emit(upToDate);
      return upToDate;
    } catch (err) {
      const fail = {
        state: "error",
        hasUpdate: false,
        currentVersion: this.currentVersion,
        message: err.message || "检查更新失败",
      };
      if (!silent) this._emit(fail);
      return fail;
    }
  }

  async download(infoOverride = null) {
    if (this.isDownloading) {
      throw new Error("新版本安装包正在下载中，请稍候");
    }
    const target = infoOverride || this.latestInfo;
    if (!target || !target.downloadUrl) {
      throw new Error("请先检查并获取到新版本下载地址");
    }
    this.isDownloading = true;
    this.downloadedInstallerPath = "";
    const version = normalizeVersion(target.version || target.latestVersion || "latest");
    const destPath = path.join(this.tempDir, "sakura-updates", `Sakura-Setup-${version}.exe`);

    this._emit({
      state: "downloading",
      latestVersion: version,
      percent: 0,
      received: 0,
      total: target.size || 0,
      speed: 0,
    });

    try {
      const res = await downloadFileWithSha256(target.downloadUrl, destPath, (p) => {
        this._emit({
          state: "downloading",
          latestVersion: version,
          percent: p.percent,
          received: p.received,
          total: p.total,
          speed: p.speed,
        });
      });

      if (target.sha256 && res.sha256 !== String(target.sha256).toLowerCase()) {
        try {
          fs.unlinkSync(destPath);
        } catch (_) {}
        throw new Error("安装包完整性校验（SHA-256）失败，已自动拦截，请重新下载");
      }

      this.downloadedInstallerPath = res.filePath;
      const donePayload = {
        state: "downloaded",
        latestVersion: version,
        filePath: res.filePath,
        size: res.size,
        sha256: res.sha256,
      };
      this._emit(donePayload);
      return donePayload;
    } catch (err) {
      this._emit({
        state: "error",
        latestVersion: version,
        message: err.message || "下载更新失败",
      });
      throw err;
    } finally {
      this.isDownloading = false;
    }
  }

  launchInstaller(installerPathOverride = "") {
    const filePath = installerPathOverride || this.downloadedInstallerPath;
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("未找到已下载的安装包文件，请重新下载");
    }
    const child = spawn(filePath, [], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return true;
  }
}

module.exports = {
  LiveUpdater,
  compareVersions,
  normalizeVersion,
  fetchUpdateManifest,
  DEFAULT_UPDATE_FEED_URL,
};
