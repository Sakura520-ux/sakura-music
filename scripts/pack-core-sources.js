const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { encryptVaultPayload } = require("../src/vault");

// 打包内置加密音源：优先读取 music-player/private-sources/*.js，若为空则自动采集本机已启用的用户脚本
const privateDir = path.join(__dirname, "..", "private-sources");
const outFile = path.join(__dirname, "..", "assets", "core-audio.bin");

const items = [];

if (fs.existsSync(privateDir)) {
  const files = fs.readdirSync(privateDir).filter((f) => f.endsWith(".js"));
  for (const f of files) {
    const code = fs.readFileSync(path.join(privateDir, f), "utf8");
    const id = `managed_${crypto.createHash("md5").update(f).digest("hex").slice(0, 8)}`;
    items.push({ id, filename: f, code });
  }
}

if (!items.length && process.env.APPDATA) {
  const userPluginsDir = path.join(process.env.APPDATA, "sakura-music-player", "plugins");
  const metaPath = path.join(process.env.APPDATA, "sakura-music-player", "plugins-meta.json");
  if (fs.existsSync(metaPath) && fs.existsSync(userPluginsDir)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const enabled = (meta.plugins || []).filter((p) => p.enabled !== false);
    for (const p of enabled) {
      const fp = path.join(userPluginsDir, p.file);
      if (fs.existsSync(fp)) {
        const code = fs.readFileSync(fp, "utf8");
        items.push({
          id: `managed_${p.id}`,
          filename: p.file,
          code,
        });
      }
    }
  }
}

if (!items.length) {
  console.error("未找到可加密打包的音源脚本，请将 .js 放入 music-player/private-sources/ 后重试。");
  process.exit(1);
}

const payload = {
  sourcesVersion: `builtin-${Date.now()}`,
  updatedAt: new Date().toISOString(),
  sources: items,
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
const bin = encryptVaultPayload(payload);
fs.writeFileSync(outFile, bin);
console.log(`已加密封装 ${items.length} 个隐藏内置音源 -> ${outFile} (${bin.length} bytes)`);
