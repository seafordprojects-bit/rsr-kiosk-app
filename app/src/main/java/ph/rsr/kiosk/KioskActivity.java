package ph.rsr.kiosk;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.TextView;

/**
 * The kiosk screen: one full-screen WebView showing the RSR kiosk page, locked in place.
 * Recovers by itself from: no internet (retry), a crashed page (rebuild), a frozen page (reload).
 */
public class KioskActivity extends Activity implements Core.Host {
    private static final String TAG = "RSRKiosk";

    private FrameLayout root;
    private WebView web;
    /** Office tablet (owner 2026-12-08): the three pages stay open, one WebView each, keyed by folder; `web` is the
     *  one on screen. Empty on kiosk tablets and the roll-call phone (they keep their single WebView). */
    private final java.util.Map<String, WebView> officeTabs = new java.util.HashMap<>();
    // Office tablet: kept-open pages whose last load failed in the background, and when each page was last loaded.
    private final java.util.Set<WebView> officeFailed = new java.util.HashSet<>();
    private final java.util.Map<WebView, Long> officeLoadedAt = new java.util.HashMap<>();
    private TextView overlay;
    /** Office tablet only: plain black cover shown while the screen is dark; the first tap lifts it (owner 2026-12-07). */
    private View darkCover;
    private boolean swallowGesture = false;   // the tap that lit the screen: its whole gesture (down..up) is used up
    private Prefs prefs;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private volatile boolean mainFrameError = false;
    private volatile String lastUrl = "";      // read by the background heartbeat; WebView itself is main-thread only
    private boolean loading = false;
    private long hangAskedAt = 0;
    private long lastRebuild = 0;
    private PermissionRequest pendingCamRequest;
    private long lastTouchAt = SystemClock.elapsedRealtime();
    private boolean backlightLow = false;
    /** True once a touch has put the screen at the awake brightness (full on a kiosk tablet, 2026-11-26). An app start
     *  never does it: a tablet restarted at night (crash, update) stays at its dim level until a hand touches it. */
    private boolean awakeLit = false;
    /** The kiosk page blacks itself out after 5 min without a touch (2 min dim + 3 min, owner 2026-11-12). 15 s
     *  later the app turns the real backlight down too (Awake.BACKLIGHT_LOW_AFTER_MS). The next touch brings it back. */
    private static final long BACKLIGHT_LOW_AFTER_MS = Awake.BACKLIGHT_LOW_AFTER_MS;
    private int cornerTaps = 0;
    private long firstCornerTap = 0;
    private ConnectivityManager.NetworkCallback netCb;
    private AlertDialog passDialog;
    /** What the office sees on the Tablets page (read by the background heartbeat). */
    private volatile String pageVersion = "";
    private volatile String pageError = "";
    private volatile long pageErrorAt = 0;
    private boolean shooting = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = new Prefs(this);
        // Android may close the app while the camera is open: remember the gallery entry so it is cleaned up
        if (b != null && b.getString("rsr_capture_uri") != null) captureUri = Uri.parse(b.getString("rsr_capture_uri"));
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        overlay = new TextView(this);
        overlay.setTextColor(Color.WHITE);
        overlay.setTextSize(22);
        overlay.setGravity(Gravity.CENTER);
        overlay.setPadding(48, 48, 48, 48);
        overlay.setBackgroundColor(0xEE0E2A47);
        overlay.setVisibility(View.GONE);
        setContentView(root);
        buildWebView();
        root.addView(overlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        darkCover = new View(this);
        darkCover.setBackgroundColor(Color.BLACK);
        darkCover.setVisibility(View.GONE);
        root.addView(darkCover, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        Core.get(this).setHost(this);
        watchNetwork();
        ui.postDelayed(hangCheck, Config.HANG_CHECK_MS);
        ui.postDelayed(backlightCheck, 30_000);

        if (!prefs.hasPasscode()) {
            // First run: set the exit passcode and tablet name before anything else.
            startActivity(new Intent(this, SettingsActivity.class).putExtra(SettingsActivity.EXTRA_SETUP, true));
        }
        web.loadUrl(prefs.url());
    }

    private void buildWebView() {
        clearOfficeTabs();
        if (web != null) {
            root.removeView(web);
            try { web.destroy(); } catch (Exception ignored) { }
        }
        fileCb = null;   // a photo-picker answer for the old page is dropped, never delivered to a dead WebView
        web = createWebView();
        root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** Office tablet: drop the kept-open copies of the other pages (address changed, crash, hard reload). */
    private void clearOfficeTabs() {
        for (WebView w : officeTabs.values()) {
            if (w == web) continue;
            root.removeView(w);
            try { w.destroy(); } catch (Exception ignored) { }
        }
        officeTabs.clear();
        officeFailed.clear();
        officeLoadedAt.clear();
    }

    /** Office tablet: show the open copy of a page (or open it once), instead of loading it again on every tap. */
    private void switchOfficeTab(String folder, String url) {
        if (web == null || isFinishing()) return;
        String cur = Mode.officeFolder(web.getUrl());
        if (cur != null) officeTabs.put(cur, web);
        WebView next = officeTabs.get(folder);
        if (next == web) return;
        final WebView old = web;
        boolean fresh = next == null;
        if (!fresh && Mode.officeReloadOnSwitch(officeFailed.contains(next),
                officeLoadedAt.containsKey(next) ? officeLoadedAt.get(next) : 0L, SystemClock.elapsedRealtime())) {
            // it failed to load while hidden (Wi-Fi was down) or it is hours old: load it again instead of showing
            // "Webpage not available" or an old page version
            next.setTag(url);
            next.loadUrl(url);
            loading = true;
        } else if (fresh) {
            next = createWebView();
            next.setTag(url);
            root.addView(next, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            officeTabs.put(folder, next);
            next.loadUrl(url);
            loading = true;
        } else {
            loading = false;
            readPageVersion();
            // the page may refresh what it shows (lists, lock timers) when it comes back on screen
            next.evaluateJavascript("(function(){try{window.dispatchEvent(new Event('rsr-office-show'))}catch(e){}})()", null);
        }
        mainFrameError = false;
        hangAskedAt = 0;
        next.setVisibility(View.VISIBLE);
        // the hidden page keeps no keyboard open over the shown one
        try {
            old.clearFocus();
            ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                    .hideSoftInputFromWindow(old.getWindowToken(), 0);
        } catch (Exception ignored) { }
        old.setVisibility(View.GONE);
        web = next;
        lastUrl = next.getUrl() == null ? url : next.getUrl();
        overlay.setVisibility(View.GONE);
        // the old page is not one of the three kept pages (an error page, or a second copy): free it, never leak it
        if (!officeTabs.containsValue(old)) {
            officeFailed.remove(old);
            officeLoadedAt.remove(old);
            root.removeView(old);
            try { old.destroy(); } catch (Exception ignored) { }
        }
    }

    @SuppressWarnings("SetJavaScriptEnabled")
    private WebView createWebView() {
        final WebView w = new WebView(this);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // localStorage: offline punches, PIN memory, device id
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);   // camera preview + beeps start without a tap
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setAllowFileAccess(false);
        // Roll-call phone: photos picked from the gallery come as content:// addresses; tablets never read any.
        s.setAllowContentAccess(prefs.phone());
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setUserAgentString(s.getUserAgentString() + " RSRKiosk/" + Updater.currentVersion(this));
        w.setOverScrollMode(View.OVER_SCROLL_NEVER);
        // No copy/paste pop-up on long-press. The page still gets the touches (its 2 s title long-press works).
        w.setOnLongClickListener(v -> true);
        w.setLongClickable(false);
        w.setHapticFeedbackEnabled(false);

        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (!allowed(r.getUrl())) return true;   // block every site that is not RSR's
                // Roll-call phone: only Job Monitoring pages; another RSR page sends it back to its own page.
                if (r.isForMainFrame() && Mode.phoneBlocks(prefs.url(), r.getUrl().toString())) {
                    // Already on a Job Monitoring page: just stay (no reload, no lost input, no loop).
                    if (Mode.isPhoneUrl(v.getUrl())) return true;
                    final String home = prefs.url();
                    v.post(() -> { if (web == v) v.loadUrl(home); });
                    return true;
                }
                // Office (coordinator) tablet: only the coordinator page, tool issuance and material issuance; any other
                // RSR page (the admin menu behind a Home button, payroll, the kiosk) brings it back to its own page.
                // Office tablet: Coordinator / Tools / Materials stay open; a tap between them only switches (fast).
                final String sw = r.isForMainFrame() ? Mode.officeSwitch(prefs.url(), v.getUrl(), r.getUrl().toString()) : null;
                if (sw != null) {
                    final String to = r.getUrl().toString();
                    v.post(() -> { if (web == v) switchOfficeTab(sw, to); });
                    return true;
                }
                if (r.isForMainFrame() && Mode.officeBlocks(prefs.url(), r.getUrl().toString())) {
                    // Already on one of its three pages: just stay (no reload, a half-filled form is kept, no loop).
                    if (!Mode.officeBlocks(prefs.url(), v.getUrl())) return true;
                    final String home = prefs.url();
                    v.post(() -> { if (web == v) v.loadUrl(home); });
                    return true;
                }
                return false;
            }

            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap f) {
                officeFailed.remove(v);
                // a page already dropped (destroyed) is never put back in the list (review 2026-12-18)
                if (v == web || officeTabs.containsValue(v)) officeLoadedAt.put(v, SystemClock.elapsedRealtime());
                if (v != web) return;   // office tablet: a page kept open in the background
                mainFrameError = false;
                loading = true;
                hangAskedAt = 0;
                // (2026-11-12) a reload no longer lifts the backlight: the page reloads by itself after every deploy
                // (plus hang and crash reloads), and each one lit an idle tablet for up to 30 s ("the kiosk keeps on
                // waking", owner). Only a touch or the office's Screen on / Screenshot lift it; onPageFinished puts a
                // page that reloaded under the low backlight straight back to black.
                // A navigation drops a pending hang check; never blame the new page for it.
                if (url != null) lastUrl = url;
                // Office tablet, second check: a page that got past the rule above (a redirect, a script) is sent back
                // to the saved page. The saved page is always allowed, so this cannot loop. Other devices: never true.
                if (url != null && url.startsWith("http") && Mode.officeBlocks(prefs.url(), url)) {
                    final String home = prefs.url();
                    v.post(() -> { if (web == v) v.loadUrl(home); });
                }
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                if (v != web) return;   // office tablet: a page kept open in the background
                loading = false;
                hangAskedAt = 0;
                if (url != null) lastUrl = url;
                if (!mainFrameError) {
                    overlay.setVisibility(View.GONE);
                    readPageDeviceId();
                    readPageVersion();
                    // Low backlight = the tablet was idle and dark: a reloaded page starts awake (clock + keypad) and
                    // would glow faintly for 5 min and take the first tap on the keypad. Put it back to its own black
                    // screen, never while a worker is mid-punch. Guarded so an older page is not an error.
                    if (backlightLow) v.evaluateJavascript("(function(){try{if(typeof screenBlack!=='undefined'&&!screenBlack"
                            + "&&typeof goBlack==='function'&&!(typeof curEmp!=='undefined'&&curEmp)"
                            + "&&!(typeof pin!=='undefined'&&pin)&&!document.querySelector('.modal-bg.show'))goBlack();}catch(e){}})()", null);
                }
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (!r.isForMainFrame()) return;
                if (v != web) {   // office tablet: a hidden page failed to load; it loads again when shown
                    if (officeTabs.containsValue(v)) officeFailed.add(v);
                    return;
                }
                // Office tablet (owner 2026-12-18): Tools / Materials could not load. Go back to the Coordinator page
                // (it opens offline) instead of a cover that hides the bottom bar. This page loads again when tapped.
                final String failedUrl = r.getUrl().toString();
                if (Mode.officeErrorGoesHome(prefs.url(), failedUrl)) {
                    final String home = prefs.url();
                    final String what = "tools".equals(Mode.officeFolder(failedUrl)) ? "Tools" : "Materials";
                    final String desc = String.valueOf(e.getDescription());
                    v.post(() -> {
                        if (web != v || isFinishing()) return;
                        switchOfficeTab("coordinator", home);
                        if (web == v) {   // could not switch (review 2026-12-18): the old retry cover, never a dead page
                            mainFrameError = true;
                            loading = false;
                            showOverlay("Walay internet / dili ma-abli ang kiosk.\nMosulay pag-usab...\n\n(" + desc + ")");
                            ui.removeCallbacks(retry);
                            ui.postDelayed(retry, Config.RETRY_MS);
                            return;
                        }
                        // drop the failed copy for good: the next tap opens that page fresh (never the error page)
                        if (officeTabs.values().remove(v)) {
                            officeFailed.remove(v); officeLoadedAt.remove(v);
                            root.removeView(v);
                            try { v.destroy(); } catch (Exception ignored) { }
                        }
                        android.widget.Toast.makeText(KioskActivity.this,
                                "Walay internet: dili ma-abli ang " + what + ".\nMobalik sa Coordinator.",
                                android.widget.Toast.LENGTH_LONG).show();
                    });
                    return;
                }
                mainFrameError = true;
                loading = false;
                showOverlay("Walay internet / dili ma-abli ang kiosk.\nMosulay pag-usab...\n\n(" + e.getDescription() + ")");
                ui.removeCallbacks(retry);
                ui.postDelayed(retry, Config.RETRY_MS);
            }

            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
                // The page engine crashed: rebuild the WebView instead of letting Android kill the app.
                Log.w(TAG, "renderer gone, crash=" + d.didCrash());
                if (v != web) {   // an old WebView we already replaced, or an office page kept open in the background
                    officeTabs.values().remove(v);
                    officeFailed.remove(v); officeLoadedAt.remove(v);
                    root.removeView(v);
                    try { v.destroy(); } catch (Exception ignored) { }
                    return true;
                }
                officeTabs.values().remove(v);
                    officeFailed.remove(v); officeLoadedAt.remove(v);
                // Take the dead WebView out right away so nothing touches it again.
                root.removeView(v);
                try { v.destroy(); } catch (Exception ignored) { }
                web = null;
                fileCb = null;   // the picker's answer would go to the dead page
                Core.get(KioskActivity.this).reportEvent("page crashed, rebuilt");
                // At most one rebuild every 10 s, so repeated out-of-memory kills cannot loop fast.
                long wait = Math.max(0, 10_000 - (SystemClock.elapsedRealtime() - lastRebuild));
                ui.postDelayed(() -> {
                    if (web != null || isFinishing()) return;
                    lastRebuild = SystemClock.elapsedRealtime();
                    buildWebView();
                    root.bringChildToFront(overlay);
                    web.loadUrl(prefs.url());
                }, wait);
                return true;
            }
        });

        // Roll-call phone only (owner 2026-11-14, job photos): page buttons open the phone's Camera / Gallery.
        w.addJavascriptInterface(new PhoneBridge(), "RSRPhone");

        w.setWebChromeClient(new WebChromeClient() {
            /** Roll-call phone: <input type=file accept=image/*> opens the photo picker (photos from the gallery).
             *  Tablets: never (no file picking on a kiosk). */
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (!prefs.phone() || !imagesOnly(p)) return false;
                if (fileCb != null) fileCb.onReceiveValue(null);
                dropPendingCapture();
                fileCb = cb;
                // "Take photo" (input capture=...): the camera opens and the photo is saved to the gallery AND sent back
                if (p.isCaptureEnabled() && startCapture()) return true;
                try {
                    startActivityForResult(MediaApps.picker(p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE), REQ_PICK);
                    return true;
                } catch (Exception e) {
                    Log.w(TAG, "picker", e);
                    fileCb = null;
                    return false;
                }
            }

            /** The page's errors only (uncaught errors, failed loads, console.error): the latest one is
             *  sent with the heartbeat so the office sees "what went wrong, when" without visiting the yard. */
            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage m) {
                if (m != null && m.messageLevel() == android.webkit.ConsoleMessage.MessageLevel.ERROR) {
                    String msg = String.valueOf(m.message());
                    // offline load failures (net::ERR_...) are normal on yard Wi-Fi and would hide real errors
                    if (msg.contains("net::ERR_")) return false;
                    String src = m.sourceId() == null ? "" : m.sourceId().replaceAll("[?#].*$", "").replaceAll("^.*/", "");
                    pageError = redact(msg) + (src.isEmpty() ? "" : " (" + src + ":" + m.lineNumber() + ")");
                    pageErrorAt = System.currentTimeMillis();
                }
                return false;
            }

            @Override
            public void onPermissionRequest(PermissionRequest req) {
                // Camera (and mic) only, and only for RSR's own page.
                if (!allowed(req.getOrigin())) { req.deny(); return; }
                // Without full lock the CAMERA permission is not pre-granted: ask Android first.
                if (checkSelfPermission(android.Manifest.permission.CAMERA) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    pendingCamRequest = req;
                    requestPermissions(new String[]{android.Manifest.permission.CAMERA, android.Manifest.permission.RECORD_AUDIO}, 41);
                    return;
                }
                grantMedia(req);
            }
        });

        return w;
    }

    private static final int REQ_PICK = 42;
    private static final int REQ_CAPTURE = 43;
    private ValueCallback<Uri[]> fileCb;
    private Uri captureUri;

    /** New gallery entry DCIM/RSR/RSR_<date>_<time>.jpg, then the camera fills it. False = cannot (picker instead). */
    private boolean startCapture() {
        if (Build.VERSION.SDK_INT < 29) return false;
        Uri u = null;
        try {
            java.util.Calendar k = java.util.Calendar.getInstance();
            android.content.ContentValues cv = new android.content.ContentValues();
            cv.put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, Mode.captureName(k.get(java.util.Calendar.YEAR),
                    k.get(java.util.Calendar.MONTH) + 1, k.get(java.util.Calendar.DAY_OF_MONTH), k.get(java.util.Calendar.HOUR_OF_DAY),
                    k.get(java.util.Calendar.MINUTE), k.get(java.util.Calendar.SECOND)));
            cv.put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
            cv.put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, Mode.CAPTURE_FOLDER);
            u = getContentResolver().insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
            if (u == null) return false;
            Intent i = MediaApps.capture(this, u);
            if (i == null) { getContentResolver().delete(u, null, null); return false; }
            captureUri = u;
            startActivityForResult(i, REQ_CAPTURE);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "capture", e);
            if (u != null) try { getContentResolver().delete(u, null, null); } catch (Exception ignored) { }
            captureUri = null;
            return false;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (captureUri != null) out.putString("rsr_capture_uri", captureUri.toString());
    }

    /** A Take photo still waiting (e.g. the app came back on top of the camera): drop its empty gallery entry. */
    private void dropPendingCapture() {
        Uri u = captureUri; captureUri = null;
        if (u != null && !hasPhoto(u)) try { getContentResolver().delete(u, null, null); } catch (Exception ignored) { }
    }

    /** True if the camera really wrote a photo into u (some cameras answer OK with nothing saved). */
    private boolean hasPhoto(Uri u) {
        try (java.io.InputStream in = getContentResolver().openInputStream(u)) {
            return in != null && in.read() >= 0;
        } catch (Exception e) { return false; }
    }

    private static boolean imagesOnly(WebChromeClient.FileChooserParams p) {
        String[] t = p == null ? null : p.getAcceptTypes();
        if (t == null || t.length == 0) return false;
        for (String s : t) if (s == null || !s.trim().toLowerCase(java.util.Locale.ROOT).startsWith("image/")) return false;
        return true;
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == REQ_CAPTURE) {
            ValueCallback<Uri[]> cb = fileCb; Uri u = captureUri;
            fileCb = null; captureUri = null;
            boolean ok = u != null && result == RESULT_OK && hasPhoto(u);
            if (!ok && u != null) try { getContentResolver().delete(u, null, null); } catch (Exception ignored) { }   // no empty gallery entry
            if (cb != null) cb.onReceiveValue(ok ? new Uri[]{u} : null);
            return;
        }
        if (code != REQ_PICK) return;
        ValueCallback<Uri[]> cb = fileCb;
        fileCb = null;
        if (cb == null) return;
        java.util.ArrayList<Uri> out = new java.util.ArrayList<>();
        if (result == RESULT_OK && data != null) {
            android.content.ClipData clip = data.getClipData();
            if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) { Uri u = clip.getItemAt(i).getUri(); if (u != null) out.add(u); }
            else if (data.getData() != null) out.add(data.getData());
        }
        cb.onReceiveValue(out.isEmpty() ? null : out.toArray(new Uri[0]));
    }

    /** window.RSRPhone on the page. Does nothing on a kiosk tablet. */
    private final class PhoneBridge {
        @android.webkit.JavascriptInterface public boolean ready() { return prefs.phone(); }
        @android.webkit.JavascriptInterface public void openCamera() { runOnUiThread(() -> openMedia(MediaApps.camera())); }
    }

    private void openMedia(Intent i) {
        // phone only, and only while an RSR Job Monitoring page is showing (not from some other frame)
        if (!prefs.phone() || web == null || !Mode.isPhoneUrl(web.getUrl())) return;
        try { startActivity(i); } catch (Exception e) { Log.w(TAG, "media", e); }
    }

    /** Camera (and mic) only. */
    private static void grantMedia(PermissionRequest req) {
        java.util.ArrayList<String> ok = new java.util.ArrayList<>();
        for (String r : req.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r) || PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) ok.add(r);
        }
        if (ok.isEmpty()) req.deny(); else req.grant(ok.toArray(new String[0]));
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        PermissionRequest req = pendingCamRequest;
        pendingCamRequest = null;
        if (code != 41 || req == null) return;
        boolean cam = checkSelfPermission(android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED;
        if (cam) grantMedia(req); else req.deny();
    }

    private static boolean allowed(Uri u) {
        if (u == null || !"https".equals(u.getScheme())) return false;
        String h = u.getHost();
        for (String a : Config.ALLOWED_HOSTS) if (a.equalsIgnoreCase(h)) return true;
        return false;
    }

    private final Runnable retry = () -> {
        if (mainFrameError && web != null) web.loadUrl(web.getTag() instanceof String ? (String) web.getTag() : prefs.url());
    };

    /** Every minute ask the page for "1". No answer in 30 s = frozen page → reload. */
    private final Runnable hangCheck = new Runnable() {
        @Override
        public void run() {
            if (web != null && !mainFrameError && !loading) {
                if (hangAskedAt > 0 && SystemClock.elapsedRealtime() - hangAskedAt > Config.HANG_TIMEOUT_MS) {
                    Log.w(TAG, "page not answering, reloading");
                    Core.get(KioskActivity.this).reportEvent("page froze, reloaded");
                    hangAskedAt = 0;
                    if (Mode.isOfficeUrl(prefs.url())) {
                        // office tablet: one frozen page can freeze the shared page engine; start all three over
                        buildWebView();
                        web.loadUrl(prefs.url());
                    } else {
                        web.reload();
                    }
                } else if (hangAskedAt == 0) {
                    hangAskedAt = SystemClock.elapsedRealtime();
                    web.evaluateJavascript("1", v -> hangAskedAt = 0);
                }
            }
            ui.postDelayed(this, Config.HANG_TIMEOUT_MS);
        }
    };

    private final Runnable backlightCheck = new Runnable() {
        @Override
        public void run() {
            if (!backlightLow && Mode.dimsWhenIdle(prefs.office()) && SystemClock.elapsedRealtime() - lastTouchAt > Mode.idleDarkMs(prefs.office(), BACKLIGHT_LOW_AFTER_MS)) setBacklightLow(true);
            ui.postDelayed(this, 30_000);
        }
    };

    private void setBacklightLow(boolean low) {
        backlightLow = low;
        awakeLit = !low;
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        lp.screenBrightness = low ? 0.01f : Awake.awakeBrightness(prefs.phone());   // awake: full on a kiosk tablet (2026-11-26)
        getWindow().setAttributes(lp);
        // Office tablet: the page has no black screen of its own, so the app covers it (only while dark).
        if (darkCover != null) {
            boolean show = low && prefs.office();
            darkCover.setVisibility(show ? View.VISIBLE : View.GONE);
            if (show) {
                darkCover.bringToFront();
                // the keyboard is a window ABOVE the cover: close it, so no tap types into a hidden field
                try {
                    android.view.inputmethod.InputMethodManager imm = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                    if (imm != null) imm.hideSoftInputFromWindow(root.getWindowToken(), 0);
                } catch (Exception ignored) { }
                if (web != null) web.clearFocus();
            }
        }
    }

    /** The page's version stamp (build-14). Reads whichever the open page uses:
     *   - kiosk/index.html: the #version-stamp element (e.g. v2026-10-16d),
     *   - roll-call.html / borrow.html: the "... &middot; vYYYY-MM-DD" text in the .sub header,
     *   - monitoring/index.html (Job Monitoring menu): the "<!-- build vYYYY-MM-DD -->" comment.
     *  The Tablets page shows it as "Roll-call page version" on a phone card. */
    private void readPageVersion() {
        if (web == null) return;
        web.evaluateJavascript(
            "(function(){try{var re=/v\\d{4}-\\d{2}-\\d{2}[a-z]?/;"
          + "var e=document.getElementById('version-stamp');if(e){var m=re.exec(e.textContent);if(m)return m[0];}"
          + "var s=document.querySelectorAll('.sub');for(var i=0;i<s.length;i++){var m2=re.exec(s[i].textContent);if(m2)return m2[0];}"
          + "var w=document.createTreeWalker(document,NodeFilter.SHOW_COMMENT,null,false),c;"
          + "while((c=w.nextNode())){var m3=/build\\s+(v\\d{4}-\\d{2}-\\d{2}[a-z]?)/.exec(c.nodeValue);if(m3)return m3[1];}"
          + "return ''}catch(x){return ''}})()", v -> {
            if (v == null) return;
            String s = v.replace("\"", "").trim();
            if (s.matches("v[0-9]{4}-[0-9]{2}-[0-9]{2}[a-z]?")) pageVersion = s;
        });
    }

    /** Never send secrets to the office page: Telegram bot tokens, Supabase keys (JWT), URL query strings. */
    static String redact(String s) {
        return s.replaceAll("bot[0-9]+:[A-Za-z0-9_-]+", "bot***")
                .replaceAll("eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+", "***")
                .replaceAll("(https?://[^\\s?#]+)\\?[^\\s]*", "$1?***");
    }

    @Override public String pageVersion() { return pageVersion; }
    @Override public String pageError() { return pageError; }
    @Override public long pageErrorAt() { return pageErrorAt; }

    // ---- screenshot for the office (Tablets page) --------------------------------------------
    // The camera picture is hidden while capturing (no worker faces on the server) and always put back.
    // Everything that can show a face, a worker's name or a punch result: the camera, the after-punch photo
    // card (#photo-overlay, 3 s), the punch message (#punch-msg) and any photo image. Hidden, then put back.
    private static final String SHOT_HIDE_SEL = "video,canvas,#photo-overlay,#punch-msg,img[src^=\\\"data:\\\"],img[src^=\\\"blob:\\\"]";
    private static final String HIDE_VIDEO = "(function(){try{document.querySelectorAll('" + SHOT_HIDE_SEL + "').forEach(function(v){"
            + "v.dataset.rsrVis=v.style.visibility||'';v.style.visibility='hidden';});}catch(e){}})()";
    private static final String SHOW_VIDEO = "(function(){try{document.querySelectorAll('[data-rsr-vis]').forEach(function(v){"
            + "v.style.visibility=v.dataset.rsrVis;delete v.dataset.rsrVis;});}catch(e){}})()";
    /** Answer of takeScreenshot when a worker started using the kiosk during the capture. */
    static final String SHOT_BUSY = "busy";

    /** Main thread. Captures what the kiosk screen shows; answers a base64 JPEG, or null on failure. */
    @Override
    public void takeScreenshot(java.util.function.Consumer<String> done) {
        if (web == null || shooting) { done.accept(null); return; }
        shooting = true;
        final long touchAtStart = lastTouchAt;
        if (backlightLow) setBacklightLow(false);
        // Lift the page's black idle cover (or its dim layer) first, so the version and any error banner are
        // on the picture. Same as a tap on an idle page; it dims itself again on its own timer.
        web.evaluateJavascript("(function(){try{if(typeof screenBlack!=='undefined'&&screenBlack){if(typeof wakeScreen==='function')wakeScreen();}"
                + "else if(typeof resetDimTimer==='function')resetDimTimer();}catch(e){}})()", null);
        web.evaluateJavascript(HIDE_VIDEO, null);
        ui.postDelayed(() -> {   // let the page draw without the hidden parts
          if (web == null) { finishShot(null, done); return; }
          // Checked again right before the capture: a worker who tapped meanwhile, or is entering a PIN,
          // cancels it (same check as pageBusy).
          web.evaluateJavascript("(function(){try{if(typeof curEmp!=='undefined'&&curEmp)return true;"
                + "if(typeof pin!=='undefined'&&pin)return true;"
                + "if(document.querySelector('.modal-bg.show'))return true;}catch(e){}return false;})()", busyNow -> {
            if ("true".equals(busyNow) || lastTouchAt != touchAtStart) { finishShot(SHOT_BUSY, done); return; }
            try {
                View d = getWindow().getDecorView();
                int w = d.getWidth(), h = d.getHeight();
                if (w <= 0 || h <= 0) { finishShot(null, done); return; }
                final android.graphics.Bitmap bmp = android.graphics.Bitmap.createBitmap(w, h, android.graphics.Bitmap.Config.ARGB_8888);
                android.view.PixelCopy.request(getWindow(), bmp, result -> {
                    String b64 = null;
                    if (result == android.view.PixelCopy.SUCCESS) b64 = toJpeg(bmp);
                    bmp.recycle();
                    finishShot(b64, done);
                }, ui);
            } catch (Throwable t) {
                Log.w(TAG, "screenshot", t);
                finishShot(null, done);
            }
          });
        }, 800);
    }

    private void finishShot(String b64, java.util.function.Consumer<String> done) {
        shooting = false;
        if (web != null) web.evaluateJavascript(SHOW_VIDEO, null);   // camera back, success or failure
        done.accept(b64);
    }

    /** At most 900 px wide, JPEG quality 60: about 50-120 KB, enough to read the screen. */
    private static String toJpeg(android.graphics.Bitmap src) {
        try {
            android.graphics.Bitmap b = src;
            if (src.getWidth() > 900) {
                b = android.graphics.Bitmap.createScaledBitmap(src, 900, Math.max(1, Math.round(src.getHeight() * 900f / src.getWidth())), true);
            }
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            b.compress(android.graphics.Bitmap.CompressFormat.JPEG, 60, out);
            if (b != src) b.recycle();
            return android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP);
        } catch (Throwable t) {
            return null;
        }
    }

    private void readPageDeviceId() {
        web.evaluateJavascript("(function(){try{return localStorage.getItem('rsr_device_id')||''}catch(e){return ''}})()", v -> {
            if (v == null) return;
            String id = v.replace("\"", "").trim();
            if (!id.isEmpty() && !"null".equals(id) && !id.equals(prefs.pageDeviceId())) {
                prefs.setPageDeviceId(id);
                Core.get(this).beatSoon();
            }
        });
    }

    private void watchNetwork() {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return;
        netCb = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) {
                // Internet is back: only reload if the page had failed. A working (offline) page is never interrupted.
                ui.postDelayed(() -> { if (mainFrameError) retry.run(); }, 3000);
            }
        };
        try { cm.registerDefaultNetworkCallback(netCb); } catch (Exception e) { Log.w(TAG, "netcb", e); }
    }

    private void showOverlay(String text) {
        overlay.setText(text);
        overlay.setVisibility(View.VISIBLE);
        root.bringChildToFront(overlay);
    }

    // ---- lock + full screen ------------------------------------------------------------------

    @Override
    protected void onResume() {
        super.onResume();
        Core core = Core.get(this);
        core.setHost(this);
        KeepAlive.start(this);   // in front = always allowed; restarts it if Android ever stopped it
        // Office tablet back from Settings / a picker: touches there did not reach the idle timer, so start it again
        // and never come back to a black screen (kiosk tablets: unchanged).
        if (prefs.office()) {
            lastTouchAt = SystemClock.elapsedRealtime();
            swallowGesture = false;
            if (backlightLow) setBacklightLow(false);
        }
        // Tablet: the app decides when the screen goes off (Core.checkScheduleTransition).
        // Roll-call phone: carried on battery, so Android's own 1-min timeout turns the screen off (Mode).
        boolean phone = prefs.phone();
        applyScreenFlag(!phone);
        if (phone) Policy.applyPhoneScreenTimeout(this);
        hideBars();
        if (!prefs.inMaintenance()) startLock();
        if (web != null) {
            web.onResume();
            if (!prefs.sleeping()) web.resumeTimers();   // holiday sleep ended (or never was): page timers run
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Keep the page running (heartbeat, sync queue) even if something covers it briefly.
    }

    private void startLock() {
        try {
            ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null && am.getLockTaskModeState() == ActivityManager.LOCK_TASK_MODE_NONE) {
                Policy.applyKioskPolicies(this);
                startLockTask();   // device owner: full lock. Otherwise Android's screen pinning.
            }
        } catch (Exception e) {
            Log.w(TAG, "lock", e);
        }
    }

    void stopLock() {
        try { stopLockTask(); } catch (Exception e) { Log.w(TAG, "unlock", e); }
    }

    @SuppressWarnings("deprecation")
    private void hideBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideBars();
    }

    @Override
    public void onBackPressed() {
        // Back does nothing in the kiosk.
    }

    /**
     * Owner 2026-11-16: workers could change the volume with the side buttons (and could turn the ringtone back up
     * after it was set to 0 for the call wake). On the kiosk screen the volume buttons now do nothing. In settings
     * (maintenance, passcode) they work as usual, so the owner can still set volumes there.
     */
    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        int k = e.getKeyCode();
        if (k == KeyEvent.KEYCODE_VOLUME_UP || k == KeyEvent.KEYCODE_VOLUME_DOWN || k == KeyEvent.KEYCODE_VOLUME_MUTE) {
            return true;   // swallowed: no volume change, no volume panel
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK) return true;
        return super.onKeyDown(code, e);
    }

    // ---- hidden settings: tap the TOP-RIGHT corner 5 times within 3 seconds ------------------

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        Core.get(this).handTouched();   // a real hand: also wakes a holiday-sleeping kiosk
        lastTouchAt = SystemClock.elapsedRealtime();
        int act = ev.getActionMasked();
        // Office tablet, dark: this tap only lights the screen; the page never sees it (no button pressed by accident).
        // Decided afresh on every DOWN, so a lost UP can never leave a later tap swallowed (review 2026-12-07).
        if (act == MotionEvent.ACTION_DOWN) swallowGesture = Mode.wakeTapSwallowed(prefs.office() || Mode.isWarehouseUrl(prefs.url()), backlightLow);   // warehouse too (2026-12-10: no black cover any more)
        if (backlightLow || !awakeLit) setBacklightLow(false);   // a hand: full brightness (night punch photos)
        if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) {
            float zone = 90 * getResources().getDisplayMetrics().density;
            if (ev.getX() > root.getWidth() - zone && ev.getY() < zone) {
                long now = SystemClock.elapsedRealtime();
                if (now - firstCornerTap > 3000) { firstCornerTap = now; cornerTaps = 0; }
                if (++cornerTaps >= 5) { cornerTaps = 0; askPasscode(); }
            } else {
                cornerTaps = 0;
            }
        }
        if (swallowGesture) {   // still counted for the 5 corner taps above
            if (act == MotionEvent.ACTION_UP || act == MotionEvent.ACTION_CANCEL) swallowGesture = false;
            return true;
        }
        return super.dispatchTouchEvent(ev);   // the page still receives the tap
    }

    private void askPasscode() {
        if (passDialog != null && passDialog.isShowing()) return;
        if (prefs.passcodeLocked()) {
            showTimed(new AlertDialog.Builder(this).setMessage("Too many wrong tries. Wait 5 minutes.").setPositiveButton("OK", null).create());
            return;
        }
        PassBox box = new PassBox(this, "Passcode");
        int pad = Math.round(20 * getResources().getDisplayMetrics().density);
        box.view.setPadding(pad, pad / 2, pad, 0);
        passDialog = new AlertDialog.Builder(this)
                .setTitle("RSR Kiosk settings")
                .setView(box.view)
                .setPositiveButton("Open", (d, w) -> {
                    if (box.text().isEmpty()) {
                        askPasscode();   // Open on an empty box: not a wrong try, just ask again
                    } else if (prefs.checkPasscode(box.text())) {
                        prefs.passcodeOk();
                        startActivity(new Intent(this, SettingsActivity.class));
                    } else {
                        wrongPasscode(prefs.passcodeWrong());
                    }
                })
                .setNegativeButton("Cancel", null)
                .create();
        passDialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE);
        showTimed(passDialog);
    }

    /** Wrong passcode: say so, with the tries left; "Try again" opens the passcode box again. */
    private void wrongPasscode(int triesLeft) {
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("Wrong passcode")
                .setMessage(PasscodeText.wrong(triesLeft));
        if (PasscodeText.canRetry(triesLeft)) {
            b.setPositiveButton("Try again", (d, w) -> askPasscode()).setNegativeButton("Cancel", null);
        } else {
            b.setPositiveButton("OK", null);
        }
        showTimed(b.create());
    }

    /** Settings pop-ups close by themselves after 30 s so they are never left on screen for workers. */
    private void showTimed(AlertDialog d) {
        d.show();
        ui.postDelayed(() -> { try { if (d.isShowing()) d.dismiss(); } catch (Exception ignored) { } }, 30_000);
    }

    // ---- Core.Host ----------------------------------------------------------------------------

    @Override
    public void reloadPage(boolean hard) {
        if (web == null) return;
        String url = prefs.url();
        if (hard && url.contains("/kiosk/")) {
            // The kiosk's own reset page: clears the old cached app (refuses when offline). Punches are never touched.
            web.loadUrl(Uri.parse(url).buildUpon().path(Uri.parse(url).getPath().replaceAll("[^/]*$", "") + "reset.html").clearQuery().build().toString());
        } else if (hard) {
            clearOfficeTabs();
            web.setTag(null);
            web.clearCache(true);
            web.loadUrl(url);
        } else {
            web.reload();
        }
    }

    @Override
    public void openSettingsFromRemote() {
        if (prefs.consumeRemoteUnlock()) {
            prefs.grantRemoteUnlock();   // SettingsActivity consumes it
            startActivity(new Intent(this, SettingsActivity.class).putExtra(SettingsActivity.EXTRA_REMOTE, true));
        }
    }

    @Override
    public void applyScreenFlag(boolean keepOn) {
        if (keepOn) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    @Override
    public String pageUrl() {
        return lastUrl;   // safe from the background thread
    }

    @Override
    public void pageBusy(java.util.function.Consumer<Boolean> answer) {
        if (web == null || mainFrameError) { answer.accept(false); return; }
        // Same check the kiosk page itself uses before applying its own updates (kiosk/index.html):
        // an employee selected, or any dialog open = a worker is mid-punch.
        web.evaluateJavascript("(function(){try{if(typeof curEmp!=='undefined'&&curEmp)return true;"
                + "if(typeof pin!=='undefined'&&pin)return true;"
                + "if(document.querySelector('.modal-bg.show'))return true;"
                + "if(typeof rsrBusy==='function'&&rsrBusy())return true;}catch(e){}return false;})()",   // warehouse page (2026-12-09)
                v -> answer.accept("true".equals(v)));
    }

    @Override
    public void wakeAndBrighten() {
        lastTouchAt = SystemClock.elapsedRealtime();   // the dark timer (5 min kiosk, 2 min office) starts again, like a touch
        Core.get(this).touched();   // and the night / evening idle screen-off counts from now, not from the last real touch
        if (backlightLow || !awakeLit) setBacklightLow(false);   // full brightness also after a restart (review 2026-12-10)
        if (web == null || mainFrameError) return;
        // kiosk/index.html's own black screen, lifted ONLY when it is black (nobody can be mid-punch behind it).
        // An awake page just restarts its dim timer: its wakeScreen() re-checks the camera, which must never
        // run under a worker taking a punch photo. Guarded so an older page is not an error.
        web.evaluateJavascript("(function(){try{if(typeof screenBlack!=='undefined'&&screenBlack){"
                + "if(typeof wakeScreen==='function')wakeScreen();}"
                + "else if(typeof resetDimTimer==='function')resetDimTimer();}catch(e){}})()", null);
        // warehouse/index.html (owner 2026-12-09): its black screen listens for this; other pages ignore it
        web.evaluateJavascript("(function(){try{window.dispatchEvent(new Event('rsr-wake'))}catch(e){}})()", null);
    }

    static final String EXTRA_WAKE = "wake";

    /** Build-6 second wake path: the kiosk window itself asks Android to turn the screen on (works where a
     *  wake lock alone is ignored). Keyguard is off by policy; asked to dismiss anyway (harmless). */
    /** Holiday sleep (owner 2026-11-19): stop the page's timers (sync, clock, its heartbeat) so the CPU can rest for
     *  days; run them again on wake. Punches waiting on the tablet stay saved and sync after the wake. */
    @Override
    public void setPaused(boolean paused) {
        try {
            if (web == null) return;
            if (paused) { web.onPause(); web.pauseTimers(); }
            else { web.resumeTimers(); web.onResume(); nudgePage(); }
        } catch (Exception e) {
            Log.w(TAG, "pause page", e);
        }
    }

    @Override
    public void turnScreenOnNow() {
        if (Build.VERSION.SDK_INT < 27) return;   // Android 8.0: only the wake lock path
        try {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
            android.app.KeyguardManager km = (android.app.KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isKeyguardLocked()) km.requestDismissKeyguard(this, null);
        } catch (Throwable e) {
            Log.w("RSRKiosk", "turn screen on", e);
        }
    }

    /** Build-6 office "Retry stuck punches" (kiosk/index.html v2026-11-12b+): punches the page marked REJECTED
     *  ("stuck") are given a fresh try, exactly like the page's own Retry button, then both queues are pushed.
     *  A stuck day the tablet no longer has a record for is left alone (that one needs a check in Payroll).
     *  Answers e.g. "done: 2 stuck punches retried, 5 waiting pushed". */
    @Override
    public void retryPunches(java.util.function.Consumer<String> done) {
        if (web == null || mainFrameError) { done.accept("failed: kiosk page not loaded"); return; }
        web.evaluateJavascript("(function(){try{"
                + "if(typeof syncPending==='undefined')return 'failed: not the kiosk page';"
                + "var n=0,w=0,left=0;for(var k in syncPending){var m=syncPending[k];if(!m)continue;"
                + "if(m.dead){if(typeof records!=='undefined'&&records[k]){m.dead=false;m.attempts=0;n++;}else{left++;}}else{w++;}}"
                + "if(n&&typeof savePending==='function')savePending();"
                + "if(typeof updateSyncBadge==='function')updateSyncBadge();"
                + "var off=(typeof offqCount==='function')?offqCount():0;"
                + "if(typeof syncFlush==='function')syncFlush();"
                + "if(typeof flushOfflinePunches==='function')flushOfflinePunches();"
                + "setTimeout(function(){try{if(typeof sendHeartbeat==='function')sendHeartbeat();}catch(e){}},20000);"
                + "return 'done: '+n+' stuck retried, '+(w+off)+' waiting pushed'+(left?', '+left+' need a check in Payroll':'');"
                + "}catch(e){return 'failed: '+(e&&e.message?String(e.message).slice(0,80):'error');}})()",
                v -> done.accept(v == null ? null : v.replace("\"", "").trim()));
    }

    @Override
    public void nudgePage() {
        if (web == null || mainFrameError) return;
        // Functions of the RSR kiosk page (kiosk/index.html). Each is guarded inside the page
        // (already syncing / offline = it returns), and missing ones are skipped.
        web.evaluateJavascript("(function(){try{if(typeof syncFlush==='function')syncFlush();}catch(e){}"
                + "try{if(typeof flushOfflinePunches==='function')flushOfflinePunches();}catch(e){}"
                + "setTimeout(function(){try{if(typeof sendHeartbeat==='function')sendHeartbeat();}catch(e){}},15000);"
                // warehouse page (2026-12-10): send its waiting saves now (it listens for 'online')
                + "try{if(typeof rsrBusy==='function')window.dispatchEvent(new Event('online'));}catch(e){}"
                + "return 1;})()", null);
    }

    @Override
    public boolean pageOk() {
        return !mainFrameError;
    }

    /** Settings asks for a fresh page after the address changed. */
    void loadConfiguredUrl() {
        // address changed in Settings (tablet <-> roll-call phone): refresh the lock list and the phone-only setting
        if (!prefs.inMaintenance()) Policy.applyKioskPolicies(this);
        if (web != null) {
            clearOfficeTabs();
            web.setTag(null);
            web.getSettings().setAllowContentAccess(prefs.phone());
            web.loadUrl(prefs.url());
        }
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        if (i != null && i.getBooleanExtra("reload_url", false)) loadConfiguredUrl();
        if (i != null && i.getBooleanExtra(EXTRA_WAKE, false)) turnScreenOnNow();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacksAndMessages(null);
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && netCb != null) cm.unregisterNetworkCallback(netCb);
        } catch (Exception ignored) { }
        for (WebView w : officeTabs.values()) if (w != web) try { w.destroy(); } catch (Exception ignored) { }
        officeTabs.clear();
        officeFailed.clear();
        officeLoadedAt.clear();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
