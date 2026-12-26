const fs = require("fs");
const path = require("path");

// 在 `npx cap add android` 后自动配置 AndroidManifest（明文音频流/权限）、版本号与高清应用图标
const rootDir = path.join(__dirname, "..", "..");
const mobileDir = path.join(__dirname, "..");
const androidDir = path.join(mobileDir, "android");
const appDir = path.join(androidDir, "app");
const manifestPath = path.join(appDir, "src", "main", "AndroidManifest.xml");
const gradlePath = path.join(appDir, "build.gradle");
const iconSrc = path.join(rootDir, "assets", "icon.png");
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));

if (!fs.existsSync(manifestPath)) {
  console.error("未找到 AndroidManifest.xml，请先执行 npx cap add android");
  process.exit(1);
}

// 1. 开启 usesCleartextTraffic="true"（确保 http:// 音频流与接口在 Android 9+ 正常播放），关闭 allowBackup 防止 adb 导出私有数据，并补充唤醒锁权限
let manifest = fs.readFileSync(manifestPath, "utf8");
if (!manifest.includes("usesCleartextTraffic")) {
  manifest = manifest.replace("<application", '<application android:usesCleartextTraffic="true"');
}
if (manifest.includes('android:allowBackup="true"')) {
  manifest = manifest.replace('android:allowBackup="true"', 'android:allowBackup="false"');
} else if (!manifest.includes("android:allowBackup=")) {
  manifest = manifest.replace("<application", '<application android:allowBackup="false"');
}
const extraPerms = [
  "android.permission.INTERNET",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.WAKE_LOCK",
  "android.permission.RECORD_AUDIO",
];
for (const perm of extraPerms) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      "<application",
      `<uses-permission android:name="${perm}" />\n    <application`
    );
  }
}
fs.writeFileSync(manifestPath, manifest, "utf8");

// 2. 同步 versionName 与 versionCode 到 app/build.gradle
if (fs.existsSync(gradlePath)) {
  let gradle = fs.readFileSync(gradlePath, "utf8");
  const ver = String(rootPkg.version || "1.0.0").replace(/^v/i, "");
  const parts = ver.split(".").map((n) => parseInt(n, 10) || 0);
  const verCode = Math.max(1, (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0));
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${verCode}`);
  gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${ver}"`);
  fs.writeFileSync(gradlePath, gradle, "utf8");
}

// 3. 写入 Sakura 高清黑曜石声波图标到全密度 mipmap 目录
if (fs.existsSync(iconSrc)) {
  const resDir = path.join(appDir, "src", "main", "res");
  const densities = ["mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"];
  for (const d of densities) {
    const dir = path.join(resDir, d);
    if (!fs.existsSync(dir)) continue;
    for (const fname of ["ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"]) {
      fs.copyFileSync(iconSrc, path.join(dir, fname));
    }
  }
}

console.log(`Android 工程自动配置完成：version=${rootPkg.version}, usesCleartextTraffic=true, 图标已写入`);
