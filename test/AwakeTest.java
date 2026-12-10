package ph.rsr.kiosk;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Plain-Java test (no Android needed). Run from the repo root:
 *   javac -d .scratch/t app/src/main/java/ph/rsr/kiosk/Awake.java test/AwakeTest.java && java -cp .scratch/t ph.rsr.kiosk.AwakeTest
 *
 * Failure it guards (2026-11-04, Mandaue tablet): with the screen off the tablet slept, Wi-Fi dropped,
 * the panel showed OFFLINE and the office's "Screen on" never arrived. During maintenance the screen
 * went dark on Android's own timeout, which is how it started.
 */
public class AwakeTest {
    static int fails = 0, passes = 0;

    static void ok(boolean c, String what) {
        if (c) { passes++; System.out.println("  ok   " + what); }
        else { fails++; System.out.println("  FAIL " + what); }
    }

    /** A lock that counts acquire/release and refuses to be released when not held (like Android does). */
    static final class FakeLock implements Awake.Lock {
        boolean held; int acquires, releases; final List<String> log;
        final String name;
        FakeLock(String n, List<String> log) { name = n; this.log = log; }
        public void acquire() { if (held) throw new IllegalStateException(name + " acquired twice"); held = true; acquires++; log.add("+" + name); }
        public void release() { if (!held) throw new IllegalStateException(name + " released while not held"); held = false; releases++; log.add("-" + name); }
        public boolean held() { return held; }
    }

