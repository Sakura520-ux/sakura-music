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

// 1. 开启 usesCleartextTraffic="true"（确保 http:// 音频流与接口在 Android 9+ 正常播放），关闭 allowBackup 防止 adb 导出私有数据，锁定纯竖屏，并补充唤醒锁权限
let manifest = fs.readFileSync(manifestPath, "utf8");
if (!manifest.includes("usesCleartextTraffic")) {
  manifest = manifest.replace("<application", '<application android:usesCleartextTraffic="true"');
}
if (manifest.includes('android:allowBackup="true"')) {
  manifest = manifest.replace('android:allowBackup="true"', 'android:allowBackup="false"');
} else if (!manifest.includes("android:allowBackup=")) {
  manifest = manifest.replace("<application", '<application android:allowBackup="false"');
}
// 手机版强制锁定纯竖屏，禁止重力感应误触发横屏
if (/android:screenOrientation="[^"]*"/.test(manifest)) {
  manifest = manifest.replace(/android:screenOrientation="[^"]*"/, 'android:screenOrientation="portrait"');
} else {
  manifest = manifest.replace("<activity", '<activity\n            android:screenOrientation="portrait"');
}
const extraPerms = [
  "android.permission.INTERNET",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.WAKE_LOCK",
  "android.permission.RECORD_AUDIO",
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
  "android.permission.POST_NOTIFICATIONS",
];
for (const perm of extraPerms) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      "<application",
      `<uses-permission android:name="${perm}" />\n    <application`
    );
  }
}
if (!manifest.includes("com.sakura.musicplayer.SakuraMediaService")) {
  manifest = manifest.replace(
    "</application>",
    `        <service\n            android:name="com.sakura.musicplayer.SakuraMediaService"\n            android:enabled="true"\n            android:exported="false"\n            android:foregroundServiceType="mediaPlayback" />\n    </application>`
  );
}
fs.writeFileSync(manifestPath, manifest, "utf8");

// 2. 同步 versionName / versionCode，并注入官方 Gradle Release 签名配置（V1 + V2 + V3）与打包清理
if (fs.existsSync(gradlePath)) {
  let gradle = fs.readFileSync(gradlePath, "utf8");
  const ver = String(rootPkg.version || "1.0.0").replace(/^v/i, "");
  const parts = ver.split(".").map((n) => parseInt(n, 10) || 0);
  const verCode = Math.max(1, (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0));
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${verCode}`);
  gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${ver}"`);

  if (!gradle.includes("signingConfigs")) {
    const signingBlock = `    signingConfigs {
        release {
            def ksFile = System.getenv("SAKURA_KEYSTORE_FILE")
            if (ksFile) {
                storeFile file(ksFile)
                storePassword System.getenv("SAKURA_KEYSTORE_PASS")
                keyAlias System.getenv("SAKURA_KEY_ALIAS")
                keyPassword System.getenv("SAKURA_KEY_PASS")
                enableV1Signing true
                enableV2Signing true
                enableV3Signing true
            }
        }
    }
    packagingOptions {
        resources {
            excludes.add("META-INF/*.version")
            excludes.add("META-INF/proguard/*")
        }
    }
    buildTypes {`;
    gradle = gradle.replace(/buildTypes\s*\{/, signingBlock);
  }
  if (!gradle.includes("signingConfig signingConfigs.release")) {
    gradle = gradle.replace(
      /(buildTypes\s*\{\s*release\s*\{)/,
      `$1\n            if (System.getenv("SAKURA_KEYSTORE_FILE")) {\n                signingConfig signingConfigs.release\n            }`
    );
  }
  fs.writeFileSync(gradlePath, gradle, "utf8");
}

// 3. 彻底替换 Capacitor 默认蓝叉图标为 Sakura 高清黑曜石声波正式图标，并清除自适应蓝叉矢量资源
if (!fs.existsSync(iconSrc)) {
  console.error(`未找到正式图标文件: ${iconSrc}`);
  process.exit(1);
}
const resDir = path.join(appDir, "src", "main", "res");
// 删除 Android 8+ 自适应图标目录（Capacitor 默认蓝色 X 矢量图标优先级高于 mipmap PNG，必须清除）
const anydpiDir = path.join(resDir, "mipmap-anydpi-v26");
if (fs.existsSync(anydpiDir)) {
  fs.rmSync(anydpiDir, { recursive: true, force: true });
}
// 清理 Capacitor 默认蓝色 X 前景/背景矢量 XML
for (const rel of [
  path.join("drawable", "ic_launcher_foreground.xml"),
  path.join("drawable-v24", "ic_launcher_foreground.xml"),
  path.join("drawable", "ic_launcher_background.xml"),
]) {
  const target = path.join(resDir, rel);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });
}
const bgXml = path.join(resDir, "values", "ic_launcher_background.xml");
if (fs.existsSync(bgXml)) {
  fs.writeFileSync(
    bgXml,
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#09090B</color>\n</resources>\n',
    "utf8"
  );
}
// 将启动屏主题背景改为极简纯黑，消除打开瞬间闪现 Capacitor 默认启动图
const stylesXml = path.join(resDir, "values", "styles.xml");
if (fs.existsSync(stylesXml)) {
  let styles = fs.readFileSync(stylesXml, "utf8");
  styles = styles.replace(/@drawable\/splash/g, "#09090B");
  fs.writeFileSync(stylesXml, styles, "utf8");
}
// 写入全部 5 档密度目录的正式 PNG 图标
const densities = ["mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"];
for (const d of densities) {
  const dir = path.join(resDir, d);
  fs.mkdirSync(dir, { recursive: true });
  for (const fname of ["ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"]) {
    fs.copyFileSync(iconSrc, path.join(dir, fname));
  }
}

