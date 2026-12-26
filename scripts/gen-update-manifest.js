const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const distDir = path.join(__dirname, "..", "dist");
const setupName = `Sakura-Setup-${pkg.version}.exe`;
const setupPath = path.join(distDir, setupName);

if (!fs.existsSync(setupPath)) {
  console.error(`未找到安装包: ${setupPath}`);
  process.exit(1);
}

const hash = crypto.createHash("sha256");
const buf = fs.readFileSync(setupPath);
hash.update(buf);
const sha256 = hash.digest("hex");

const manifest = {
  version: pkg.version,
  pubDate: new Date().toISOString(),
  file: setupName,
  downloadUrl: setupName,
  size: buf.length,
  sha256,
  force: false,
  sourcesVersion: `${pkg.version}-core`,
  sources: [],
  notes: `Sakura v${pkg.version} 更新内容：\n- 开箱即听：内置加密云端音源引擎，安装打开即可搜索/听歌/下载，支持后台静默热推送音源\n- 新增歌曲评论区：自动精准匹配全网精彩热评与最新评论，支持点赞与本地发评\n- 标准 Windows 中文向导安装包 + 15 分钟后台实时推送更新`,
};

const outPath = path.join(distDir, "update.json");
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), "utf8");
console.log(`已生成更新推送清单: ${outPath}`);
console.log(`VERSION=${manifest.version} SIZE=${manifest.size} SHA256=${sha256}`);
