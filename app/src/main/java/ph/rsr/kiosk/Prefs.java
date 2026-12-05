package ph.rsr.kiosk;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.provider.Settings;

import java.security.SecureRandom;
import java.security.spec.KeySpec;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

/** Small wrapper over SharedPreferences. The exit passcode is stored only as a salted PBKDF2 hash. */
final class Prefs {
    private final SharedPreferences sp;
    private final Context ctx;

    Prefs(Context c) {
        ctx = c.getApplicationContext();
        sp = ctx.getSharedPreferences("rsr_kiosk", Context.MODE_PRIVATE);
    }

    String url() { return sp.getString("url", Config.DEFAULT_URL); }
    /** Roll-call phone (page address is a Job Monitoring page): see Mode. */
    boolean phone() { return Mode.isPhoneUrl(url()); }
    /** Office (coordinator) tablet (page address is the coordinator page): see Mode. */
    boolean office() { return Mode.isOfficeUrl(url()); }
    void setUrl(String u) { sp.edit().putString("url", u).apply(); }

    String name() { return sp.getString("name", ""); }
    void setName(String n) { sp.edit().putString("name", n).apply(); }

    String onTime() { return sp.getString("on", Config.DEFAULT_ON); }
    String offTime() { return sp.getString("off", Config.DEFAULT_OFF); }
    /** A roll-call phone never has a screen schedule: Android's own 1-min timeout turns its screen off. */
    boolean scheduleEnabled() { return !phone() && sp.getBoolean("sched", true); }
    /** The tablet schedule as saved (also while in phone mode, where it is ignored), for the Settings screen. */
    boolean scheduleStored() { return sp.getBoolean("sched", true); }
    void setSchedule(String on, String off, boolean enabled) {
        sp.edit().putString("on", on).putString("off", off).putBoolean("sched", enabled).apply();
    }

    /** The kiosk page's own device id (localStorage rsr_device_id), so the office can match both heartbeats. */
    String pageDeviceId() { return sp.getString("page_dev", ""); }
    void setPageDeviceId(String id) { sp.edit().putString("page_dev", id).apply(); }

    /** Secret the server gave this tablet on its first report; proves later reports really come from it. */
    String token() { return sp.getString("srv_token", ""); }
    void setToken(String t) { sp.edit().putString("srv_token", t).commit(); }

    long lastCmdDone() { return sp.getLong("cmd_done", 0L); }
    void setLastCmdDone(long id) { sp.edit().putLong("cmd_done", id).commit(); }

    /** Last time KeepAlive could not go to the foreground (0 = never). Saved at once: the system may crash us next. */
    long keepAliveFailedAt() { return sp.getLong("ka_failed", 0L); }
    void setKeepAliveFailedAt(long t) { sp.edit().putLong("ka_failed", t).commit(); }

    long maintenanceUntil() { return sp.getLong("maint_until", 0L); }
    void setMaintenanceUntil(long t) { sp.edit().putLong("maint_until", t).commit(); }
    boolean inMaintenance() { return System.currentTimeMillis() < maintenanceUntil(); }

    long lastUpdateCheck() { return sp.getLong("upd_check", 0L); }
    void setLastUpdateCheck(long t) { sp.edit().putLong("upd_check", t).apply(); }

    // ---- holiday sleep / power-cut saver (owner 2026-11-19) ----
    long sleepUntil() { return sp.getLong("sleep_until", 0L); }
    String sleepReason() { return sp.getString("sleep_reason", ""); }
    long sleepSince() { return sp.getLong("sleep_since", 0L); }
    boolean sleeping() { return sleepUntil() > 0; }
    void setSleep(long until, String reason) {
        sp.edit().putLong("sleep_until", until).putString("sleep_reason", reason)
                .putLong("sleep_since", until > 0 ? System.currentTimeMillis() : 0L).commit();
    }
    /** Owner's planned holiday sleep, from the server (0 = none). */
    long planFrom() { return sp.getLong("plan_from", 0L); }
    long planUntil() { return sp.getLong("plan_until", 0L); }
    void setPlan(long from, long until) { sp.edit().putLong("plan_from", from).putLong("plan_until", until).commit(); }
    /** Generator hours from the Tablets page ("" = grid power). */
    String powerWindows() { return sp.getString("power_windows", ""); }
    void setPowerWindows(String w) { sp.edit().putString("power_windows", w).apply(); }
    /** 7:00 wake from a power-cut sleep (for the 10:00 check), wall clock; 0 = none. */
    long wokeAt() { return sp.getLong("woke_at", 0L); }
    void setWokeAt(long t) { sp.edit().putLong("woke_at", t).commit(); }
    /** Last wake from a deep sleep (wall clock): generator time is counted from here (review 2026-11-19). */
    long lastWakeAt() { return sp.getLong("last_wake", 0L); }
    void setLastWakeAt(long t) { sp.edit().putLong("last_wake", t).apply(); }
    /** Someone woke the kiosk by hand during a planned holiday: it stays awake until 2 h untouched. */
    boolean planHandWoken() { return sp.getBoolean("plan_hand", false); }
    void setPlanHandWoken(boolean b) { sp.edit().putBoolean("plan_hand", b).apply(); }
    /** The holiday sleep turned the Wi-Fi off (so it must come back on, whatever happens). */
    boolean wifiOffBySleep() { return sp.getBoolean("wifi_off_sleep", false); }
    void setWifiOffBySleep(boolean b) { sp.edit().putBoolean("wifi_off_sleep", b).commit(); }
    /** Last touch on the kiosk, wall clock (survives restarts; saved at most once a minute). */
    long lastTouchWall() { return sp.getLong("touch_wall", 0L); }
    void setLastTouchWall(long t) { sp.edit().putLong("touch_wall", t).apply(); }

