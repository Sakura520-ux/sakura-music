const fs = require("fs");
const path = require("path");

// 将桌面端最新 UI + 加密托管音源 core-audio.bin 同步构建为 Android Capacitor Web 资源包
const rootDir = path.join(__dirname, "..", "..");
const mobileDir = path.join(__dirname, "..");
const wwwDir = path.join(mobileDir, "www");
const rendererDir = path.join(rootDir, "src", "renderer");
const assetsDir = path.join(rootDir, "assets");
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const updaterSrc = fs.readFileSync(path.join(rootDir, "src", "updater.js"), "utf8");
const feedMatch = updaterSrc.match(/DEFAULT_UPDATE_FEED_URL\s*=\s*"([^"]*)"/);
const defaultFeedUrl = feedMatch ? feedMatch[1] : "";

fs.mkdirSync(wwwDir, { recursive: true });

// 1. 同步最新前端核心文件
const copyFiles = [
  [path.join(rendererDir, "styles.css"), path.join(wwwDir, "styles.css")],
  [path.join(rendererDir, "shazam-fp.js"), path.join(wwwDir, "shazam-fp.js")],
  [path.join(rendererDir, "app.js"), path.join(wwwDir, "app.js")],
  [path.join(assetsDir, "icon.png"), path.join(wwwDir, "icon.png")],
];
for (const [src, dst] of copyFiles) {
  if (fs.existsSync(src)) fs.copyFileSync(src, dst);
}

// 2. 同步加密托管音源包（AES-256-GCM 密文，手机端仅内存解密，零明文）
const vaultSrc = path.join(assetsDir, "core-audio.bin");
if (fs.existsSync(vaultSrc)) {
  fs.copyFileSync(vaultSrc, path.join(wwwDir, "core-audio.bin"));
}

// 3. 同步移动端专属样式与原生桥接层
fs.copyFileSync(path.join(mobileDir, "src", "mobile-ui.css"), path.join(wwwDir, "mobile-ui.css"));
fs.copyFileSync(path.join(mobileDir, "src", "mobile-bridge.js"), path.join(wwwDir, "mobile-bridge.js"));

// 4. 写入移动端运行时元数据（版本号与默认更新推送源）
const metaJs = `window.__SAKURA_MOBILE_META__ = ${JSON.stringify(
  {
    version: rootPkg.version || "1.0.0",
    defaultUpdateFeedUrl: defaultFeedUrl,
  },
  null,
  2
)};\n`;
fs.writeFileSync(path.join(wwwDir, "mobile-meta.js"), metaJs, "utf8");

// 5. 基于桌面端 index.html 自动注入静态 class="is-mobile"（杜绝首帧桌面宽视口撑大 WebView）、viewport、mobile-ui.css 与 mobile-bridge.js
let html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
html = html.replace(
  /<html([^>]*)>/i,
  (m, attrs) => (/\bclass=/i.test(attrs) ? m : `<html class="is-mobile"${attrs}>`)
);
html = html.replace(
  /<meta name="viewport"[^>]*>/i,
  '<meta name="viewport" content="width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />'
);
html = html.replace(
  '<link rel="stylesheet" href="styles.css" />',
  '<link rel="stylesheet" href="styles.css" />\n  <link rel="stylesheet" href="mobile-ui.css" />'
);
// 手机端移除 <audio> 的 crossorigin 属性，防止无 CORS 头的外部音乐 CDN 卡顿或静音
html = html.replace(
  '<audio id="audio-el" crossorigin="anonymous" preload="auto"></audio>',
  '<audio id="audio-el" preload="auto"></audio>'
);
html = html.replace(
  '<script src="app.js"></script>',
  '<script src="mobile-meta.js"></script>\n  <script src="mobile-bridge.js"></script>\n  <script src="app.js"></script>'
);
// 移动端注入原生 4 Tab 极简图标底栏（推荐 / 榜单 / 我的 / 设置）
html = html.replace(
  "</div>\n\n  <audio",
  `  <nav id="mobile-bottom-nav" class="mobile-bottom-nav" aria-label="主导航">
      <button class="mb-nav-btn active" data-mb-view="daily">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
        <span>推荐</span>
      </button>
      <button class="mb-nav-btn" data-mb-view="discover">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
        <span>榜单</span>
      </button>
      <button class="mb-nav-btn" data-mb-view="mine">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
        <span>我的</span>
      </button>
      <button class="mb-nav-btn" data-mb-view="settings">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        <span>设置</span>
      </button>
    </nav>
    <div id="mobile-drawer-mask" class="mobile-drawer-mask hidden"></div>
  </div>

  <audio`
);

fs.writeFileSync(path.join(wwwDir, "index.html"), html, "utf8");
console.log(`移动端 Web 包已同步构建完成 -> ${wwwDir} (v${rootPkg.version})`);
