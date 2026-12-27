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
import android.os.Build;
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

    private static final String PREFS_NAME = "sakura_lyric_overlay_prefs";
    private static final String KEY_LYRIC_Y = "lyric_y";
    private static final String KEY_LYRIC_FONT = "lyric_font_sp";

    private static volatile SakuraMediaService instance = null;
    private static volatile boolean overlayShowing = false;
    private static volatile boolean overlayLocked = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artExecutor = Executors.newSingleThreadExecutor();

    private MediaSession mediaSession;
    private NotificationManager notifManager;
    private PowerManager.WakeLock wakeLock;
    private boolean isForegroundStarted = false;

    // 当前曲目与歌词状态
    private String curTitle = "Sakura 音乐";
    private String curArtist = "高解析音乐播放器";
    private String curArtworkUrl = "";
    private Bitmap curArtworkBmp = null;
    private String curLyricMain = "Sakura · 桌面歌词";
    private String curLyricSub = "";
    private boolean curPlaying = false;
    private long curDurationMs = 0L;
    private long curPositionMs = 0L;

    // 桌面悬浮歌词视图
    private WindowManager windowManager;
    private WindowManager.LayoutParams overlayLp;
    private LinearLayout overlayRoot;
    private LinearLayout overlayBar;
    private TextView overlayPlayBtn;
    private TextView overlayMainTv;
    private TextView overlaySubTv;
    private float lyricFontSp = 18f;
    private boolean controlsVisible = false;

    private final Runnable hideControlsRunnable = () -> {
        controlsVisible = false;
        updateOverlayChrome();
    };

    public static boolean isOverlayShowing() {
        return overlayShowing;
    }

    public static boolean isOverlayLocked() {
        return overlayLocked;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notifManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        windowManager = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        lyricFontSp = Math.max(13f, Math.min(26f, sp.getFloat(KEY_LYRIC_FONT, 18f)));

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
            ch.setDescription("状态栏与下拉通知栏音乐播放浮窗控制（上一首 / 暂停 / 下一首）");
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
                public void onStop() {
                    if (curPlaying) SakuraMediaPlugin.dispatchMediaControl("toggle");
                }
            });
            mediaSession.setActive(true);
        } catch (Exception ignored) {
        }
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
            String lm = intent.getStringExtra("current");
            String ls = intent.getStringExtra("next");
            boolean playing = intent.getBooleanExtra("playing", curPlaying);
            long dur = intent.getLongExtra("duration", curDurationMs);
            long pos = intent.getLongExtra("position", curPositionMs);

            if (t != null && !t.isEmpty()) curTitle = t;
            if (a != null) curArtist = a;
            if (lm != null && !lm.isEmpty()) curLyricMain = lm;
            if (ls != null) curLyricSub = ls;
            curPlaying = playing;
            if (dur > 0) curDurationMs = dur;
            if (pos >= 0) curPositionMs = pos;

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
            mainHandler.post(() -> {
                if (overlayShowing && overlayLocked) {
                    setOverlayLockedInternal(false, true);
                } else if (overlayShowing) {
                    hideOverlayInternal();
                } else {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
                        Toast.makeText(this, "请先在 Sakura 播放页开启桌面歌词并授予悬浮窗权限", Toast.LENGTH_SHORT).show();
                    } else {
                        showOverlayInternal();
                    }
                }
            });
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
                    | PlaybackState.ACTION_STOP;
            int st = curPlaying ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
            PlaybackState pb = new PlaybackState.Builder()
                    .setActions(actions)
                    .setState(st, curPositionMs, curPlaying ? 1.0f : 0f)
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
                .setSubText(overlayShowing ? "桌面歌词已开启" : "Sakura")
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
        String lyricLabel = (overlayShowing && overlayLocked) ? "解锁词" : (overlayShowing ? "关词" : "桌面词");
        Notification.Action lyricAct = new Notification.Action.Builder(
                android.R.drawable.ic_menu_info_details,
                lyricLabel,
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
                    // Android 12+ 极少数后台受限场景兜底降级普通通知，绝不崩溃
                }
            }
            if (notifManager != null) {
                notifManager.notify(NOTIF_ID, notif);
            }
        } catch (Exception ignored) {
        }
    }

    // ==================== 系统级桌面悬浮歌词（透明无黑框 / 可拖动 / 轻点控歌 / 锁穿透） ====================
    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private TextView makeBarBtn(String label, View.OnClickListener onClick) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(9), dp(4), dp(9), dp(4));
        tv.setOnClickListener(v -> {
            scheduleAutoHideControls();
            onClick.onClick(v);
        });
        return tv;
    }

    private void showOverlayInternal() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            overlayShowing = false;
            SakuraMediaPlugin.dispatchOverlayState(false, false);
            return;
        }
        if (overlayRoot != null) {
            overlayShowing = true;
            refreshOverlayText();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(true, overlayLocked);
            return;
        }

        try {
            DisplayMetrics dm = getResources().getDisplayMetrics();
            SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            int savedY = sp.getInt(KEY_LYRIC_Y, Math.round(dm.heightPixels * 0.14f));

            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                    : WindowManager.LayoutParams.TYPE_PHONE;

            overlayLp = new WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    type,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                    PixelFormat.TRANSLUCENT
            );
            overlayLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            overlayLp.x = 0;
            overlayLp.y = Math.max(dp(24), Math.min(dm.heightPixels - dp(96), savedY));

            overlayRoot = new LinearLayout(this);
            overlayRoot.setOrientation(LinearLayout.VERTICAL);
            overlayRoot.setGravity(Gravity.CENTER_HORIZONTAL);
            overlayRoot.setPadding(dp(16), dp(6), dp(16), dp(8));

            // 顶部极简控制胶囊（平时隐藏，轻点歌词时浮现：上一曲 / 播放暂停 / 下一曲 / A- / A+ / 锁 / 关）
            overlayBar = new LinearLayout(this);
            overlayBar.setOrientation(LinearLayout.HORIZONTAL);
            overlayBar.setGravity(Gravity.CENTER);
            overlayBar.setPadding(dp(6), dp(3), dp(6), dp(3));
            GradientDrawable barBg = new GradientDrawable();
            barBg.setColor(0xCC121216);
            barBg.setCornerRadius(dp(99));
            barBg.setStroke(dp(1), 0x33FFFFFF);
            overlayBar.setBackground(barBg);
            overlayBar.setVisibility(View.GONE);

            overlayBar.addView(makeBarBtn("⏮", v -> SakuraMediaPlugin.dispatchMediaControl("prev")));
            overlayPlayBtn = makeBarBtn(curPlaying ? "⏸" : "▶", v -> SakuraMediaPlugin.dispatchMediaControl("toggle"));
            overlayBar.addView(overlayPlayBtn);
            overlayBar.addView(makeBarBtn("⏭", v -> SakuraMediaPlugin.dispatchMediaControl("next")));
            overlayBar.addView(makeBarBtn("A-", v -> adjustFontSize(-1.5f)));
            overlayBar.addView(makeBarBtn("A+", v -> adjustFontSize(1.5f)));
            overlayBar.addView(makeBarBtn("锁", v -> setOverlayLockedInternal(true, true)));
            overlayBar.addView(makeBarBtn("✕", v -> hideOverlayInternal()));

            LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
            );
            barLp.bottomMargin = dp(6);
            overlayRoot.addView(overlayBar, barLp);

            // 主歌词：纯白粗体 + 细腻阴影（默认完全透明背景，绝无廉价黑框）
            overlayMainTv = new TextView(this);
            overlayMainTv.setTextColor(Color.WHITE);
            overlayMainTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, lyricFontSp);
            overlayMainTv.setTypeface(Typeface.DEFAULT_BOLD);
            overlayMainTv.setGravity(Gravity.CENTER);
            overlayMainTv.setMaxLines(2);
            overlayMainTv.setEllipsize(TextUtils.TruncateAt.END);
            overlayMainTv.setShadowLayer(5.5f, 0f, 1.8f, 0xF0000000);
            overlayRoot.addView(overlayMainTv);

            // 副歌词（下一句）
            overlaySubTv = new TextView(this);
            overlaySubTv.setTextColor(0xD9F4F4F5);
            overlaySubTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11f, lyricFontSp - 5f));
            overlaySubTv.setGravity(Gravity.CENTER);
            overlaySubTv.setMaxLines(1);
            overlaySubTv.setEllipsize(TextUtils.TruncateAt.END);
            overlaySubTv.setShadowLayer(4.0f, 0f, 1.2f, 0xE6000000);
            LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
            );
            subLp.topMargin = dp(2);
            overlayRoot.addView(overlaySubTv, subLp);

            // 触摸逻辑：上下拖拽移动位置 + 轻点呼出/收起极简迷你控制栏
            overlayRoot.setOnTouchListener(new View.OnTouchListener() {
                private float downRawY;
                private int startY;
                private boolean moved;
                private final int touchSlop = dp(6);

                @Override
                public boolean onTouch(View v, MotionEvent event) {
                    if (overlayLocked) return false;
                    switch (event.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            downRawY = event.getRawY();
                            startY = overlayLp.y;
                            moved = false;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            float dy = event.getRawY() - downRawY;
                            if (Math.abs(dy) > touchSlop) moved = true;
                            if (moved && windowManager != null && overlayRoot != null) {
                                int maxH = getResources().getDisplayMetrics().heightPixels - dp(72);
                                overlayLp.y = Math.max(dp(18), Math.min(maxH, Math.round(startY + dy)));
                                try {
                                    windowManager.updateViewLayout(overlayRoot, overlayLp);
                                } catch (Exception ignored) {
                                }
                            }
                            return true;
                        case MotionEvent.ACTION_UP:
                        case MotionEvent.ACTION_CANCEL:
                            if (moved) {
                                getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                                        .edit().putInt(KEY_LYRIC_Y, overlayLp.y).apply();
                            } else {
                                controlsVisible = !controlsVisible;
                                updateOverlayChrome();
                                if (controlsVisible) scheduleAutoHideControls();
                                else mainHandler.removeCallbacks(hideControlsRunnable);
                            }
                            return true;
                    }
                    return false;
                }
            });

            windowManager.addView(overlayRoot, overlayLp);
            overlayShowing = true;
            overlayLocked = false;
            controlsVisible = true;
            refreshOverlayText();
            updateOverlayChrome();
            scheduleAutoHideControls();
            postOrUpdateNotification();
            SakuraMediaPlugin.dispatchOverlayState(true, false);
        } catch (Exception e) {
            overlayRoot = null;
            overlayShowing = false;
            SakuraMediaPlugin.dispatchOverlayState(false, false);
        }
    }

    private void adjustFontSize(float delta) {
        lyricFontSp = Math.max(13f, Math.min(26f, lyricFontSp + delta));
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putFloat(KEY_LYRIC_FONT, lyricFontSp).apply();
        if (overlayMainTv != null) overlayMainTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, lyricFontSp);
        if (overlaySubTv != null) overlaySubTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11f, lyricFontSp - 5f));
    }

    private void scheduleAutoHideControls() {
        mainHandler.removeCallbacks(hideControlsRunnable);
        mainHandler.postDelayed(hideControlsRunnable, 4000);
    }

    private void updateOverlayChrome() {
        if (overlayRoot == null || overlayBar == null) return;
        overlayBar.setVisibility(controlsVisible && !overlayLocked ? View.VISIBLE : View.GONE);
        if (controlsVisible && !overlayLocked) {
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(0x4509090B);
            bg.setCornerRadius(dp(14));
            overlayRoot.setBackground(bg);
        } else {
            overlayRoot.setBackgroundColor(Color.TRANSPARENT);
        }
    }

    private void setOverlayLockedInternal(boolean locked, boolean showToast) {
        overlayLocked = locked;
        if (overlayRoot != null && overlayLp != null && windowManager != null) {
            if (locked) {
                overlayLp.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
                controlsVisible = false;
                mainHandler.removeCallbacks(hideControlsRunnable);
            } else {
                overlayLp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
                controlsVisible = true;
                scheduleAutoHideControls();
            }
            updateOverlayChrome();
            try {
                windowManager.updateViewLayout(overlayRoot, overlayLp);
            } catch (Exception ignored) {
            }
        }
        postOrUpdateNotification();
        SakuraMediaPlugin.dispatchOverlayState(overlayShowing, overlayLocked);
        if (showToast) {
            Toast.makeText(
                    this,
                    locked ? "桌面歌词已锁定穿透（可在下拉通知栏或设置中解锁）" : "桌面歌词已解锁，可上下拖动位置",
                    Toast.LENGTH_SHORT
            ).show();
        }
    }

    private void hideOverlayInternal() {
        mainHandler.removeCallbacks(hideControlsRunnable);
        if (overlayRoot != null && windowManager != null) {
            try {
                windowManager.removeViewImmediate(overlayRoot);
            } catch (Exception ignored) {
            }
        }
        overlayRoot = null;
        overlayBar = null;
        overlayPlayBtn = null;
        overlayMainTv = null;
        overlaySubTv = null;
        overlayLp = null;
        overlayShowing = false;
        overlayLocked = false;
        controlsVisible = false;
        postOrUpdateNotification();
        SakuraMediaPlugin.dispatchOverlayState(false, false);
    }

    private void refreshOverlayText() {
        if (overlayMainTv != null) {
            overlayMainTv.setText(curLyricMain);
        }
        if (overlaySubTv != null) {
            if (curLyricSub == null || curLyricSub.trim().isEmpty()) {
                overlaySubTv.setVisibility(View.GONE);
            } else {
                overlaySubTv.setText(curLyricSub);
                overlaySubTv.setVisibility(View.VISIBLE);
            }
        }
        if (overlayPlayBtn != null) {
            overlayPlayBtn.setText(curPlaying ? "⏸" : "▶");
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
        instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