// 3.5 为应用内直接下载并安装 APK 配置 FileProvider cache-path，并写入通知栏媒体浮窗专用极简「歌词」矢量图标
const drawableDir = path.join(resDir, "drawable");
fs.mkdirSync(drawableDir, { recursive: true });
const lyricOnSvgXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M4,4h16c1.1,0 2,0.9 2,2v12c0,1.1 -0.9,2 -2,2H4c-1.1,0 -2,-0.9 -2,-2V6c0,-1.1 0.9,-2 2,-2zM6,9v2h12V9H6zM6,13v2h8v-2H6z"/>
</vector>
`;
const lyricOffSvgXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M4,4h16c1.1,0 2,0.9 2,2v12c0,1.1 -0.9,2 -2,2H4c-1.1,0 -2,-0.9 -2,-2V6c0,-1.1 0.9,-2 2,-2zM4,6v12h16V6H4zM6,9h12v2H6V9zM6,13h8v2H6v-2z"/>
</vector>
`;
fs.writeFileSync(path.join(drawableDir, "ic_sakura_lyric_on.xml"), lyricOnSvgXml, "utf8");
fs.writeFileSync(path.join(drawableDir, "ic_sakura_lyric_off.xml"), lyricOffSvgXml, "utf8");

const filePathsXml = path.join(resDir, "xml", "file_paths.xml");
if (fs.existsSync(filePathsXml)) {
  let fp = fs.readFileSync(filePathsXml, "utf8");
  if (!fp.includes("sakura_updates")) {
    fp = fp.replace(
      "</paths>",
      '    <cache-path name="sakura_updates" path="sakura-updates/" />\n</paths>'
    );
    fs.writeFileSync(filePathsXml, fp, "utf8");
  }
}

// 4. 注入 Android 原生应用内热更新插件（SakuraOTAPlugin）与防白屏自愈回滚 MainActivity
const javaPkgDir = path.join(appDir, "src", "main", "java", "com", "sakura", "musicplayer");
fs.mkdirSync(javaPkgDir, { recursive: true });

