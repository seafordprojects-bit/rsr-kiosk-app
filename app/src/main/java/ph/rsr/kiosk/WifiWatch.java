package ph.rsr.kiosk;

/**
 * Wi-Fi watchdog (owner 2026-12-30, house warehouse tablet with 1 bar of Wi-Fi): with the screen off Android hardly
 * looks for Wi-Fi, so a weak Wi-Fi that dropped stayed down for 1649 minutes (Dec 29-30) until someone touched the
 * tablet. The app's Wi-Fi lock does not help: WIFI_MODE_FULL_HIGH_PERF does nothing on Android 14+.
 *
 * Every loop (1 min) Core asks tick():
 *  - Wi-Fi switched ON but not connected to any Wi-Fi for 2 min -> RECONNECT (Android reconnects + scans), again every 2 min;
 *  - 10 min -> TOGGLE (Wi-Fi off, then on again), at most once per 30 min; no reconnect in the 2 min after it.
 *  - Never when Wi-Fi is switched off (office, owner, night sleep: on purpose), in airplane mode, or when the app is not
 *    keeping the network awake (on battery: the battery comes first, as in Awake).
 * Only "not connected to a Wi-Fi" counts: connected with no internet (router or line down) is not helped by this.
 *
 * Pure Java (no Android imports) so test/WifiWatchTest.java runs without a phone. Core does the real Wi-Fi calls.
 */
final class WifiWatch {
    enum Act { NONE, RECONNECT, TOGGLE }

    static final long RECONNECT_AFTER_MS = 2 * 60_000L;
    static final long RECONNECT_EVERY_MS = 2 * 60_000L;
    static final long TOGGLE_AFTER_MS = 10 * 60_000L;
    static final long TOGGLE_EVERY_MS = 30 * 60_000L;

    private long downSince = -1, lastReconnect = -1, lastToggle = -1;

    /**
     * @param wifiEnabled   Wi-Fi switched on
     * @param wifiConnected joined to a Wi-Fi network (internet or not)
     * @param airplane      airplane mode on
     * @param wantNet       the app keeps the network awake now (charger, fully-off tablet in its hours, maintenance, screen on)
     */
    synchronized Act tick(long now, boolean wifiEnabled, boolean wifiConnected, boolean airplane, boolean wantNet) {
        if (wifiConnected || !wifiEnabled || airplane || !wantNet) {
            downSince = -1;
            return Act.NONE;
        }
        if (downSince < 0 || now < downSince) {   // first minute down, or the clock moved back: start counting
            downSince = now;
            lastReconnect = -1;
            if (lastToggle > now) lastToggle = -1;
            return Act.NONE;
        }
        long down = now - downSince;
        if (down >= TOGGLE_AFTER_MS && (lastToggle < 0 || now - lastToggle >= TOGGLE_EVERY_MS)) {
            lastToggle = now;
            lastReconnect = now;
            return Act.TOGGLE;
        }
        if (down >= RECONNECT_AFTER_MS && (lastReconnect < 0 || now - lastReconnect >= RECONNECT_EVERY_MS)) {
            lastReconnect = now;
            return Act.RECONNECT;
        }
        return Act.NONE;
    }

    /** Minutes Wi-Fi has been down (for the event text). */
    synchronized long downMinutes(long now) { return downSince < 0 ? 0 : Math.max(0, (now - downSince) / 60_000L); }
}
