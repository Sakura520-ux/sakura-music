"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const rootDir = path.join(__dirname, "..");
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const version = String(process.env.BUILD_VER || rootPkg.version || "1.0.0").replace(/^v/i, "");
const minNativeVersion = String(process.env.MIN_NATIVE_VER || "1.0.3").replace(/^v/i, "");

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function buildDesktopOta() {
  const rendererDir = path.join(rootDir, "src", "renderer");
  const outDir = path.join(rootDir, "dist");
  fs.mkdirSync(outDir, { recursive: true });

  const fileList = [
    "index.html",
    "styles.css",
    "shazam-fp.js",
    "app.js",
    "desktop-lyric.html",
    "taskbar-lyric.html",
  ];
  const files = {};
  const fileHashes = {};
  for (const name of fileList) {
    const fp = path.join(rendererDir, name);
    if (fs.existsSync(fp)) {
      const text = fs.readFileSync(fp, "utf8");
      files[name] = text;
      fileHashes[name] = sha256Buffer(Buffer.from(text, "utf8"));
    }
  }
  // 附带最新加密托管音源密文（AES-256-GCM Base64），电脑端免重装 EXE 秒级热更新黄金线路
  const vaultBin = path.join(rootDir, "assets", "core-audio.bin");
  if (fs.existsSync(vaultBin)) {
    const b64 = fs.readFileSync(vaultBin).toString("base64");
    files["core-audio.b64"] = b64;
    fileHashes["core-audio.b64"] = sha256Buffer(Buffer.from(b64, "utf8"));
  }
  const bundle = {
    schema: 1,
    platform: "desktop",
    webVersion: version,
    minNativeVersion,
    builtAt: new Date().toISOString(),
    fileHashes,
    files,
  };
  const jsonBuf = Buffer.from(JSON.stringify(bundle), "utf8");
  const outPath = path.join(outDir, "ota-desktop.json");
  fs.writeFileSync(outPath, jsonBuf);
  const hash = sha256Buffer(jsonBuf);
  const metaPath = path.join(outDir, "ota-desktop.meta.json");
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ webVersion: version, minNativeVersion, sha256: hash, size: jsonBuf.length }, null, 2),
    "utf8"
  );
  console.log(`[OTA] 桌面端热更包已生成 -> ${outPath} (${(jsonBuf.length / 1024).toFixed(1)} KB, sha256=${hash.slice(0, 12)}...)`);
}

function buildMobileOta() {
  const wwwDir = path.join(rootDir, "mobile", "www");
  const outDir = path.join(rootDir, "mobile", "ota-dist");
  fs.mkdirSync(outDir, { recursive: true });

  const fileList = [
    "index.html",
    "styles.css",
    "shazam-fp.js",
    "app.js",
    "mobile-ui.css",
    "mobile-bridge.js",
    "mobile-meta.js",
  ];
  const files = {};
  const fileHashes = {};
  for (const name of fileList) {
    const fp = path.join(wwwDir, name);
    if (fs.existsSync(fp)) {
      const text = fs.readFileSync(fp, "utf8");
      files[name] = text;
      fileHashes[name] = sha256Buffer(Buffer.from(text, "utf8"));
    }
  }
  // 附带最新加密托管音源密文（AES-256-GCM Base64），手机端免重装 APK 1 秒无感热更新黄金线路
  const mobVaultBin = path.join(rootDir, "assets", "core-audio.bin");
  if (fs.existsSync(mobVaultBin)) {
    const b64 = fs.readFileSync(mobVaultBin).toString("base64");
    files["core-audio.b64"] = b64;
    fileHashes["core-audio.b64"] = sha256Buffer(Buffer.from(b64, "utf8"));
  }
  const bundle = {
    schema: 1,
    platform: "mobile",
    webVersion: version,
    minNativeVersion,
    builtAt: new Date().toISOString(),
    fileHashes,
    files,
  };
  const jsonBuf = Buffer.from(JSON.stringify(bundle), "utf8");
  const outPath = path.join(outDir, "ota-mobile.json");
  fs.writeFileSync(outPath, jsonBuf);
  const hash = sha256Buffer(jsonBuf);
  const metaPath = path.join(outDir, "ota-mobile.meta.json");
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ webVersion: version, minNativeVersion, sha256: hash, size: jsonBuf.length }, null, 2),
    "utf8"
  );
  console.log(`[OTA] 移动端热更包已生成 -> ${outPath} (${(jsonBuf.length / 1024).toFixed(1)} KB, sha256=${hash.slice(0, 12)}...)`);
}

const mode = process.argv[2] || "desktop";
if (mode === "mobile") {
  buildMobileOta();
} else if (mode === "both") {
  buildDesktopOta();
  buildMobileOta();
} else {
  buildDesktopOta();
}