const otaPluginJava = `package com.sakura.musicplayer;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

@CapacitorPlugin(
    name = "SakuraOTA",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class SakuraOTAPlugin extends Plugin {
    public static final String OTA_DIR_NAME = "sakura-ota";
    public static final String OTA_TMP_NAME = "sakura-ota-tmp";
    public static final String OTA_META_NAME = "ota-meta.json";
    private volatile File lastDownloadedApk = null;
    private volatile boolean isApkDownloading = false;
    private volatile boolean isRecordingPcm = false;
    private volatile boolean cancelRecordFlag = false;

    public static String getNativeVersion(Context ctx) {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return pi.versionName != null ? pi.versionName : "1.0.0";
        } catch (Exception e) {
            return "1.0.0";
        }
    }

    public static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteRecursive(c);
            }
        }
        f.delete();
    }

    public static String readUtf8(File f) throws Exception {
        byte[] buf = new byte[(int) f.length()];
        try (FileInputStream fis = new FileInputStream(f)) {
            int off = 0;
            while (off < buf.length) {
                int r = fis.read(buf, off, buf.length - off);
                if (r < 0) break;
                off += r;
            }
        }
        return new String(buf, StandardCharsets.UTF_8);
    }

    public static void writeUtf8(File f, String text) throws Exception {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private void copyAssetIfExists(Context ctx, String assetPath, File destFile) {
        try (InputStream is = ctx.getAssets().open(assetPath);
             FileOutputStream fos = new FileOutputStream(destFile)) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = is.read(buf)) > 0) {
                fos.write(buf, 0, len);
            }
        } catch (Exception ignored) {
        }
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b & 0xff));
        }
        return sb.toString();
    }

    private boolean launchApkInstaller(File apkFile) {
        Context ctx = getContext();
        if (apkFile == null || !apkFile.exists()) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (!ctx.getPackageManager().canRequestPackageInstalls()) {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + ctx.getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(permIntent);
                return false;
            }
        }
        Uri apkUri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apkFile);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
        return true;
    }

    private String downloadSingleApk(String targetUrl, File destFile, String version) throws Exception {
        String currentUrl = targetUrl;
        HttpURLConnection conn = null;
        for (int hops = 0; hops < 6; hops++) {
            URL url = new URL(currentUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(9000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", "Sakura-Android-Updater/1.2");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new Exception("重定向地址为空");
                currentUrl = new URL(url, loc).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new Exception("HTTP " + code);
            }
            break;
        }
        if (conn == null) throw new Exception("无法建立下载连接");

        long total = conn.getContentLengthLong();
        File parent = destFile.getParentFile();
        if (parent != null) parent.mkdirs();
        File partFile = new File(destFile.getAbsolutePath() + ".part");
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        long received = 0;
        long lastEmit = System.currentTimeMillis();
        long lastBytes = 0;

        try (InputStream is = conn.getInputStream();
             FileOutputStream fos = new FileOutputStream(partFile)) {
            byte[] buf = new byte[16384];
            int len;
            while ((len = is.read(buf)) > 0) {
                fos.write(buf, 0, len);
                md.update(buf, 0, len);
                received += len;
                long now = System.currentTimeMillis();
                if (now - lastEmit >= 180) {
                    double dt = Math.max(0.1, (now - lastEmit) / 1000.0);
                    long speed = Math.round((received - lastBytes) / dt);
                    int percent = total > 0 ? (int) Math.min(99, Math.round((received * 100.0) / total)) : 0;
                    JSObject ev = new JSObject();
                    ev.put("version", version);
                    ev.put("percent", percent);
                    ev.put("received", received);
                    ev.put("total", total > 0 ? total : 0);
                    ev.put("speed", speed);
                    notifyListeners("apkDownloadProgress", ev);
                    lastEmit = now;
                    lastBytes = received;
                }
            }
        } catch (Exception e) {
            partFile.delete();
            throw e;
        } finally {
            conn.disconnect();
        }

        if (received < 500_000) {
            partFile.delete();
            throw new Exception("下载文件不完整");
        }
        if (destFile.exists()) destFile.delete();
        if (!partFile.renameTo(destFile)) {
            partFile.delete();
            throw new Exception("保存安装包失败");
        }
        JSObject doneEv = new JSObject();
        doneEv.put("version", version);
        doneEv.put("percent", 100);
        doneEv.put("received", received);
        doneEv.put("total", total > 0 ? total : received);
        doneEv.put("speed", 0);
        notifyListeners("apkDownloadProgress", doneEv);
        return bytesToHex(md.digest());
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        if (isApkDownloading) {
            call.reject("新版本正在软件内下载中，请稍候");
            return;
        }
        JSArray rawUrls = call.getArray("urls");
        String singleUrl = call.getString("url", "");
        String version = call.getString("version", "latest");
        String expectedSha = call.getString("expectedSha256", "");
        List<String> urls = new ArrayList<>();
        if (rawUrls != null) {
            for (int i = 0; i < rawUrls.length(); i++) {
                String u = rawUrls.optString(i, "").trim();
                if (!u.isEmpty()) urls.add(u);
            }
        }
        if (urls.isEmpty() && singleUrl != null && !singleUrl.trim().isEmpty()) {
            urls.add(singleUrl.trim());
        }
        if (urls.isEmpty()) {
            call.reject("缺少安装包下载地址");
            return;
        }

        isApkDownloading = true;
        final String safeVer = version.replaceAll("[^0-9A-Za-z._-]", "");
        final String expectLower = expectedSha == null ? "" : expectedSha.trim().toLowerCase();
        new Thread(() -> {
            try {
                File updateDir = new File(getContext().getCacheDir(), "sakura-updates");
                File destFile = new File(updateDir, "Sakura-" + (safeVer.isEmpty() ? "latest" : safeVer) + ".apk");
                Exception lastErr = null;
                boolean downloaded = false;
                for (String u : urls) {
                    try {
                        String actualSha = downloadSingleApk(u, destFile, version);
                        if (!expectLower.isEmpty() && !expectLower.equals(actualSha)) {
                            destFile.delete();
                            throw new Exception("安装包 SHA-256 校验失败，切换下一线路");
                        }
                        downloaded = true;
                        break;
                    } catch (Exception e) {
                        lastErr = e;
                    }
                }
                if (!downloaded) {
                    throw lastErr != null ? lastErr : new Exception("下载安装包失败");
                }
                lastDownloadedApk = destFile;
                final boolean launched = launchApkInstaller(destFile);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("filePath", destFile.getAbsolutePath());
                ret.put("launched", launched);
                ret.put("needPermission", !launched);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("应用内下载更新失败: " + e.getMessage());
            } finally {
                isApkDownloading = false;
            }
        }).start();
    }

    @PluginMethod
    public void installDownloadedApk(PluginCall call) {
        if (lastDownloadedApk == null || !lastDownloadedApk.exists()) {
            call.reject("尚未下载新版安装包");
            return;
        }
        try {
            boolean launched = launchApkInstaller(lastDownloadedApk);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("launched", launched);
            ret.put("needPermission", !launched);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("启动系统安装器失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopRecordAudio(PluginCall call) {
        cancelRecordFlag = true;
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void recordAudioPcm(PluginCall call) {
        if (isRecordingPcm) {
            call.reject("正在听歌识曲录音中");
            return;
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "recordAudioPermsCallback");
            return;
        }
        startNativePcmCapture(call);
    }

    @PermissionCallback
    private void recordAudioPermsCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startNativePcmCapture(call);
        } else {
            call.reject("未授予麦克风权限，请在手机系统设置中允许 Sakura 使用麦克风");
        }
    }

    private void startNativePcmCapture(PluginCall call) {
        final int durationMs = Math.max(3000, Math.min(10000, call.getInt("durationMs", 6000)));
        final int sampleRate = 16000;
        isRecordingPcm = true;
        cancelRecordFlag = false;

        new Thread(() -> {
            AudioRecord recorder = null;
            try {
                int minBuf = AudioRecord.getMinBufferSize(
                        sampleRate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT
                );
                int bufSize = Math.max(minBuf * 2, sampleRate * 2 / 4);
                int[] sources = new int[] {
                        MediaRecorder.AudioSource.MIC,
                        MediaRecorder.AudioSource.VOICE_RECOGNITION,
                        MediaRecorder.AudioSource.DEFAULT
                };
                for (int src : sources) {
                    try {
                        AudioRecord cand = new AudioRecord(
                                src,
                                sampleRate,
                                AudioFormat.CHANNEL_IN_MONO,
                                AudioFormat.ENCODING_PCM_16BIT,
                                bufSize
                        );
                        if (cand.getState() == AudioRecord.STATE_INITIALIZED) {
                            recorder = cand;
                            break;
                        }
                        cand.release();
                    } catch (Exception ignored) {
                    }
                }
                if (recorder == null) {
                    call.reject("无法初始化手机麦克风，请检查是否有其他应用正在占用录音");
                    return;
                }

                recorder.startRecording();
                int targetBytes = (sampleRate * 2 * durationMs) / 1000;
                ByteArrayOutputStream baos = new ByteArrayOutputStream(targetBytes);
                byte[] chunk = new byte[4096];
                long startAt = System.currentTimeMillis();

                while (!cancelRecordFlag && baos.size() < targetBytes && (System.currentTimeMillis() - startAt) < durationMs + 1500) {
                    int read = recorder.read(chunk, 0, Math.min(chunk.length, targetBytes - baos.size()));
                    if (read > 0) {
                        baos.write(chunk, 0, read);
                    } else if (read < 0) {
                        break;
                    }
                }
                try {
                    recorder.stop();
                } catch (Exception ignored) {
                }

                if (cancelRecordFlag) {
                    JSObject canceled = new JSObject();
                    canceled.put("canceled", true);
                    call.resolve(canceled);
                    return;
                }
                byte[] pcmBytes = baos.toByteArray();
                if (pcmBytes.length < sampleRate * 2) {
                    call.reject("录音时长过短，请重试");
                    return;
                }
                String b64 = Base64.encodeToString(pcmBytes, Base64.NO_WRAP);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("sampleRate", sampleRate);
                ret.put("byteLength", pcmBytes.length);
                ret.put("pcmBase64", b64);
                call.resolve(ret);
            } catch (SecurityException se) {
                call.reject("麦克风权限被拒绝，请在系统设置中允许 Sakura 使用麦克风");
            } catch (Exception e) {
                call.reject("录音失败: " + e.getMessage());
            } finally {
                if (recorder != null) {
                    try {
                        recorder.release();
                    } catch (Exception ignored) {
                    }
                }
                isRecordingPcm = false;
            }
        }).start();
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        Context ctx = getContext();
        String nativeVer = getNativeVersion(ctx);
        String webVer = nativeVer;
        boolean isOta = false;
        try {
            File metaFile = new File(ctx.getFilesDir(), OTA_META_NAME);
            File otaIndex = new File(new File(ctx.getFilesDir(), OTA_DIR_NAME), "index.html");
            if (metaFile.exists() && otaIndex.exists()) {
                JSONObject meta = new JSONObject(readUtf8(metaFile));
                if (nativeVer.equals(meta.optString("nativeVersion", ""))) {
                    String wv = meta.optString("webVersion", "");
                    if (!wv.isEmpty()) {
                        webVer = wv;
                        isOta = true;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("nativeVersion", nativeVer);
        ret.put("webVersion", webVer);
        ret.put("isOta", isOta);
        call.resolve(ret);
    }

    @PluginMethod
    public void stageBundle(PluginCall call) {
        String webVersion = call.getString("webVersion", "");
        JSObject files = call.getObject("files");
        if (webVersion == null || webVersion.isEmpty() || files == null) {
            call.reject("热更新包参数无效");
            return;
        }
        Context ctx = getContext();
        File tmpDir = new File(ctx.getFilesDir(), OTA_TMP_NAME);
        File finalDir = new File(ctx.getFilesDir(), OTA_DIR_NAME);
        File metaFile = new File(ctx.getFilesDir(), OTA_META_NAME);
        try {
            deleteRecursive(tmpDir);
            if (!tmpDir.mkdirs()) throw new Exception("无法创建热更新目录");

            Iterator<String> keys = files.keys();
            int written = 0;
            while (keys.hasNext()) {
                String name = keys.next();
                if (name == null || name.contains("/") || name.contains("\\\\") || name.contains("..")) continue;
                String content = files.optString(name, null);
                if (content == null) continue;
                writeUtf8(new File(tmpDir, name), content);
                written++;
            }
            if (written < 2 || !new File(tmpDir, "index.html").exists()) {
                throw new Exception("热更新包缺少核心界面文件");
            }

            // 复制内置二进制资产（加密托管音源与图标），保持热更包极简 150KB
            copyAssetIfExists(ctx, "public/core-audio.bin", new File(tmpDir, "core-audio.bin"));
            copyAssetIfExists(ctx, "public/icon.png", new File(tmpDir, "icon.png"));

            deleteRecursive(finalDir);
            if (!tmpDir.renameTo(finalDir)) {
                throw new Exception("切换热更新目录失败");
            }

            JSONObject meta = new JSONObject();
            meta.put("webVersion", webVersion);
            meta.put("nativeVersion", getNativeVersion(ctx));
            meta.put("status", "pending");
            meta.put("updatedAt", System.currentTimeMillis());
            writeUtf8(metaFile, meta.toString());

            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("webVersion", webVersion);
            call.resolve(ret);
        } catch (Exception e) {
            deleteRecursive(tmpDir);
            call.reject("写入热更新包失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void applyNow(PluginCall call) {
        Context ctx = getContext();
        File finalDir = new File(ctx.getFilesDir(), OTA_DIR_NAME);
        File metaFile = new File(ctx.getFilesDir(), OTA_META_NAME);
        if (!new File(finalDir, "index.html").exists()) {
            call.reject("未找到待生效的热更新包");
            return;
        }
        try {
            if (metaFile.exists()) {
                JSONObject meta = new JSONObject(readUtf8(metaFile));
                meta.put("status", "booting");
                writeUtf8(metaFile, meta.toString());
            }
            final String otaPath = finalDir.getAbsolutePath();
            getActivity().runOnUiThread(() -> {
                if (getBridge() != null) {
                    getBridge().setServerBasePath(otaPath);
                }
            });
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("应用热更新失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void markReady(PluginCall call) {
        Context ctx = getContext();
        File metaFile = new File(ctx.getFilesDir(), OTA_META_NAME);
        try {
            if (metaFile.exists()) {
                JSONObject meta = new JSONObject(readUtf8(metaFile));
                if (!"verified".equals(meta.optString("status", ""))) {
                    meta.put("status", "verified");
                    writeUtf8(metaFile, meta.toString());
                }
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
`;

