package ph.rsr.kiosk;

/**
 * Roll-call PHONE mode (owner 2026-11-08 / 11-12). The Wi-Fi-only Motorola roll-call phone runs this same
 * app, locked to a Job Monitoring page (roll-call). It is carried around on battery, so unlike a kiosk tablet:
 *  - the screen is NOT kept on; Android turns it off after PHONE_SCREEN_TIMEOUT_MS without a touch,
 *  - no screen schedule and no wake-ups before the 10:01 / 3:00 / 7:10 kiosk reports,
 *  - the server sends no OFFLINE / NOT CHARGING alerts for it (it is offline in the yard by design),
 *    only battery LOW 20% and CRITICAL 10% (supabase/kiosk-app.sql, kiosk_app_is_phone).
 * The mode follows the page address the office already sets in Settings, so a kiosk tablet
 * (address .../kiosk/) can never switch into it by accident. Pure Java: tested in test/ModeTest.java.
 */
final class Mode {
    private Mode() {}

    static final long PHONE_SCREEN_TIMEOUT_MS = 60_000L;

    /** Punch-rush protection (Config.RUSH) blocks office commands only on a kiosk tablet
     *  (build-14, owner 2026-11-14). A roll-call phone has no kiosk punches, so Update / Reload /
     *  Full reload / Restart are never refused on it for "punch rush time". Tablets are unchanged. */
    static boolean rushBlocks(boolean inRush, boolean noPunches) { return inRush && !noPunches; }

    /** Roll-call phone (owner 2026-11-12): only Job Monitoring pages may open; any other RSR page (main menu,
     *  coordinator, issuance) is refused and the phone goes back to its saved page. Tablets: never. */
    static boolean phoneBlocks(String savedUrl, String target) {
        return target != null && isPhoneUrl(savedUrl) && !isPhoneUrl(target);
    }

    // ---- OFFICE (coordinator) tablet (owner 2026-12-05) ----
    // The coordinator's tablet runs this same app instead of Fully Kiosk Browser. Its saved page is the coordinator page,
    // and it may open ONLY the coordinator page, tool issuance (tools/) and material issuance; any other RSR page (the
    // admin menu, payroll, the kiosk, Job Monitoring, another RSR site) sends it back to its own page. Everything else is
    // a kiosk tablet's: locked to the RSR app, no Home button, no file picking, the app keeps the screen on.
    // The mode follows the saved page address, so a kiosk tablet (.../kiosk/) or a roll-call phone can never switch into it.
    static final String[] OFFICE_FOLDERS = { "coordinator", "tools", "material-issuance" };

    /** True when the SAVED page is the coordinator page: https://<host>/<site>/coordinator/... */
    static boolean isOfficeUrl(String url) {
        String[] p = siteAndFolder(url);
        return p != null && "coordinator".equals(p[1]);
    }

    /** Office tablet: a page outside its three folders (or in another RSR site) is refused. Other devices: never. */
    static boolean officeBlocks(String savedUrl, String target) {
        if (target == null) return false;
        String[] home = siteAndFolder(savedUrl);
        if (home == null || !"coordinator".equals(home[1])) return false;
        String[] t = siteAndFolder(target);
        if (t == null || !t[0].equals(home[0])) return true;
        for (String f : OFFICE_FOLDERS) if (f.equals(t[1])) return false;
        return true;
    }

    /** "coordinator" / "tools" / "material-issuance" for one of the office pages, else null. */
    static String officeFolder(String url) {
        String[] p = siteAndFolder(url);
        if (p == null) return null;
        for (String f : OFFICE_FOLDERS) if (f.equals(p[1])) return f;
        return null;
    }

    /** Office tablet (owner 2026-12-08, "30 s to move to the other tab"): each of the three pages is kept open; a tap
     *  that goes from one of them to ANOTHER of them switches to that page's open copy instead of loading it again.
     *  Returns the folder to switch to, or null for a normal navigation (same page, other devices, blocked pages). */
    static String officeSwitch(String savedUrl, String currentUrl, String target) {
        if (!isOfficeUrl(savedUrl) || officeBlocks(savedUrl, target)) return null;
        String to = officeFolder(target), from = officeFolder(currentUrl);
        if (to == null || to.equals(from)) return null;
        return to;
    }

    /** Office tablet: a kept-open page is loaded fresh when shown again if it failed to load while in the background, or
     *  if it was loaded more than 2 hours ago (otherwise new page versions would never reach this tablet). */
    static boolean officeReloadOnSwitch(boolean failed, long loadedAtMs, long nowMs) {
        return failed || nowMs - loadedAtMs > 2L * 3600_000L;
    }

    /** Office tablet (owner 2026-12-18): Tools or Materials failed to load on the shown tab (no internet; Materials keeps
     *  no copy on the tablet yet). The app's blue retry cover would hide the bottom bar, so the coordinator could not go
     *  back to the pages that DO open offline. Such a failure goes back to the Coordinator page instead. The Coordinator
     *  page itself failing keeps the retry cover (going "home" from home would loop). */
    static boolean officeErrorGoesHome(String savedUrl, String failedUrl) {
        if (!isOfficeUrl(savedUrl) || officeBlocks(savedUrl, failedUrl)) return false;
        String f = officeFolder(failedUrl);
        return f != null && !"coordinator".equals(f);
    }