    public static void main(String[] a) throws Exception {
        List<String> log = new ArrayList<>();
        FakeLock cpu = new FakeLock("cpu", log), wifi = new FakeLock("wifi", log), screen = new FakeLock("screen", log);
        Awake aw = new Awake(cpu, wifi, screen);

        System.out.println("Awake rules");
        aw.apply(false, false);
        ok(!cpu.held && !wifi.held && !screen.held, "on battery, no maintenance: nothing held (battery is never drained by us)");

        aw.apply(true, false);
        ok(cpu.held && wifi.held, "plugged in: processor and Wi-Fi kept awake (heartbeat + commands keep arriving with the screen off)");
        // owner 2026-12-10: the warehouse / office tablet goes fully off on battery too; during its on-hours it keeps
        // reporting (no false OFFLINE alerts), so processor + Wi-Fi stay awake while the battery is above 20 %
        ok(Awake.keepNetOnBattery(true, true, 80), "fully-off tablet on battery, on-hours, 80 %: keep reporting");
        ok(!Awake.keepNetOnBattery(true, true, 20), "... 20 % or less: let it sleep (keep the battery for later)");
        ok(!Awake.keepNetOnBattery(true, false, 80), "... outside the schedule: let it sleep (hourly check-in only)");
        ok(!Awake.keepNetOnBattery(false, true, 80), "kiosk tablet / roll-call phone: unchanged (nothing held on battery)");
        ok(!Awake.keepNetOnBattery(true, true, -1), "battery level unknown: safe side, nothing held");
        ok(!screen.held, "plugged in: the screen is NOT forced on (night schedule still turns it off)");

        aw.apply(true, false); aw.apply(true, false);
        ok(cpu.acquires == 1 && wifi.acquires == 1, "applied every minute: each lock taken only once (no stacking)");

        aw.apply(false, false);
        ok(!cpu.held && !wifi.held, "unplugged (Carmen generator off): locks released, battery not drained");

        aw.apply(false, true);
        ok(cpu.held && wifi.held && screen.held, "maintenance on battery: screen, processor and Wi-Fi stay on for the 10 minutes");

        aw.apply(true, true);
        ok(cpu.acquires == 2 && screen.acquires == 1, "maintenance + plugged in: nothing taken twice");

        aw.apply(true, false);
        ok(!screen.held && cpu.held && wifi.held, "maintenance ends while plugged in: screen lock released, network stays awake");

        aw.apply(false, false);
        ok(!cpu.held && !wifi.held && !screen.held, "everything released at the end");
        ok(cpu.acquires == cpu.releases && wifi.acquires == wifi.releases && screen.acquires == screen.releases,
                "every acquire has its release (no leaked lock)");

        // A lock call that throws (Android refusing) must not stop the other locks.
        List<String> log2 = new ArrayList<>();
        Awake.Lock bad = new Awake.Lock() {
            public void acquire() { throw new SecurityException("refused"); }
            public void release() { throw new SecurityException("refused"); }
            public boolean held() { return false; }
        };
        FakeLock w2 = new FakeLock("wifi", log2), s2 = new FakeLock("screen", log2);
        Awake aw2 = new Awake(bad, w2, s2);
        boolean threw = false;
        try { aw2.apply(true, true); } catch (Throwable t) { threw = true; }
        ok(!threw && w2.held && s2.held, "a refused lock never crashes the kiosk and never blocks the others");

        System.out.println("On the charger = really charging (review 2026-11-04: a weak charger or PC port is plugged but losing charge)");
        int AC = 1, CHARGING = 2, DISCHARGING = 3, NOT_CHARGING = 4, FULL = 5;
        ok(Awake.onCharger(AC, CHARGING, 80, 35), "plugged and charging: keep awake");
        ok(Awake.onCharger(AC, FULL, 100, 35), "plugged and full: keep awake");
        ok(Awake.onCharger(AC, NOT_CHARGING, 85, 35), "plugged, held at 85% by Samsung battery protection: keep awake");
        ok(!Awake.onCharger(0, DISCHARGING, 90, 35), "not plugged: never");
        ok(!Awake.onCharger(AC, DISCHARGING, 40, 35), "plugged but losing charge below 50% (weak charger): let it sleep");
        ok(Awake.onCharger(AC, DISCHARGING, 70, 35), "plugged, losing a little at 70%: still awake (above 50%)");
        ok(!Awake.onCharger(AC, CHARGING, 25, 35), "below 30%: always let it sleep, even if it says charging");
        ok(!Awake.onCharger(AC, CHARGING, 80, 43), "battery 43 C or hotter: let it cool down");
        ok(Awake.onCharger(AC, CHARGING, 80, 42.9), "42.9 C: still fine (boundary)");
        ok(Awake.onCharger(AC, CHARGING, 30, 35), "exactly 30%: still fine (boundary)");
        ok(!Awake.onCharger(AC, CHARGING, -1, 35), "unknown battery level: let it sleep (safe side)");

        System.out.println("Wiring in Core.java (source check: fails loudly if a method is missing)");
        String core = Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/Core.java"));
        ok(body(core, "private void loop()").contains("applyAwake()"), "loop() re-applies the locks every minute");
        ok(body(core, "void startMaintenance()").contains("applyAwake()"), "startMaintenance() takes the screen lock at once");
        ok(body(core, "void endMaintenance()").contains("applyAwake()"), "endMaintenance() releases the screen lock at once");
        ok(body(core, "void start()").contains("ACTION_POWER_CONNECTED") || body(core, "private void watchPower()").contains("ACTION_POWER_CONNECTED"),
                "plugging / unplugging the charger re-applies at once");
        String sched = body(core, "void checkScheduleTransition()");
        int guard = sched.indexOf("if (prefs.inMaintenance()) return;"), off = sched.indexOf("screenOff(");
        ok(guard >= 0 && off > guard, "the night / evening idle screen-off is skipped during maintenance, and the guard comes BEFORE screenOff");
        ok(body(core, "void endMaintenance()").contains("touched()"),
                "ending maintenance counts as a touch (the screen does not go black a minute later at night)");
        ok(body(core, "private void checkMaintenanceExpiry()").contains("Config.MAINTENANCE_MS"),
                "a clock set backwards cannot stretch maintenance past 10 minutes");
        ok(body(core, "void applyAwake()").contains("synchronized"),
                "applyAwake reads its inputs and applies under one lock (no out-of-order apply between threads)");
        String boot = Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/BootReceiver.java"));
        int clear = boot.indexOf("setMaintenanceUntil(0)"), app = boot.indexOf("applyAwake()", Math.max(clear, 0));
        ok(clear >= 0 && app > clear, "after a reboot during maintenance the screen lock is released at once");

        System.out.println("Remote Screen on really lights the kiosk (2026-11-04 12:28: panel said Screen On, tablet looked off)");
        String cmd = core.substring(core.indexOf("case \"screen_on\":"));
        cmd = cmd.substring(0, cmd.indexOf("break;"));
        ok(cmd.contains("wakeAndBrighten()"), "screen_on command wakes the page, not only the display");
        String act = Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/KioskActivity.java"));
        String wb = body(act, "public void wakeAndBrighten()");
        ok(wb.contains("setBacklightLow(false)"), "it turns the dimmed backlight (1%) back up");
        ok(wb.contains("lastTouchAt"), "it restarts the 5-minute black timer (otherwise it dims again within 30 s)");
        ok(wb.contains("wakeScreen()") && wb.contains("typeof wakeScreen"), "it lifts the page's own black screen (kiosk/index.html wakeScreen), guarded if missing");
        String js = wb.substring(Math.max(0, wb.indexOf("evaluateJavascript")));   // the script, not the comments
        ok(js.indexOf("screenBlack") >= 0 && js.indexOf("screenBlack") < js.indexOf("wakeScreen()"),
                "the page is woken ONLY when it is black (an awake page may be mid-punch: its camera check must not run)");
        ok(cmd.indexOf("touched()") >= 0 && cmd.indexOf("touched()") < cmd.indexOf("wakeScreen"),
                "the press counts as a touch at once, before anything else (no half-second gap for the night screen-off)");
        ok(cmd.contains("wakeScreenOnly()"), "during maintenance Screen on does not pull the kiosk over Android settings");
        ok(!body(core, "void reportWake()").contains("wakeAndBrighten"), "roll-call report wakes do NOT light the page (only push punches)");

        System.out.println("Kiosk runs as a foreground service (2026-11-04: offline every time the kiosk was not the front app)");
        String man = Files.readString(Path.of("app/src/main/AndroidManifest.xml"));
        ok(man.contains("android.permission.FOREGROUND_SERVICE\"") && man.contains("android.permission.FOREGROUND_SERVICE_SPECIAL_USE"),
                "manifest asks for the foreground-service permissions (Android 14 needs the typed one)");
        ok(man.contains("android:name=\".KeepAlive\"") && man.contains("android:foregroundServiceType=\"specialUse\"")
                && man.contains("PROPERTY_SPECIAL_USE_FGS_SUBTYPE"), "manifest declares KeepAlive as a specialUse foreground service");
        String ka = Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/KeepAlive.java"));
        ok(ka.contains("startForeground(") && ka.contains("FOREGROUND_SERVICE_TYPE_SPECIAL_USE"), "the service goes to the foreground with its type");
        ok(ka.contains("START_STICKY"), "Android restarts it if it is ever killed");
        ok(body(ka, "static void start(").contains("catch"), "a refused start never crashes the kiosk");
        String st = body(ka, "static void start(");
        ok(st.contains("running") && st.indexOf("running") < st.indexOf("startForegroundService"),
                "already running: no new start (each start re-arms Android's 10 s must-go-foreground timer)");
        ok(st.contains("keepAliveFailedAt") && st.indexOf("keepAliveFailedAt") < st.indexOf("startForegroundService"),
                "after a failed go-foreground it is not started again for a day (no crash loop on a live kiosk)");
        String gf = body(ka, "private void goForeground()");
        ok(gf.contains("setKeepAliveFailedAt") && gf.indexOf("setKeepAliveFailedAt") < gf.lastIndexOf("startForeground("),
                "a failure is saved BEFORE the plain fallback notification is tried");
        ok(!ka.contains("getApplicationInfo().icon"), "small icon is a one-colour system icon, not the colour launcher icon");
        ok(body(core, "void start()").contains("KeepAlive.start("), "started with the app (every process start)");
        ok(body(act, "protected void onResume()").contains("KeepAlive.start("), "started again whenever the kiosk is in front (always allowed)");
        ok(Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/BootReceiver.java")).contains("KeepAlive.start("), "started after a restart / app update");

        System.out.println("Page version, last page error, screenshot (2026-11-04: owner wants to confirm the version and see errors remotely)");
        // (beat() holds a "{" inside a string, so it is cut by the next method instead of by braces)
        int bs = core.indexOf("private void beat()"), be = core.indexOf("private static String isoUtc(");
        if (bs < 0 || be < bs) throw new AssertionError("beat() / isoUtc() not found in Core.java");
        String beatSrc = core.substring(bs, be);
        ok(beatSrc.contains("\"page_version\"") && beatSrc.contains("\"page_error\""), "every heartbeat carries the kiosk page version and its last error");
        ok(act.contains("onConsoleMessage") && act.contains("MessageLevel.ERROR"), "page errors are caught from the page's console (errors only)");
        ok(act.contains("version-stamp"), "version is read from the page's own stamp (#version-stamp)");
        String shot = core.substring(core.indexOf("case \"screenshot\":"));
        shot = shot.substring(0, shot.indexOf("break;\n            }") > 0 ? shot.indexOf("break;\n            }") : shot.length());
        ok(shot.contains("inMaintenance()") && shot.indexOf("inMaintenance()") < shot.indexOf("takeScreenshot"), "no screenshot while settings are open");
        ok(shot.contains("waitUntilSafe(") && shot.indexOf("waitUntilSafe(") < shot.indexOf("takeScreenshot"), "never while a worker is mid-punch (waits, then refuses)");
        ok(shot.contains("kiosk_app_shot_put") && shot.contains("prefs.token()"), "uploaded with the tablet's secret");
        String ts = body(act, "public void takeScreenshot(");
        int hide = ts.indexOf("HIDE_VIDEO"), copy = ts.indexOf("PixelCopy.request");
        ok(hide >= 0 && copy > hide, "the camera picture is hidden BEFORE the screen is captured (no worker faces)");
        ok(act.contains("SHOW_VIDEO") && body(act, "private void finishShot(").contains("SHOW_VIDEO"), "the camera picture is always put back, success or failure");
        ok(ts.contains("screenBlack"), "the black idle cover is lifted first, so the version and errors are visible");
        int hs = act.indexOf("SHOT_HIDE_SEL =");
        if (hs < 0) throw new AssertionError("SHOT_HIDE_SEL not found in KioskActivity.java");
        String hideJs = act.substring(hs, act.indexOf('\n', hs));
        ok(act.substring(act.indexOf("HIDE_VIDEO ="), act.indexOf("SHOW_VIDEO =")).contains("SHOT_HIDE_SEL"), "the hide script uses that list");
        ok(hideJs.contains("#photo-overlay") && hideJs.contains("#punch-msg") && hideJs.contains("data:") && hideJs.contains("blob:"),
                "the after-punch photo, the punch message and any photo image are hidden too (where faces/names really show)");
        int busy = ts.indexOf("curEmp"), cp = ts.indexOf("PixelCopy.request");
        ok(busy >= 0 && cp > busy && ts.contains("lastTouchAt"), "checked again right before capture: a worker who just tapped cancels it");
        ok(shot.contains("SHOT_BUSY"), "a cancelled capture is reported as 'kiosk in use', not as a failure");
        int m1 = shot.indexOf("inMaintenance()"), m2 = shot.indexOf("inMaintenance()", m1 + 1), w = shot.indexOf("waitUntilSafe(");
        ok(m2 > w, "maintenance checked again after the wait (never pulls the kiosk over Settings)");
        ok(shot.contains("waitUntilSafe(20, 60)"), "waits at most 60 s, so the heartbeat is not held up for minutes");
        ok(act.contains("bot***") && act.contains("ERR_"), "page errors: bot token / keys redacted, network noise (net::ERR_) skipped");

        // 2026-11-12 (owner): screen dims after 2 min, dark after 5 min; on the charger the report wakes stay dark.
        System.out.println("Screen sleep 2 / 5 min; reloads stay dark (owner 2026-11-12)");
        ok(Awake.PAGE_BLACK_AFTER_MS == 5 * 60_000L, "the kiosk page goes black after 5 min without a touch (2 min dim + 3 min)");
        ok(Awake.BACKLIGHT_LOW_AFTER_MS == 5 * 60_000L + 15_000L, "the backlight goes down 15 s after the page is black (5 min 15 s)");
        String rw = body(core, "void reportWake()");
        ok(rw.contains("wakeScreen();") && rw.contains("nudgePage"), "Core.reportWake is unchanged: wakes (brings the kiosk to front) and pushes the punches");
        String ps = body(Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/KioskActivity.java")), "public void onPageStarted(");
        ok(!ps.contains("setBacklightLow(false)"), "a page reload (version check, hang reload) does NOT lift the backlight of an idle tablet");
        String pf = body(Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/KioskActivity.java")), "public void onPageFinished(");
        ok(!pf.contains("setBacklightLow(false)") && pf.contains("if (backlightLow) v.evaluateJavascript(") && pf.contains("goBlack()")
                && pf.contains("!screenBlack") && pf.contains("curEmp") && pf.contains(".modal-bg.show"),
                "a page that reloads on a dark tablet goes straight back to black (never mid-punch), so it does not glow for 5 min");
        String act2 = Files.readString(Path.of("app/src/main/java/ph/rsr/kiosk/KioskActivity.java"));
        ok(act2.contains("Awake.BACKLIGHT_LOW_AFTER_MS") && !act2.contains("6 * 60_000L + 15_000L"), "KioskActivity uses Awake.BACKLIGHT_LOW_AFTER_MS (no old 6-minute copy)");

        // 2026-11-26 (owner): overtime Time Out photos at night came out black on the new Carmen tablet. The screen is the
        // only light on a face in a dark yard; Android's auto-brightness keeps it very low in the dark. While a kiosk
        // tablet is awake (a touch, a wake) its screen is at FULL brightness; the dark-after-5-min saving is unchanged.
        System.out.println("Awake brightness: full on kiosk tablets, the phone's own setting on the roll-call phone (owner 2026-11-26)");
        ok(Awake.awakeBrightness(false) == 1.0f, "kiosk tablet awake: full brightness (lights the worker's face for the punch photo at night)");
        ok(Awake.awakeBrightness(true) < 0f, "roll-call phone awake: the phone's own brightness setting (BRIGHTNESS_OVERRIDE_NONE)");
        String sb = body(act2, "private void setBacklightLow(");
        ok(sb.contains("Awake.awakeBrightness(prefs.phone())") && sb.contains("0.01f"), "setBacklightLow: dark = 1 %, awake = Awake.awakeBrightness (not Android's auto-brightness)");
        String oc = body(act2, "protected void onCreate(");
        ok(!oc.contains("setBacklightLow(false)"), "an app start (crash, update at night) does NOT light the screen: it stays dim until a hand touches it");
        String dt = body(act2, "public boolean dispatchTouchEvent(");
        ok(dt.contains("if (backlightLow || !awakeLit) setBacklightLow(false);"), "the first touch after a start (or after the dark) puts the screen at full brightness");
        ok(sb.contains("awakeLit = !low;"), "setBacklightLow keeps awakeLit in step (dark = not lit)");

        System.out.println(fails == 0 ? "ALL " + passes + " PASSED" : fails + " FAILED, " + passes + " passed");
        if (fails > 0) System.exit(1);
    }

    /** Text of one method, from its signature to its matching brace. Throws when the method is not there. */
    static String body(String src, String sig) {
        int i = src.indexOf(sig);
        if (i < 0) throw new AssertionError("method not found in Core.java: " + sig);
        int b = src.indexOf('{', i), depth = 0;
        for (int k = b; k < src.length(); k++) {
            char c = src.charAt(k);
            if (c == '{') depth++;
            else if (c == '}' && --depth == 0) return src.substring(b, k + 1);
        }
        throw new AssertionError("unbalanced braces after " + sig);
    }
}
