package ph.rsr.kiosk;

/**
 * Plain-Java test (no Android needed). Run from the repo root:
 *   javac -d .scratch/t app/src/main/java/ph/rsr/kiosk/WifiWatch.java test/WifiWatchTest.java && java -cp .scratch/t ph.rsr.kiosk.WifiWatchTest
 *
 * Failure it guards (2026-12-29/30, house warehouse tablet, 1 bar of Wi-Fi): the weak Wi-Fi dropped while the screen was
 * off and Android did not reconnect it (screen-off scans are rare); the tablet stayed offline 1649 minutes until the
 * owner touched it. The app's Wi-Fi lock (WIFI_MODE_FULL_HIGH_PERF) does nothing on Android 14+.
 * Rule: Wi-Fi switched ON but not connected for 2 min -> ask Android to reconnect (again every 2 min);
 * 10 min -> switch Wi-Fi off and on (at most once per 30 min). Never when Wi-Fi was switched off on purpose,
 * in airplane mode, or when the app does not keep the network awake (battery saving).
 */
public class WifiWatchTest {
    static int fails = 0, passes = 0;

    static void ok(boolean c, String what) {
        if (c) { passes++; System.out.println("  ok   " + what); }
        else { fails++; System.out.println("  FAIL " + what); }
    }

    static final long M = 60_000L;

    /** Runs a tick every minute from minute `from` to `to` (inclusive) while Wi-Fi is down; returns the actions. */
    static String run(WifiWatch w, long from, long to) {
        StringBuilder sb = new StringBuilder();
        for (long t = from; t <= to; t++) {
            WifiWatch.Act a = w.tick(t * M, true, false, false, true);
            if (a != WifiWatch.Act.NONE) sb.append(t).append(':').append(a).append(' ');
        }
        return sb.toString().trim();
    }

    public static void main(String[] args) {
        System.out.println("WifiWatch");

        WifiWatch w = new WifiWatch();
        ok(w.tick(0, true, true, false, true) == WifiWatch.Act.NONE, "connected: nothing to do");
        // drops at minute 1; reconnect at 3, 5, 7, 9; off/on at 11; reconnect 13, 15 ...; next off/on only 30 min after the first
        String acts = run(w, 1, 45);
        System.out.println("     " + acts);
        ok(acts.startsWith("3:RECONNECT 5:RECONNECT 7:RECONNECT 9:RECONNECT 11:TOGGLE 13:RECONNECT"),
                "down 2 min -> reconnect, every 2 min; down 10 min -> Wi-Fi off/on");
        ok(acts.contains("41:TOGGLE") && acts.indexOf("TOGGLE") == acts.indexOf("11:TOGGLE") + 3
                && acts.split("TOGGLE", -1).length - 1 == 2, "off/on at most once per 30 min (11, then 41)");
        // review 2026-12-30: far from any Wi-Fi it must not restart all day: 30, 60, 120, 240, 240 ... min apart
        WifiWatch far = new WifiWatch();
        StringBuilder tg = new StringBuilder();
        for (long t = 0; t <= 24 * 60; t++) if (far.tick(t * M, true, false, false, true) == WifiWatch.Act.TOGGLE) tg.append(t).append(' ');
        System.out.println("     restarts in 24 h: " + tg.toString().trim());
        ok(tg.toString().trim().startsWith("10 40 100 220 460 700"), "restarts spread out: 10, 40, 100, 220, 460, 700 ... (30/60/120/240 min)");
        ok(tg.toString().trim().split(" ").length <= 9, "at most 9 restarts in a day with no Wi-Fi");
        ok(far.toggles() >= 6, "restart count kept for the outage");
        far.tick(1441 * M, true, true, false, true);
        ok(far.toggles() == 0, "back on Wi-Fi: count reset (next outage reports again)");
        ok(!acts.contains("12:") && !acts.contains("14:"), "no reconnect in the 2 min after an off/on");

        // back on Wi-Fi -> the count starts again
        ok(w.tick(46 * M, true, true, false, true) == WifiWatch.Act.NONE, "reconnected: nothing to do");
        ok(w.tick(47 * M, true, false, false, true) == WifiWatch.Act.NONE, "a new drop: wait first");
        ok(w.tick(48 * M, true, false, false, true) == WifiWatch.Act.NONE, "1 min down: still waiting");
        ok(w.tick(49 * M, true, false, false, true) == WifiWatch.Act.RECONNECT, "2 min down again: reconnect");

        // Wi-Fi switched off on purpose (office, owner, night sleep): never switched back on by the watch
        WifiWatch off = new WifiWatch();
        boolean any = false;
        for (long t = 0; t <= 60; t++) any |= off.tick(t * M, false, false, false, true) != WifiWatch.Act.NONE;
        ok(!any, "Wi-Fi switched off: the watch does nothing for an hour");

        // airplane mode: nothing
        WifiWatch air = new WifiWatch();
        any = false;
        for (long t = 0; t <= 60; t++) any |= air.tick(t * M, true, false, true, true) != WifiWatch.Act.NONE;
        ok(!any, "airplane mode: nothing");

        // not keeping the network awake (on battery, not a fully-off tablet): nothing, and no clock left running
        WifiWatch bat = new WifiWatch();
        any = false;
        for (long t = 0; t <= 60; t++) any |= bat.tick(t * M, true, false, false, false) != WifiWatch.Act.NONE;
        ok(!any, "network not kept awake (battery saving): nothing");
        ok(bat.tick(61 * M, true, false, false, true) == WifiWatch.Act.NONE, "back on the charger: the 2 min start now, not from the battery time");
        ok(bat.tick(63 * M, true, false, false, true) == WifiWatch.Act.RECONNECT, "2 min after the charger came back: reconnect");

        // the phone clock jumped back (time sync): never a negative wait, no burst
        WifiWatch jump = new WifiWatch();
        jump.tick(100 * M, true, false, false, true);
        WifiWatch.Act a = jump.tick(50 * M, true, false, false, true);
        ok(a == WifiWatch.Act.NONE, "clock moved back: start counting again, no action");
        ok(jump.tick(52 * M, true, false, false, true) == WifiWatch.Act.RECONNECT, "then 2 min later: reconnect");

        System.out.println(passes + " passed, " + fails + " failed");
        if (fails > 0) System.exit(1);
    }
}