    /** No kiosk punches happen on a roll-call phone or on an office tablet (see rushBlocks). */
    static boolean noPunches(boolean phone, boolean office) { return phone || office; }

    /** Every device goes dark when nobody touches it (owner 2026-12-07: the coordinator tablet too, it was lit for hours).
     *  The kiosk page covers itself in black; the office tablet gets the app's own black cover instead (see below). */
    static boolean dimsWhenIdle(boolean office) { return true; }

    /** How long without a touch before the screen goes dark. Kiosk tablet: unchanged. Office tablet: 2 minutes
     *  (issuance and tool borrow only, nobody punches at a set time). */
    static long idleDarkMs(boolean office, long kioskMs) { return office ? 120_000L : kioskMs; }

    /** Office tablet, dark: the tap that lights the screen is used up by the black cover, so it never presses
     *  "Issue" or "Return" under the finger. Kiosk tablets: unchanged (the kiosk page handles its own black screen). */
    static boolean wakeTapSwallowed(boolean office, boolean dark) { return office && dark; }

    /** Settings > Save: an address typed without its last "/" (".../coordinator") gets it, the same page GitHub
     *  redirects to, so the mode rules (which read folders) see what the office meant. A file name ("x.html"),
     *  a correct address, the query and the #hash are left alone. */
    static String tidyUrl(String url) {
        if (url == null) return null;
        String u = url.trim();
        String prefix = "https://seafordprojects-bit.github.io/";
        if (!u.toLowerCase(java.util.Locale.ROOT).startsWith(prefix)) return u;
        int cut = u.length();
        int q = u.indexOf('?'), h = u.indexOf('#');
        if (q >= 0) cut = Math.min(cut, q);
        if (h >= 0) cut = Math.min(cut, h);
        String path = u.substring(0, cut);
        String last = path.substring(path.lastIndexOf('/') + 1);
        if (last.isEmpty() || last.indexOf('.') >= 0) return u;
        return path + "/" + u.substring(cut);
    }

    /** { site folder, first folder inside it } of an RSR page address, lower-case; null when it is not one or has no
     *  folder inside the site ("https://host/site/" -> null). Query and #hash are ignored; "/site/tools" (no slash
     *  after it) is a file name, not a folder. */
    private static String[] siteAndFolder(String url) {
        if (url == null) return null;
        String u = url.trim().toLowerCase(java.util.Locale.ROOT);
        String prefix = "https://seafordprojects-bit.github.io/";
        if (!u.startsWith(prefix)) return null;
        int cut = u.length();
        int q = u.indexOf('?'), h = u.indexOf('#');
        if (q >= 0) cut = Math.min(cut, q);
        if (h >= 0) cut = Math.min(cut, h);
        String[] seg = u.substring(prefix.length(), cut).split("/", -1);   // "site/folder/file" -> [site, folder, file]
        if (seg.length < 3 || seg[0].isEmpty() || seg[1].isEmpty()) return null;
        return new String[]{ seg[0], seg[1] };
    }

    // ---- MAIN WAREHOUSE tablet (owner 2026-12-09) ----
    // The owner's house warehouse tablet runs this same app on the warehouse page (.../warehouse/). It is used a few
    // times a day, so the screen goes FULLY off (not just dark) after WAREHOUSE_IDLE_OFF_MIN without a touch, all day.
    // Samsung "Double tap to turn on screen" (or the side button) wakes it; Wi-Fi stays on (Awake: charger, or battery inside its hours).

    /** Owner 2026-12-10: the warehouse tablet wakes quietly every night at this time (screen stays off) as a backup for
     *  a power cut: Wi-Fi on (or the SIM's data), status report, waiting warehouse saves sent, update check, then back
     *  to sleep. Other tablets: none (null). */
    static String nightCheckAt(String url) { return fullyOffWhenIdle(url) ? "00:30" : null; }   // warehouse + office (coordinator) tablet, owner 2026-12-10

    static final int WAREHOUSE_IDLE_OFF_MIN = 5;   // owner 2026-12-10 (was 3)
    static final int OFFICE_IDLE_OFF_MIN = 3;      // office (coordinator) tablet, owner 2026-12-10

    /** Minutes without a touch before a fully-off tablet goes off by day: warehouse 5, office 3, others 0 (not fully-off). */
    static int fullyOffMin(String url) { return isWarehouseUrl(url) ? WAREHOUSE_IDLE_OFF_MIN : isOfficeUrl(url) ? OFFICE_IDLE_OFF_MIN : 0; }

    /** True when the SAVED page is the main warehouse tablet page: https://<host>/<site>/warehouse/... */
    static boolean isWarehouseUrl(String url) {
        String[] p = siteAndFolder(url);
        return p != null && "warehouse".equals(p[1]);
    }