    String lastBeatStatus() { return sp.getString("beat_status", "not yet"); }
    void setLastBeatStatus(String s) { sp.edit().putString("beat_status", s).apply(); }

    /** Stable id for this tablet: "app-" + ANDROID_ID (survives app updates, changes only on factory reset). */
    @SuppressLint("HardwareIds")
    String deviceId() {
        String id = sp.getString("dev_id", null);
        if (id == null) {
            String a = Settings.Secure.getString(ctx.getContentResolver(), Settings.Secure.ANDROID_ID);
            if (a == null || a.isEmpty()) a = Long.toHexString(new SecureRandom().nextLong());
            id = "app-" + a;
            sp.edit().putString("dev_id", id).apply();
        }
        return id;
    }

    // ---- exit passcode -------------------------------------------------------------------------

    boolean hasPasscode() { return sp.contains("pc_hash"); }

    void setPasscode(String code) {
        byte[] salt = new byte[16];
        new SecureRandom().nextBytes(salt);
        sp.edit().putString("pc_salt", hex(salt)).putString("pc_hash", hex(pbkdf2(code, salt))).commit();
    }

    boolean checkPasscode(String code) {
        String salt = sp.getString("pc_salt", null), hash = sp.getString("pc_hash", null);
        if (salt == null || hash == null || code == null) return false;
        String got = hex(pbkdf2(code, unhex(salt)));
        // constant-time compare
        if (got.length() != hash.length()) return false;
        int diff = 0;
        for (int i = 0; i < got.length(); i++) diff |= got.charAt(i) ^ hash.charAt(i);
        return diff == 0;
    }

    /** Wrong-passcode throttle: after 5 wrong tries, wait 5 minutes. */
    boolean passcodeLocked() { return System.currentTimeMillis() < sp.getLong("pc_lock", 0L); }
    /** Counts a wrong try; returns the tries left before the 5-minute wait (0 = the wait starts now). */
    int passcodeWrong() {
        int n = sp.getInt("pc_fails", 0) + 1;
        SharedPreferences.Editor e = sp.edit().putInt("pc_fails", n);
        if (n >= 5) e.putInt("pc_fails", 0).putLong("pc_lock", System.currentTimeMillis() + 5 * 60_000L);
        e.apply();
        return Math.max(0, 5 - n);
    }
    void passcodeOk() { sp.edit().putInt("pc_fails", 0).remove("pc_lock").apply(); }

    /** Office sent "open settings" remotely: allow ONE settings open without the passcode within 10 minutes. */
    void grantRemoteUnlock() { sp.edit().putLong("remote_unlock", System.currentTimeMillis() + 10 * 60_000L).commit(); }
    boolean consumeRemoteUnlock() {
        boolean ok = System.currentTimeMillis() < sp.getLong("remote_unlock", 0L);
        sp.edit().remove("remote_unlock").commit();
        return ok;
    }

    private static byte[] pbkdf2(String code, byte[] salt) {
        try {
            KeySpec spec = new PBEKeySpec(code.toCharArray(), salt, 20000, 256);
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA1").generateSecret(spec).getEncoded();
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x & 0xff));
        return s.toString();
    }

    private static byte[] unhex(String h) {
        byte[] b = new byte[h.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(h.substring(i * 2, i * 2 + 2), 16);
        return b;
    }
}
