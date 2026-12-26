const fs = require("fs");
const path = require("path");
const { encryptStringToBase64 } = require("../src/vault");

// 用法: node scripts/encrypt-push-source.js <脚本路径.js>
// 输出可直接粘贴进远端 update.json -> sources[].enc 的加密字符串（全链路不暴露明文）
const target = process.argv[2];
if (!target || !fs.existsSync(target)) {
  console.error("用法: node scripts/encrypt-push-source.js <音源脚本路径.js>");
  process.exit(1);
}
const code = fs.readFileSync(target, "utf8");
const enc = encryptStringToBase64(code);
const outJson = {
  id: `cloud_${path.basename(target, ".js").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 12) || "main"}`,
  enc,
};
const outFile = path.join(path.dirname(target), `${path.basename(target, ".js")}.encrypted.json`);
fs.writeFileSync(outFile, JSON.stringify(outJson, null, 2), "utf8");
console.log(`已生成加密推送片段: ${outFile} (${enc.length} chars)`);