    /** Screen goes FULLY off when idle on the charger (Wi-Fi stays on, heartbeat goes on), woken by Samsung "Double tap
     *  to turn on screen" or the side button, and report wake-ups never light it: the main warehouse tablet (2026-12-09)
     *  and the office (coordinator) tablet (owner 2026-12-10: mounted in the yard, used only when someone needs it). */
    static boolean fullyOffWhenIdle(String url) { return isWarehouseUrl(url) || isOfficeUrl(url); }

    /** Fully-off limit right now (0 = this tablet is never fully off by day). Owner 2026-12-10: the warehouse and office
     *  tablets go fully off on battery too (brownout / power cut: the yard router is down anyway, so a lit screen only
     *  drains the battery); a double tap or the side button opens it. Inside its hours, above 20 % battery, it keeps
     *  processor + Wi-Fi awake and keeps reporting (Awake.keepNetOnBattery). `plugged` is kept for the caller's readability only. */
    static int offMinNow(String url, boolean plugged) { return fullyOffMin(url); }

    /** Daily status / update wake (owner 2026-12-10): 12:30, 5 minutes, processor + Wi-Fi only (the screen stays as
     *  it is). The tablet reports, picks up office commands, sends waiting saves and installs a new app build if one
     *  is out (a new page version loads the next time a page is opened, or with the office's Reload). Only the fully-off tablets (warehouse, office): never the kiosk (lunch punches)
     *  or the roll-call phone. */
    static final String MIDDAY_WAKE_AT = "12:30";
    static final long MIDDAY_WAKE_MS = 5 * 60_000L;
    static boolean middayWake(String url, boolean phone) { return !phone && fullyOffWhenIdle(url); }

    /** Minutes without a touch before the screen goes fully off; -1 = keep it on. Kiosk tablet: unchanged (night
     *  `nightMin`, evening `eveningMin`, by day never). `offMin` > 0 = a fully-off tablet (fullyOffMin), on the
     *  charger or on battery (owner 2026-12-10): that many minutes at any hour. */
    static int idleOffMin(int offMin, boolean onHours, boolean evening, int nightMin, int eveningMin) {
        if (offMin > 0) return onHours ? offMin : Math.min(offMin, nightMin);
        if (!onHours) return nightMin;
        if (evening) return eveningMin;
        return -1;
    }

    /** Never let these out of the lock, even if one handles a camera/gallery intent. */
    private static final java.util.Set<String> NEVER = new java.util.HashSet<>(java.util.Arrays.asList(
            "com.android.settings", "com.android.vending", "com.android.chrome", "com.google.android.googlequicksearchbox",
            "com.android.packageinstaller", "com.google.android.packageinstaller", "com.android.systemui",
            "com.google.android.apps.photos", "com.google.android.apps.nbu.files", "com.google.android.apps.docs",
            "com.google.android.documentsui", "com.android.documentsui"));

    /** Apps allowed in the lock. Tablet: only RSR. Roll-call phone (owner 2026-11-14, job before/after photos):
     *  RSR + the phone's own built-in camera app (MediaApps). At most 2 apps; anything on NEVER is dropped. */
    static String[] lockPackages(String self, boolean phone, java.util.Collection<String> media) {
        java.util.LinkedHashSet<String> out = new java.util.LinkedHashSet<>();
        out.add(self);
        if (phone && media != null) for (String p : media) {
            if (out.size() >= 2) break;
            if (p != null && !p.trim().isEmpty() && !NEVER.contains(p.trim()) && !"android".equals(p.trim())) out.add(p.trim());
        }
        return out.toArray(new String[0]);
    }

    /** Roll-call phone: the Home button works and always brings back the RSR app (it is the phone's Home),
     *  so the in-charge can never get stuck in the Camera or Gallery. Tablets: no Home button. */
    static boolean phoneHomeButton(boolean phone) { return phone; }

    /** "+ Before / + After" -> Take photo (owner 2026-11-15): the camera writes the photo straight into the
     *  phone's gallery (album DCIM/RSR), and the same photo goes to the job order. */
    static final String CAPTURE_FOLDER = "DCIM/RSR";
    static String captureName(int y, int mo, int d, int h, int mi, int s) {
        return String.format(java.util.Locale.ROOT, "RSR_%04d%02d%02d_%02d%02d%02d.jpg", y, mo, d, h, mi, s);
    }

    /** True for an RSR Job Monitoring page (path contains /monitoring/). Query and #hash are ignored. */
    static boolean isPhoneUrl(String url) {
        if (url == null) return false;
        String u = url.trim().toLowerCase(java.util.Locale.ROOT);
        String prefix = "https://seafordprojects-bit.github.io/";
        if (!u.startsWith(prefix)) return false;
        int cut = u.length();
        int q = u.indexOf('?'), h = u.indexOf('#');
        if (q >= 0) cut = Math.min(cut, q);
        if (h >= 0) cut = Math.min(cut, h);
        // path after the host must be "<folder>/.../monitoring/..." (same rule as SQL kiosk_app_is_phone)
        return u.substring(prefix.length() - 1, cut).indexOf("/monitoring/") > 0;
    }
}
