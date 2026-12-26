"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const rootDir = path.join(__dirname, "..");
const srcDir = path.join(rootDir, "src");
const backupDir = path.join(rootDir, ".src-backup-tmp");

let JavaScriptObfuscator = null;
try {
  JavaScriptObfuscator = require("javascript-obfuscator");
} catch (_) {
  console.error("缺少 javascript-obfuscator，请先执行 npm install");
  process.exit(1);
}

// 高强度混淆：专用于鉴权、加解密与隔离桥接模块（体积小、调用低频，可开满防护）
const HIGH_OPTS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.35,
  identifierNamesGenerator: "hexadecimal",
  numbersToExpressions: true,
  renameGlobals: false,
  rotateStringArray: true,
  shuffleStringArray: true,
  splitStrings: true,
  splitStringsChunkLength: 6,
  stringArray: true,
  stringArrayEncoding: ["rc4"],
  stringArrayThreshold: 1,
  transformObjectKeys: true,
  unicodeEscapeSequence: false,
};

// 稳健混淆：专用于主进程与 UI 主逻辑（保证 144Hz 渲染与音频播放零卡顿）
const BALANCED_OPTS = {
  compact: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  identifierNamesGenerator: "hexadecimal",
  numbersToExpressions: false,
  renameGlobals: false,
  rotateStringArray: true,
  shuffleStringArray: true,
  splitStrings: true,
  splitStringsChunkLength: 10,
  stringArray: true,
  stringArrayEncoding: ["base64"],
  stringArrayThreshold: 0.85,
  transformObjectKeys: false,
};

function obfuscateFile(filePath, opts, targetEnv = "node") {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  const result = JavaScriptObfuscator.obfuscate(
    raw,
    Object.assign({}, opts, { target: targetEnv })
  );
  fs.writeFileSync(filePath, result.getObfuscatedCode(), "utf8");
  console.log(`[obfuscate] 已加固 -> ${path.relative(rootDir, filePath)}`);
}

function obfuscateMobileOutput() {
  const wwwDir = path.join(rootDir, "mobile", "www");
  obfuscateFile(path.join(wwwDir, "mobile-bridge.js"), BALANCED_OPTS, "browser");
  obfuscateFile(path.join(wwwDir, "app.js"), BALANCED_OPTS, "browser");
  execSync("node scripts/gen-ota-bundle.js mobile", {
    cwd: rootDir,
    stdio: "inherit",
  });
}

function runDesktopHardenedBuild() {
  if (fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  fs.cpSync(srcDir, backupDir, { recursive: true });
  try {
    obfuscateFile(path.join(srcDir, "admin-auth.js"), HIGH_OPTS, "node");
    obfuscateFile(path.join(srcDir, "vault.js"), HIGH_OPTS, "node");
    obfuscateFile(path.join(srcDir, "preload.js"), HIGH_OPTS, "node");
    obfuscateFile(path.join(srcDir, "main.js"), BALANCED_OPTS, "node");
    obfuscateFile(path.join(srcDir, "renderer", "app.js"), BALANCED_OPTS, "browser");

    // 基于已混淆的 renderer 生成桌面端应用内热更新包（~150KB，免重装秒级推送）
    execSync("node scripts/gen-ota-bundle.js desktop", {
      cwd: rootDir,
      stdio: "inherit",
    });

    execSync("npx electron-builder --win nsis --publish never", {
      cwd: rootDir,
      stdio: "inherit",
    });
    execSync("node scripts/gen-update-manifest.js", {
      cwd: rootDir,
      stdio: "inherit",
    });
  } finally {
    // 无论成功或失败，始终还原干净的源码目录，绝不污染本地仓库
    if (fs.existsSync(backupDir)) {
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.renameSync(backupDir, srcDir);
    }
  }
}

const mode = process.argv[2] || "desktop";
if (mode === "mobile") {
  obfuscateMobileOutput();
} else {
  runDesktopHardenedBuild();
}
