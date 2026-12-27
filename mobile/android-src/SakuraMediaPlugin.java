package com.sakura.musicplayer;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "SakuraMedia",
    permissions = {
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class SakuraMediaPlugin extends Plugin {
    private static volatile SakuraMediaPlugin activeInstance = null;
    private static volatile boolean pendingOverlayAfterPerm = false;
    private boolean notificationPermAsked = false;

    @Override
    public void load() {
        super.load();
        activeInstance = this;
    }

    public static void dispatchMediaControl(String action) {
        SakuraMediaPlugin inst = activeInstance;
        if (inst == null) return;
        JSObject ev = new JSObject();
        ev.put("action", action);
        inst.notifyListeners("mediaControl", ev);
    }

    public static void dispatchMediaSeek(long positionMs) {
        SakuraMediaPlugin inst = activeInstance;
        if (inst == null) return;
        JSObject ev = new JSObject();
        ev.put("action", "seek");
        ev.put("positionMs", positionMs);
        inst.notifyListeners("mediaControl", ev);
    }

    public static void markPendingOverlay() {
        pendingOverlayAfterPerm = true;
    }

    public static void dispatchOverlayState(boolean opened, boolean locked) {
        SakuraMediaPlugin inst = activeInstance;
        if (inst == null) return;
        JSObject ev = new JSObject();
        ev.put("opened", opened);
        ev.put("locked", locked);
        inst.notifyListeners("lyricOverlayState", ev);
    }

    public static void onHostResume(Context ctx) {
        if (!pendingOverlayAfterPerm) return;
        pendingOverlayAfterPerm = false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(ctx)) {
            startMediaService(ctx, new Intent(ctx, SakuraMediaService.class).setAction(SakuraMediaService.ACTION_LYRIC_OPEN));
        } else {
            dispatchOverlayState(false, false);
        }
    }

    private static void startMediaService(Context ctx, Intent intent) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent);
            } else {
                ctx.startService(intent);
            }
        } catch (Exception e) {
            try {
                ctx.startService(intent);
            } catch (Exception ignored) {
            }
        }
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        notificationPermAsked = true;
        requestPermissionForAlias("notifications", call, "notifPermsCallback");
    }

    @PermissionCallback
    private void notifPermsCallback(PluginCall call) {
        boolean granted = getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void updateMedia(PluginCall call) {
        Context ctx = getContext();
        // Android 13+ 首次播放时自动温和请求一次通知权限，让状态栏/下拉任务栏媒体控制浮窗立即可见
        if (Build.VERSION.SDK_INT >= 33 && !notificationPermAsked && Boolean.TRUE.equals(call.getBoolean("playing", false))) {
            if (getPermissionState("notifications") != PermissionState.GRANTED) {
                notificationPermAsked = true;
                try {
                    if (getActivity() != null) {
                        getActivity().requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 9527);
                    }
                } catch (Exception ignored) {
                }
            }
        }

        Intent i = new Intent(ctx, SakuraMediaService.class);
        i.setAction(SakuraMediaService.ACTION_UPDATE);
        if (call.hasOption("title")) i.putExtra("title", call.getString("title", ""));
        if (call.hasOption("artist")) i.putExtra("artist", call.getString("artist", ""));
        if (call.hasOption("artwork")) i.putExtra("artwork", call.getString("artwork", ""));
        if (call.hasOption("current")) i.putExtra("current", call.getString("current", ""));
        if (call.hasOption("next")) i.putExtra("next", call.getString("next", ""));
        if (call.hasOption("lyricLine")) i.putExtra("lyricLine", call.getString("lyricLine", ""));
        if (call.hasOption("playing")) i.putExtra("playing", Boolean.TRUE.equals(call.getBoolean("playing", false)));
        if (call.hasOption("rate")) {
            Float rt = call.getFloat("rate", 1.0f);
            i.putExtra("rate", rt != null ? rt : 1.0f);
        }
        if (call.hasOption("duration")) {
            Integer dur = call.getInt("duration", 0);
            i.putExtra("duration", dur != null ? dur.longValue() : 0L);
        }
        if (call.hasOption("position")) {
            Integer pos = call.getInt("position", 0);
            i.putExtra("position", pos != null ? pos.longValue() : 0L);
        }
        startMediaService(ctx, i);

        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void toggleDesktopLyric(PluginCall call) {
        Context ctx = getContext();
        boolean currentlyOpen = SakuraMediaService.isOverlayShowing();
        if (currentlyOpen) {
            Intent i = new Intent(ctx, SakuraMediaService.class);
            i.setAction(SakuraMediaService.ACTION_LYRIC_CLOSE);
            try { ctx.startService(i); } catch (Exception ignored) {}
            JSObject ret = new JSObject();
            ret.put("opened", false);
            ret.put("needPermission", false);
            call.resolve(ret);
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            pendingOverlayAfterPerm = true;
            try {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + ctx.getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(permIntent);
            } catch (Exception ignored) {
            }
            JSObject ret = new JSObject();
            ret.put("opened", false);
            ret.put("needPermission", true);
            call.resolve(ret);
            return;
        }

        Intent i = new Intent(ctx, SakuraMediaService.class);
        i.setAction(SakuraMediaService.ACTION_LYRIC_OPEN);
        startMediaService(ctx, i);
        JSObject ret = new JSObject();
        ret.put("opened", true);
        ret.put("needPermission", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void unlockDesktopLyric(PluginCall call) {
        Context ctx = getContext();
        if (SakuraMediaService.isOverlayShowing()) {
            Intent i = new Intent(ctx, SakuraMediaService.class);
            i.setAction(SakuraMediaService.ACTION_LYRIC_UNLOCK);
            try { ctx.startService(i); } catch (Exception ignored) {}
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context ctx = getContext();
        boolean hasOverlayPerm = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(ctx);
        boolean hasNotifPerm = Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("opened", SakuraMediaService.isOverlayShowing());
        ret.put("locked", SakuraMediaService.isOverlayLocked());
        ret.put("hasOverlayPermission", hasOverlayPerm);
        ret.put("hasNotificationPermission", hasNotifPerm);
        call.resolve(ret);
    }
}
