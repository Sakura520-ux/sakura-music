package com.sakura.musicplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class SakuraMediaService extends Service {
    public static final String CHANNEL_ID = "sakura_media_playback_v1";
    public static final int NOTIF_ID = 202604;

    public static final String ACTION_UPDATE = "com.sakura.musicplayer.MEDIA_UPDATE";
    public static final String ACTION_PREV = "com.sakura.musicplayer.MEDIA_PREV";
    public static final String ACTION_TOGGLE = "com.sakura.musicplayer.MEDIA_TOGGLE";
    public static final String ACTION_NEXT = "com.sakura.musicplayer.MEDIA_NEXT";
    public static final String ACTION_STOP = "com.sakura.musicplayer.MEDIA_STOP";
    public static final String ACTION_LYRIC_OPEN = "com.sakura.musicplayer.LYRIC_OPEN";
    public static final String ACTION_LYRIC_CLOSE = "com.sakura.musicplayer.LYRIC_CLOSE";
    public static final String ACTION_LYRIC_UNLOCK = "com.sakura.musicplayer.LYRIC_UNLOCK";
    public static final String ACTION_LYRIC_TOGGLE_OR_UNLOCK = "com.sakura.musicplayer.LYRIC_TOGGLE_OR_UNLOCK";
    private static final String CUSTOM_ACTION_TOGGLE_LYRIC = "com.sakura.musicplayer.CUSTOM_TOGGLE_LYRIC";

    private static final String PREFS_NAME = "sakura_lyric_overlay_prefs";
    private static final String KEY_LYRIC_Y = "lyric_top_y_v2";
    private static final String KEY_LYRIC_FONT = "lyric_font_sp";

    private static volatile boolean overlayShowing = false;
    private static volatile boolean overlayLocked = true;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artExecutor = Executors.newSingleThreadExecutor();

    private MediaSession mediaSession;
    private NotificationManager notifManager;
    private PowerManager.WakeLock wakeLock;
    private boolean isForegroundStarted = false;

    // 媒体卡片信息（歌名/歌手/封面/进度/倍速）
    private String curTitle = "Sakura 音乐";
    private String curArtist = "高解析音乐";
    private String curArtworkUrl = "";
    private Bitmap curArtworkBmp = null;
    private boolean curPlaying = false;
    private long curDurationMs = 0L;
    private long curPositionMs = 0L;
    private float curPlaybackRate = 1.0f;

    // 顶部固定纯歌词（仅显示同步歌词本身，绝不显示歌名/歌手）
    private String curLyricPure = "";

    // 桌面悬浮歌词视图
    private WindowManager windowManager;
    private WindowManager.LayoutParams overlayLp;
    private LinearLayout overlayRoot;
    private LinearLayout overlayBar;
    private TextView overlayMainTv;
    private float lyricFontSp = 15.5f;

    public static boolean isOverlayShowing() {
        return overlayShowing;
    }

    public static boolean isOverlayLocked() {
        return overlayLocked;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        notifManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        windowManager = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        lyricFontSp = Math.max(12f, Math.min(24f, sp.getFloat(KEY_LYRIC_FONT, 15.5f)));

        createNotificationChannel();
        initMediaSession();
        initWakeLock();
    }

    private void initWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Sakura::MediaPlaybackLock");
                wakeLock.setReferenceCounted(false);
            }
        } catch (Exception ignored) {
        }
    }

    private void syncWakeLock(boolean playing) {
        try {
            if (wakeLock == null) return;
            if (playing) {
                if (!wakeLock.isHeld()) wakeLock.acquire(4 * 60 * 60 * 1000L);
            } else {
                if (wakeLock.isHeld()) wakeLock.release();
            }
        } catch (Exception ignored) {
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && notifManager != null) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "音乐播放控制",
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("状态栏与下拉通知栏音乐播放浮窗控制（进度条 / 上下切歌 / 暂停 / 歌词开关）");
            ch.setShowBadge(false);
            ch.setSound(null, null);
            ch.enableVibration(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notifManager.createNotificationChannel(ch);
        }
    }

    private void initMediaSession() {
        try {
            mediaSession = new MediaSession(this, "SakuraMusicSession");
            mediaSession.setFlags(
                    MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS
            );
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override
                public void onPlay() {
                    if (!curPlaying) SakuraMediaPlugin.dispatchMediaControl("toggle");
                }

                @Override
                public void onPause() {
                    if (curPlaying) SakuraMediaPlugin.dispatchMediaControl("toggle");
                }

                @Override
                public void onSkipToPrevious() {
                    SakuraMediaPlugin.dispatchMediaControl("prev");
                }

                @Override
                public void onSkipToNext() {
                    SakuraMediaPlugin.dispatchMediaControl("next");
                }

                @Override
                public void onSeekTo(long pos) {
                    long clamped = Math.max(0L, curDurationMs > 0 ? Math.min(pos, curDurationMs) : pos);
                    curPositionMs = clamped;
                    updateMediaSessionState();
                    SakuraMediaPlugin.dispatchMediaSeek(clamped);
                }

                @Override
                public void onCustomAction(String action, Bundle extras) {
                    if (CUSTOM_ACTION_TOGGLE_LYRIC.equals(action)) {
                        mainHandler.post(SakuraMediaService.this::toggleLyricFromNotification);
                    }
                }

                @Override
                public void onStop() {
                    if (curPlaying) SakuraMediaPlugin.dispatchMediaControl("toggle");
                }
            });
            mediaSession.setActive(true);
        } catch (Exception ignored) {
        }
    }

    private void toggleLyricFromNotification() {
        if (overlayShowing) {
            hideOverlayInternal();
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            SakuraMediaPlugin.markPendingOverlay();
            try {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(permIntent);
                Toast.makeText(this, "请开启悬浮窗权限，返回即自动显示顶部歌词", Toast.LENGTH_SHORT).show();
            } catch (Exception ignored) {
                Toast.makeText(this, "请在系统设置中允许 Sakura 显示在其他应用上层", Toast.LENGTH_SHORT).show();
            }
            return;
        }
        showOverlayInternal();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_STICKY;
        String action = intent.getAction();
        if (action == null) return START_STICKY;

        if (ACTION_UPDATE.equals(action)) {
            String t = intent.getStringExtra("title");
            String a = intent.getStringExtra("artist");
            String art = intent.getStringExtra("artwork");
            boolean playing = intent.getBooleanExtra("playing", curPlaying);
            long dur = intent.getLongExtra("duration", curDurationMs);
            long pos = intent.getLongExtra("position", curPositionMs);
            float rate = intent.getFloatExtra("rate", curPlaybackRate);

            if (t != null && !t.isEmpty()) curTitle = t;
            if (a != null) curArtist = a;
            if (intent.hasExtra("lyricLine")) {
                String lp = intent.getStringExtra("lyricLine");
                curLyricPure = lp != null ? lp.trim() : "";
            }
            curPlaying = playing;
            if (dur > 0) curDurationMs = dur;
            if (pos >= 0) curPositionMs = pos;
            if (rate > 0.25f && rate <= 4.0f) curPlaybackRate = rate;

            syncWakeLock(curPlaying);
            updateMediaSessionState();
            postOrUpdateNotification();
            mainHandler.post(this::refreshOverlayText);

            if (art != null && !art.isEmpty() && !art.equals(curArtworkUrl)) {
                curArtworkUrl = art;
                fetchArtworkAsync(art);
            }
        } else if (ACTION_PREV.equals(action)) {
            SakuraMediaPlugin.dispatchMediaControl("prev");
        } else if (ACTION_TOGGLE.equals(action)) {
            SakuraMediaPlugin.dispatchMediaControl("toggle");
        } else if (ACTION_NEXT.equals(action)) {
            SakuraMediaPlugin.dispatchMediaControl("next");
        } else if (ACTION_STOP.equals(action)) {
            if (curPlaying) SakuraMediaPlugin.dispatchMediaControl("toggle");
            stopSelfCleanly();
        } else if (ACTION_LYRIC_OPEN.equals(action)) {
            mainHandler.post(this::showOverlayInternal);
        } else if (ACTION_LYRIC_CLOSE.equals(action)) {
            mainHandler.post(this::hideOverlayInternal);
        } else if (ACTION_LYRIC_UNLOCK.equals(action)) {
            mainHandler.post(() -> setOverlayLockedInternal(false, true));
        } else if (ACTION_LYRIC_TOGGLE_OR_UNLOCK.equals(action)) {
            mainHandler.post(this::toggleLyricFromNotification);
        }
        return START_STICKY;
    }

    private void fetchArtworkAsync(final String urlStr) {
        artExecutor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL u = new URL(urlStr);
                conn = (HttpURLConnection) u.openConnection();
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("User-Agent", "Mozilla/5.0");
                if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                    try (InputStream is = conn.getInputStream()) {
                        Bitmap raw = BitmapFactory.decodeStream(is);
                        if (raw != null && urlStr.equals(curArtworkUrl)) {
                            Bitmap scaled = Bitmap.createScaledBitmap(raw, 256, 256, true);
                            if (scaled != raw) raw.recycle();
                            curArtworkBmp = scaled;
                            mainHandler.post(() -> {
                                updateMediaSessionState();
                                postOrUpdateNotification();
                            });
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private int getLyricActionIconRes(boolean isOn) {
        String name = isOn ? "ic_sakura_lyric_on" : "ic_sakura_lyric_off";
        int res = getResources().getIdentifier(name, "drawable", getPackageName());
        return res != 0 ? res : android.R.drawable.ic_menu_info_details;
    }

    private void updateMediaSessionState() {
        if (mediaSession == null) return;
        try {
            MediaMetadata.Builder mb = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, curTitle)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, curArtist.isEmpty() ? "Sakura" : curArtist);
            if (curDurationMs > 0) {
                mb.putLong(MediaMetadata.METADATA_KEY_DURATION, curDurationMs);
            }
            if (curArtworkBmp != null && !curArtworkBmp.isRecycled()) {
                mb.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, curArtworkBmp);
            }
            mediaSession.setMetadata(mb.build());

            long actions = PlaybackState.ACTION_PLAY
                    | PlaybackState.ACTION_PAUSE
                    | PlaybackState.ACTION_PLAY_PAUSE
                    | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                    | PlaybackState.ACTION_SKIP_TO_NEXT
                    | PlaybackState.ACTION_SEEK_TO
                    | PlaybackState.ACTION_STOP;
            int st = curPlaying ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
            float speed = curPlaying ? curPlaybackRate : 0f;

            PlaybackState.CustomAction lyricToggleCustom = new PlaybackState.CustomAction.Builder(
                    CUSTOM_ACTION_TOGGLE_LYRIC,
                    overlayShowing ? "关闭歌词" : "打开歌词",
                    getLyricActionIconRes(overlayShowing)
            ).build();

            PlaybackState pb = new PlaybackState.Builder()
                    .setActions(actions)
                    .setState(st, curPositionMs, speed)
                    .addCustomAction(lyricToggleCustom)
                    .build();
            mediaSession.setPlaybackState(pb);
        } catch (Exception ignored) {
        }
    }

    private PendingIntent makeServicePending(String action, int reqCode) {
        Intent i = new Intent(this, SakuraMediaService.class);
        i.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getService(this, reqCode, i, flags);
    }

    private int getSmallIconRes() {
        int res = getApplicationInfo().icon;
        return res != 0 ? res : android.R.drawable.ic_media_play;
    }

    private Bitmap getFallbackLargeIcon() {
        try {
            int res = getApplicationInfo().icon;
            if (res != 0) {
                return BitmapFactory.decodeResource(getResources(), res);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int contentFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            contentFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentPi = PendingIntent.getActivity(this, 100, openIntent, contentFlags);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        Bitmap largeIcon = (curArtworkBmp != null && !curArtworkBmp.isRecycled())
                ? curArtworkBmp
                : getFallbackLargeIcon();

        b.setSmallIcon(getSmallIconRes())
                .setContentTitle(curTitle)
                .setContentText(curArtist.isEmpty() ? "Sakura 音乐" : curArtist)
                .setSubText(overlayShowing ? "顶部歌词已开" : "Sakura")
                .setContentIntent(contentPi)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(curPlaying)
                .setShowWhen(false)
                .setOnlyAlertOnce(true);

        if (largeIcon != null) {
            b.setLargeIcon(largeIcon);
        }

        Notification.Action prevAct = new Notification.Action.Builder(
                android.R.drawable.ic_media_previous, "上一曲", makeServicePending(ACTION_PREV, 101)
        ).build();
        Notification.Action toggleAct = new Notification.Action.Builder(
                curPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                curPlaying ? "暂停" : "播放",
                makeServicePending(ACTION_TOGGLE, 102)
        ).build();
        Notification.Action nextAct = new Notification.Action.Builder(
                android.R.drawable.ic_media_next, "下一曲", makeServicePending(ACTION_NEXT, 103)
        ).build();
        Notification.Action lyricAct = new Notification.Action.Builder(
                getLyricActionIconRes(overlayShowing),
                overlayShowing ? "关闭歌词" : "打开歌词",
                makeServicePending(ACTION_LYRIC_TOGGLE_OR_UNLOCK, 104)
        ).build();

        b.addAction(prevAct);
        b.addAction(toggleAct);
        b.addAction(nextAct);
        b.addAction(lyricAct);

        Notification.MediaStyle style = new Notification.MediaStyle()
                .setShowActionsInCompactView(0, 1, 2);
        if (mediaSession != null) {
            style.setMediaSession(mediaSession.getSessionToken());
        }
        b.setStyle(style);
        return b.build();
    }

    private void postOrUpdateNotification() {
        try {
            Notification notif = buildNotification();
            if (!isForegroundStarted) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                    } else {
                        startForeground(NOTIF_ID, notif);
                    }
                    isForegroundStarted = true;
                    return;
                } catch (Exception ignored) {
                }
            }
            if (notifManager != null) {
                notifManager.notify(NOTIF_ID, notif);
            }
        } catch (Exception ignored) {
        }
    }

    // ==================== 顶部固定单行纯歌词（仅歌词本身，无歌名，默认固定触摸穿透） ====================
    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private int getDefaultTopY() {
        int statusBarH = dp(32);
        try {
            int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (resId > 0) statusBarH = getResources().getDimensionPixelSize(resId);
        } catch (Exception ignored) {
        }
        return statusBarH + dp(4);
    }

    private TextView makeBarBtn(String label, View.OnClickListener onClick) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(10), dp(4), dp(10), dp(4));
        tv.setOnClickListener(onClick);
        return tv;
    }

    private void showOverlayInternal() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            overlayShowing = false;
            updateMediaSessionState();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(false, true);
            return;
        }
        if (overlayRoot != null) {
            overlayShowing = true;
            refreshOverlayText();
            updateMediaSessionState();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(true, overlayLocked);
            return;
        }

        try {
            DisplayMetrics dm = getResources().getDisplayMetrics();
            SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            int defaultTop = getDefaultTopY();
            int savedY = sp.getInt(KEY_LYRIC_Y, defaultTop);

            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                    : WindowManager.LayoutParams.TYPE_PHONE;

            // 默认固定在屏幕上方并直接开启触摸穿透（FLAG_NOT_TOUCHABLE），绝不挡操作
            overlayLocked = true;
            overlayLp = new WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    type,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                    PixelFormat.TRANSLUCENT
            );
            overlayLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            overlayLp.x = 0;
            overlayLp.y = Math.max(dp(16), Math.min(dm.heightPixels - dp(64), savedY));

            overlayRoot = new LinearLayout(this);
            overlayRoot.setOrientation(LinearLayout.VERTICAL);
            overlayRoot.setGravity(Gravity.CENTER_HORIZONTAL);
            overlayRoot.setPadding(dp(18), dp(2), dp(18), dp(2));
            overlayRoot.setBackgroundColor(Color.TRANSPARENT);

            // 仅在设置中手动点「解锁位置」时才显示极简微调条，平时永久隐藏
            overlayBar = new LinearLayout(this);
            overlayBar.setOrientation(LinearLayout.HORIZONTAL);
            overlayBar.setGravity(Gravity.CENTER);
            overlayBar.setPadding(dp(6), dp(2), dp(6), dp(2));
            GradientDrawable barBg = new GradientDrawable();
            barBg.setColor(0xCC121216);
            barBg.setCornerRadius(dp(99));
            barBg.setStroke(dp(1), 0x33FFFFFF);
            overlayBar.setBackground(barBg);
            overlayBar.setVisibility(View.GONE);

            overlayBar.addView(makeBarBtn("A-", v -> adjustFontSize(-1f)));
            overlayBar.addView(makeBarBtn("A+", v -> adjustFontSize(1f)));
            overlayBar.addView(makeBarBtn("置顶复位", v -> resetToTop()));
            overlayBar.addView(makeBarBtn("固定", v -> setOverlayLockedInternal(true, true)));
            overlayBar.addView(makeBarBtn("关闭", v -> hideOverlayInternal()));

            LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
            );
            barLp.bottomMargin = dp(4);
            overlayRoot.addView(overlayBar, barLp);

            // 纯单行歌词：纯白高对比粗体 + 细腻阴影，彻底无歌名无黑框
            overlayMainTv = new TextView(this);
            overlayMainTv.setTextColor(Color.WHITE);
            overlayMainTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, lyricFontSp);
            overlayMainTv.setTypeface(Typeface.DEFAULT_BOLD);
            overlayMainTv.setGravity(Gravity.CENTER);
            overlayMainTv.setSingleLine(true);
            overlayMainTv.setEllipsize(TextUtils.TruncateAt.END);
            overlayMainTv.setShadowLayer(5.0f, 0f, 1.5f, 0xF0000000);
            overlayRoot.addView(overlayMainTv);

            // 解锁微调态支持上下拖动
            overlayRoot.setOnTouchListener(new View.OnTouchListener() {
                private float downRawY;
                private int startY;

                @Override
                public boolean onTouch(View v, MotionEvent event) {
                    if (overlayLocked) return false;
                    switch (event.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            downRawY = event.getRawY();
                            startY = overlayLp.y;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            if (windowManager != null && overlayRoot != null) {
                                int maxH = getResources().getDisplayMetrics().heightPixels - dp(56);
                                overlayLp.y = Math.max(dp(16), Math.min(maxH, Math.round(startY + (event.getRawY() - downRawY))));
                                try {
                                    windowManager.updateViewLayout(overlayRoot, overlayLp);
                                } catch (Exception ignored) {
                                }
                            }
                            return true;
                        case MotionEvent.ACTION_UP:
                        case MotionEvent.ACTION_CANCEL:
                            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                                    .edit().putInt(KEY_LYRIC_Y, overlayLp.y).apply();
                            return true;
                    }
                    return false;
                }
            });

            windowManager.addView(overlayRoot, overlayLp);
            overlayShowing = true;
            refreshOverlayText();
            updateMediaSessionState();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(true, true);
        } catch (Exception e) {
            overlayRoot = null;
            overlayShowing = false;
            updateMediaSessionState();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(false, true);
        }
    }

    private void resetToTop() {
        if (overlayRoot == null || overlayLp == null || windowManager == null) return;
        overlayLp.y = getDefaultTopY();
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putInt(KEY_LYRIC_Y, overlayLp.y).apply();
        try {
            windowManager.updateViewLayout(overlayRoot, overlayLp);
        } catch (Exception ignored) {
        }
    }

    private void adjustFontSize(float delta) {
        lyricFontSp = Math.max(12f, Math.min(24f, lyricFontSp + delta));
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putFloat(KEY_LYRIC_FONT, lyricFontSp).apply();
        if (overlayMainTv != null) overlayMainTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, lyricFontSp);
    }

    private void setOverlayLockedInternal(boolean locked, boolean showToast) {
        overlayLocked = locked;
        if (overlayRoot != null && overlayLp != null && windowManager != null) {
            if (locked) {
                overlayLp.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
                if (overlayBar != null) overlayBar.setVisibility(View.GONE);
                overlayRoot.setBackgroundColor(Color.TRANSPARENT);
            } else {
                overlayLp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
                if (overlayBar != null) overlayBar.setVisibility(View.VISIBLE);
                GradientDrawable bg = new GradientDrawable();
                bg.setColor(0x4509090B);
                bg.setCornerRadius(dp(12));
                overlayRoot.setBackground(bg);
            }
            refreshOverlayText();
            try {
                windowManager.updateViewLayout(overlayRoot, overlayLp);
            } catch (Exception ignored) {
            }
        }
        SakuraMediaPlugin.dispatchOverlayState(overlayShowing, overlayLocked);
        if (showToast) {
            Toast.makeText(
                    this,
                    locked ? "顶部歌词已固定" : "已解锁位置，上下拖动后点「固定」即可",
                    Toast.LENGTH_SHORT
            ).show();
        }
    }

    private void hideOverlayInternal() {
        if (overlayRoot != null && windowManager != null) {
            try {
                windowManager.removeViewImmediate(overlayRoot);
            } catch (Exception ignored) {
            }
        }
        overlayRoot = null;
        overlayBar = null;
        overlayMainTv = null;
        overlayLp = null;
        overlayShowing = false;
        overlayLocked = true;
        updateMediaSessionState();
        postOrUpdateNotification();
        SakuraMediaPlugin.dispatchOverlayState(false, true);
    }

    private void refreshOverlayText() {
        if (overlayMainTv == null) return;
        String text = curLyricPure != null ? curLyricPure.trim() : "";
        if (text.isEmpty()) {
            // 无歌词句时不显示歌名/歌手（解锁微调位置时仅展示提示字样便于对齐）
            if (!overlayLocked) {
                overlayMainTv.setText("拖动调整顶部歌词位置");
                overlayMainTv.setVisibility(View.VISIBLE);
            } else {
                overlayMainTv.setText("");
                overlayMainTv.setVisibility(View.INVISIBLE);
            }
        } else {
            overlayMainTv.setText(text);
            overlayMainTv.setVisibility(View.VISIBLE);
        }
    }

    private void stopSelfCleanly() {
        mainHandler.post(this::hideOverlayInternal);
        syncWakeLock(false);
        try {
            if (isForegroundStarted) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
                isForegroundStarted = false;
            }
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacksAndMessages(null);
        hideOverlayInternal();
        syncWakeLock(false);
        try {
            if (mediaSession != null) {
                mediaSession.setActive(false);
                mediaSession.release();
                mediaSession = null;
            }
        } catch (Exception ignored) {
        }
        try {
            artExecutor.shutdownNow();
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