const mainActivityJava = `package com.sakura.musicplayer;

import android.content.pm.ActivityInfo;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import org.json.JSONObject;
import java.io.File;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SakuraOTAPlugin.class);
        registerPlugin(SakuraMediaPlugin.class);
        super.onCreate(savedInstanceState);
        // 锁定纯竖屏（禁止自动横屏），并保留系统原生自动分辨率/DPI适配（严禁改 preferredDisplayModeId 防止 2K/1.5K 机型 4/3 画面裁切）
        try {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
        } catch (Exception ignored) {
        }
        // 允许异步切歌与后台自动连播免手势直接播放，并锁死文字缩放为 100% 避免系统超大字体撑坏排版
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                android.webkit.WebSettings ws = this.bridge.getWebView().getSettings();
                ws.setMediaPlaybackRequiresUserGesture(false);
                ws.setSupportZoom(false);
                ws.setBuiltInZoomControls(false);
                ws.setDisplayZoomControls(false);
                ws.setTextZoom(100);
            }
        } catch (Exception ignored) {
        }

        // 启动检测已验证或待验证的热更新包（若上次启动白屏崩溃未上报 markReady 则自动回滚内置版）
        try {
            File filesDir = getFilesDir();
            File otaDir = new File(filesDir, SakuraOTAPlugin.OTA_DIR_NAME);
            File metaFile = new File(filesDir, SakuraOTAPlugin.OTA_META_NAME);
            if (metaFile.exists() && new File(otaDir, "index.html").exists()) {
                JSONObject meta = new JSONObject(SakuraOTAPlugin.readUtf8(metaFile));
                String curNative = SakuraOTAPlugin.getNativeVersion(this);
                String metaNative = meta.optString("nativeVersion", "");
                String status = meta.optString("status", "");

                if (!curNative.equals(metaNative) || "booting".equals(status)) {
                    // 覆盖安装了新版 APK 或上次热更启动异常 -> 自动清理热更并回滚内置稳定版
                    SakuraOTAPlugin.deleteRecursive(otaDir);
                    metaFile.delete();
                } else {
                    if ("pending".equals(status)) {
                        meta.put("status", "booting");
                        SakuraOTAPlugin.writeUtf8(metaFile, meta.toString());
                    }
                    if (this.bridge != null) {
                        this.bridge.setServerBasePath(otaDir.getAbsolutePath());
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        try {
            SakuraMediaPlugin.onHostResume(this);
        } catch (Exception ignored) {
        }
    }
}
`;

fs.writeFileSync(path.join(javaPkgDir, "SakuraOTAPlugin.java"), otaPluginJava, "utf8");
fs.writeFileSync(path.join(javaPkgDir, "MainActivity.java"), mainActivityJava, "utf8");
for (const extraJava of ["SakuraMediaService.java", "SakuraMediaPlugin.java"]) {
  const srcJava = path.join(mobileDir, "android-src", extraJava);
  if (!fs.existsSync(srcJava)) {
    console.error(`缺少原生服务源码: ${srcJava}`);
    process.exit(1);
  }
  fs.copyFileSync(srcJava, path.join(javaPkgDir, extraJava));
}

console.log(`Android 工程自动配置完成：version=${rootPkg.version}, usesCleartextTraffic=true, allowBackup=false, SakuraOTA + SakuraMedia(桌面歌词/通知栏播控) 已注入`);
