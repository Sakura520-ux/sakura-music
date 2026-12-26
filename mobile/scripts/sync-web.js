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

// 5. 基于桌面端 index.html 自动注入移动端 viewport、mobile-ui.css 与 mobile-bridge.js（先于 app.js 注入 window.api）
let html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
html = html.replace(
  /<meta name="viewport"[^>]*>/i,
  '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />'
);
html = html.replace(
  '<link rel="stylesheet" href="styles.css" />',
  '<link rel="stylesheet" href="styles.css" />\n  <link rel="stylesheet" href="mobile-ui.css" />'
);
html = html.replace(
  '<script src="app.js"></script>',
  '<script src="mobile-meta.js"></script>\n  <script src="mobile-bridge.js"></script>\n  <script src="app.js"></script>'
);
// 移动端增加底部 Tab 栏占位容器（由 mobile-bridge.js 动态绑定，保证与桌面共享全部事件）
html = html.replace(
  "</div>\n\n  <audio",
  `  <nav id="mobile-bottom-nav" class="mobile-bottom-nav" aria-label="主导航">
      <button class="mb-nav-btn active" data-mb-view="daily"><span>推荐</span></button>
      <button class="mb-nav-btn" data-mb-view="discover"><span>榜单</span></button>
      <button class="mb-nav-btn" data-mb-view="favorites"><span>喜欢</span></button>
      <button class="mb-nav-btn" data-mb-view="recognize"><span>识曲</span></button>
      <button class="mb-nav-btn" data-mb-action="menu"><span>更多</span></button>
    </nav>
    <div id="mobile-drawer-mask" class="mobile-drawer-mask hidden"></div>
  </div>

  <audio`
);

fs.writeFileSync(path.join(wwwDir, "index.html"), html, "utf8");
console.log(`移动端 Web 包已同步构建完成 -> ${wwwDir} (v${rootPkg.version})`);
