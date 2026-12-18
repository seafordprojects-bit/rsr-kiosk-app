package ph.rsr.kiosk;

/**
 * Plain-Java test (no Android needed). Run from the repo root:
 *   javac -d .scratch/t app/src/main/java/ph/rsr/kiosk/Mode.java test/ModeTest.java && java -cp .scratch/t ph.rsr.kiosk.ModeTest
 *
 * Roll-call phone (owner 2026-11-08/11-12): the Wi-Fi-only Motorola runs the same RSR app, locked to the
 * Job Monitoring roll-call page. It is carried around on battery, so it must NOT behave like a kiosk
 * tablet (screen kept on all day, report wake-ups, screen schedule). The mode comes from the page address
 * the office already sets, so the kiosk tablets can never switch into it by accident.
 */
public class ModeTest {
    static int fails = 0, passes = 0;
    static void ok(boolean c, String what) {
        if (c) { passes++; System.out.println("  ok   " + what); }
        else { fails++; System.out.println("  FAIL " + what); }
    }

    public static void main(String[] a) {
        String base = "https://seafordprojects-bit.github.io/rsr-engineering";
        ok(Mode.isPhoneUrl(base + "/monitoring/roll-call.html?site=Carmen"), "roll-call page = phone");
        ok(Mode.isPhoneUrl(base + "/monitoring/index.html"), "Job Monitoring menu (locked phone menu) = phone");
        ok(Mode.isPhoneUrl(base + "/monitoring/borrow.html?site=Carmen"), "tool borrow on the yard phone = phone");
        ok(!Mode.isPhoneUrl(base + "/kiosk/"), "kiosk page = tablet");
        ok(!Mode.isPhoneUrl(base + "/kiosk/?site=Mandaue"), "Mandaue kiosk = tablet");
        ok(!Mode.isPhoneUrl(base + "/kiosk/?x=/monitoring/"), "'/monitoring/' only in the query does not count");
        ok(!Mode.isPhoneUrl(null), "no address = tablet (safe default)");
        ok(!Mode.isPhoneUrl(""), "empty address = tablet");
        ok(!Mode.isPhoneUrl("https://evil.example/monitoring/roll-call.html"), "other site never = phone");
        ok(!Mode.isPhoneUrl("https://seafordprojects-bit.github.io/monitoring/x.html"), "no repo folder = tablet (same as the server rule)");
        String rc = base + "/monitoring/roll-call.html?site=Carmen";
        ok(Mode.phoneBlocks(rc, base + "/index.html"), "phone: main RSR menu is blocked (back to roll-call)");
        ok(Mode.phoneBlocks(rc, base + "/coordinator/index.html"), "phone: coordinator page is blocked");
        ok(!Mode.phoneBlocks(rc, base + "/monitoring/index.html"), "phone: Job Monitoring menu allowed");
        ok(!Mode.phoneBlocks(rc, base + "/monitoring/borrow.html?site=Carmen"), "phone: tool borrow allowed");
        ok(!Mode.phoneBlocks(base + "/kiosk/", base + "/index.html"), "tablet: nothing extra is blocked");
        ok(!Mode.phoneBlocks(rc, null), "no target = not blocked here (host check handles it)");
        // Job photos (owner 2026-11-14): the roll-call phone may also open the phone's own Camera and Gallery
        // (and the photo picker) so the in-charge takes and checks photos, then uploads them in roll-call.
        java.util.List<String> media = java.util.Arrays.asList("com.motorola.camera5", "com.google.android.apps.photos");
        String[] ph = Mode.lockPackages("ph.rsr.kiosk", true, media);
        ok(java.util.Arrays.asList(ph).equals(java.util.Arrays.asList("ph.rsr.kiosk", "com.motorola.camera5")),
                "phone: RSR app + its camera app only (review: no Google Photos - Share/Lens/sign-in escape the lock)");
        for (String bad : new String[]{"com.google.android.apps.photos", "com.google.android.apps.nbu.files", "com.google.android.apps.docs",
                "com.google.android.documentsui", "com.android.settings", "com.android.vending", "com.android.chrome", "android", "", null}) {
            ok(Mode.lockPackages("ph.rsr.kiosk", true, java.util.Collections.singletonList(bad)).length == 1, "phone never lets in: " + bad);
        }
        ok(Mode.lockPackages("ph.rsr.kiosk", true, java.util.Arrays.asList("a.cam", "b.other", "c.more")).length == 2,
                "phone: never more than RSR + one camera app");
        String[] tab = Mode.lockPackages("ph.rsr.kiosk", false, media);
        ok(tab.length == 1 && tab[0].equals("ph.rsr.kiosk"), "tablet: still only the RSR app");
        ok(Mode.lockPackages("ph.rsr.kiosk", true, null).length == 1, "phone with no camera/gallery found: only the RSR app");
        ok(Mode.phoneHomeButton(true) && !Mode.phoneHomeButton(false), "Home button only on the phone (it brings back RSR)");
        // "+ Before / + After" -> Take photo (owner 2026-11-15): the camera saves into the gallery as DCIM/RSR/RSR_<date>_<time>.jpg
        ok("RSR_20261115_115802.jpg".equals(Mode.captureName(2026, 11, 15, 11, 58, 2)), "taken photo name: RSR_yyyyMMdd_HHmmss.jpg");
        ok("RSR_20260102_030405.jpg".equals(Mode.captureName(2026, 1, 2, 3, 4, 5)), "taken photo name: zero-padded");
        ok("DCIM/RSR".equals(Mode.CAPTURE_FOLDER), "taken photos go to the phone's DCIM/RSR album");
        ok(Mode.PHONE_SCREEN_TIMEOUT_MS == 60_000, "phone screen turns off after 1 min without a touch");

        // build-14: punch-rush protection is for kiosk tablets only; the roll-call phone has no punches.
        ok(Mode.rushBlocks(true,  false), "TABLET during rush: office command refused (protected)");
        ok(!Mode.rushBlocks(false, false), "TABLET outside rush: command allowed");
        ok(!Mode.rushBlocks(true,  true),  "PHONE during rush: command NOT refused (no punches)");
        ok(!Mode.rushBlocks(false, true),  "PHONE outside rush: command allowed");

        // OFFICE (coordinator) tablet (owner 2026-12-05): the same app on the coordinator's tablet, replacing Fully Kiosk
        // Browser. Its saved page is the coordinator page; it may open ONLY the coordinator page, tool issuance (tools/)
        // and material issuance. Anything else (the admin menu, payroll, kiosk, Job Monitoring) sends it back to its page.
        String co = base + "/coordinator/";
        // owner 2026-12-08: switching Coordinator / Tools / Materials took 30 s (each tap loaded the page again);
        // the office tablet keeps each of the three pages open and only switches between them
        ok("tools".equals(Mode.officeFolder(base + "/tools/")) && "material-issuance".equals(Mode.officeFolder(base + "/material-issuance/?x=1"))
           && "coordinator".equals(Mode.officeFolder(co)), "office page folder: coordinator / tools / material-issuance");
        ok(Mode.officeFolder(base + "/kiosk/") == null && Mode.officeFolder("https://example.com/rsr-engineering/tools/") == null && Mode.officeFolder(null) == null,
           "not an office page: no folder");
        ok("tools".equals(Mode.officeSwitch(co, co, base + "/tools/")), "office tablet on Coordinator, tap Tools: switch to the Tools page");
        ok(Mode.officeSwitch(co, base + "/tools/", base + "/tools/?a=1") == null, "a link inside the same page: normal navigation, no switch");
        ok(Mode.officeSwitch(co, co, base + "/payroll/") == null, "a page outside the three: never a switch (the block rule handles it)");
        ok(Mode.officeSwitch(base + "/kiosk/", base + "/kiosk/", base + "/tools/") == null, "kiosk tablet: never switches (unchanged)");
        ok(Mode.officeSwitch(base + "/monitoring/index.html", base + "/monitoring/index.html", base + "/tools/") == null, "roll-call phone: never switches (unchanged)");
        // review 2026-12-08: a kept-open page that failed to load in the background, or is hours old (new page versions
        // would never arrive), is loaded fresh when it is shown again
        ok(Mode.officeReloadOnSwitch(true, 1_000L, 2_000L), "kept page failed in the background: load it again when shown");
        ok(Mode.officeReloadOnSwitch(false, 0L, 2L * 3600_000L + 1), "kept page older than 2 hours: load it again (new versions arrive)");
        ok(!Mode.officeReloadOnSwitch(false, 0L, 30L * 60_000L), "kept page 30 minutes old: just show it (fast)");
        // owner 2026-12-18 (photo 02:51): Materials failed to load with no internet and the blue "Walay internet" cover hid
        // the bottom bar, so the coordinator could not go back to Coordinator / Tools (which open offline). A failed
        // Tools / Materials page on the shown tab goes back to the Coordinator page instead.
        ok(Mode.officeErrorGoesHome(co, base + "/material-issuance/"), "office tablet, Materials failed: back to Coordinator");
        ok(Mode.officeErrorGoesHome(co, base + "/tools/index.html?x=1"), "office tablet, Tools failed: back to Coordinator");
        ok(!Mode.officeErrorGoesHome(co, co), "office tablet, the Coordinator page itself failed: the retry cover as before (no loop)");
        ok(!Mode.officeErrorGoesHome(co, null), "no address: the retry cover as before");
        ok(!Mode.officeErrorGoesHome(base + "/kiosk/", base + "/material-issuance/"), "kiosk tablet: never (unchanged)");
        ok(!Mode.officeErrorGoesHome(base + "/warehouse/", base + "/tools/"), "warehouse tablet: never (unchanged)");
        ok(!Mode.officeErrorGoesHome(co, "https://seafordprojects-bit.github.io/other-site/material-issuance/"), "another site's page: never");
        ok(Mode.isOfficeUrl(co), "coordinator page = office tablet");
        ok(Mode.isOfficeUrl(base + "/coordinator/index.html?x=1#y"), "coordinator page with index.html / query / hash = office tablet");
        ok(!Mode.isOfficeUrl(base + "/kiosk/"), "kiosk page is NOT an office tablet");
        ok(!Mode.isOfficeUrl(base + "/kiosk/?site=Mandaue"), "Mandaue kiosk is NOT an office tablet");
        ok(!Mode.isOfficeUrl(rc), "roll-call phone is NOT an office tablet");
        ok(!Mode.isOfficeUrl(base + "/tools/"), "a tablet saved on the tools page is not an office tablet (only the coordinator page switches the mode)");
        ok(!Mode.isOfficeUrl(base + "/kiosk/?x=/coordinator/"), "'/coordinator/' only in the query does not count");
        ok(!Mode.isOfficeUrl(base + "/monitoring/coordinator/x.html"), "a deeper folder named coordinator does not count");
        ok(!Mode.isOfficeUrl("https://evil.example/rsr-engineering/coordinator/"), "other site never = office");
        ok(!Mode.isOfficeUrl("https://seafordprojects-bit.github.io/coordinator/"), "no repo folder = not office");
        ok(!Mode.isOfficeUrl(null) && !Mode.isOfficeUrl(""), "no address = not office (safe default: kiosk tablet)");
        ok(!Mode.isPhoneUrl(co), "the coordinator page is not a phone page");
        ok(!Mode.officeBlocks(co, base + "/coordinator/index.html"), "office: coordinator page allowed");
        ok(!Mode.officeBlocks(co, base + "/tools/"), "office: tool issuance allowed");
        ok(!Mode.officeBlocks(co, base + "/tools/index.html?site=Carmen#borrow"), "office: tool issuance with query/hash allowed");
        ok(!Mode.officeBlocks(co, base + "/material-issuance/index.html"), "office: material issuance allowed");
        ok(Mode.officeBlocks(co, base + "/"), "office: the admin menu (Home) is blocked");
        ok(Mode.officeBlocks(co, base + "/index.html"), "office: admin page blocked");
        ok(Mode.officeBlocks(co, base + "/admin/index.html"), "office: admin page blocked (admin/)");
        ok(Mode.officeBlocks(co, base + "/payroll/index.html"), "office: payroll blocked");
        ok(Mode.officeBlocks(co, base + "/kiosk/"), "office: kiosk page blocked");
        ok(Mode.officeBlocks(co, base + "/monitoring/roll-call.html?site=Carmen"), "office: Job Monitoring blocked (not asked for)");
        ok(Mode.officeBlocks(co, base + "/purchasing/index.html"), "office: purchasing blocked (not asked for)");
        ok(Mode.officeBlocks(co, base + "/tools-admin/index.html"), "office: a folder that only starts like an allowed one is blocked");
        ok(Mode.officeBlocks(co, base + "/payroll/?next=/tools/"), "office: an allowed folder only in the query does not count");
        ok(Mode.officeBlocks(co, base + "/x/tools/index.html"), "office: an allowed folder deeper in the path does not count");
        ok(Mode.officeBlocks(co, "https://seafordprojects-bit.github.io/rsr-utg/tools/"), "office: the same folder name in ANOTHER RSR site is blocked");
        ok(Mode.officeBlocks(co, "https://seafordprojects-bit.github.io/rsr-utg/"), "office: another RSR site is blocked");
        ok(!Mode.officeBlocks(co, null), "no target = not blocked here (host check handles it)");
        ok(!Mode.officeBlocks(base + "/kiosk/", base + "/index.html"), "KIOSK TABLET: nothing extra is blocked (unchanged)");
        ok(!Mode.officeBlocks(base + "/kiosk/", base + "/payroll/index.html"), "KIOSK TABLET: unchanged");
        ok(!Mode.officeBlocks(rc, base + "/index.html"), "roll-call phone: the office rule does not apply (its own rule does)");
        ok(Mode.phoneBlocks(rc, base + "/coordinator/index.html") && !Mode.phoneBlocks(co, base + "/tools/"), "phone rule unchanged; it never applies to the office tablet");
        // review 2026-12-05: an address typed without the last "/" must not quietly switch office mode off
        ok(Mode.tidyUrl(base + "/coordinator").equals(base + "/coordinator/"), "Save: '/coordinator' gets its last '/'");
        ok(Mode.tidyUrl(" " + base + "/coordinator?x=1#y ").equals(base + "/coordinator/?x=1#y"), "Save: the '/' goes before ?query and #hash");
        ok(Mode.isOfficeUrl(Mode.tidyUrl(base + "/coordinator")), "Save: typed without '/', still an office tablet");
        ok(Mode.tidyUrl(co).equals(co) && Mode.tidyUrl(base + "/kiosk/?site=Mandaue").equals(base + "/kiosk/?site=Mandaue"), "Save: a correct address is left alone (kiosk unchanged)");
        ok(Mode.tidyUrl(base + "/monitoring/roll-call.html?site=Carmen").equals(base + "/monitoring/roll-call.html?site=Carmen"), "Save: a file name (roll-call.html) is left alone");
        ok(Mode.tidyUrl(base + "/kiosk").equals(base + "/kiosk/"), "Save: '/kiosk' also gets its '/' (same page GitHub redirects to)");
        ok(Mode.tidyUrl("https://seafordprojects-bit.github.io").equals("https://seafordprojects-bit.github.io") && Mode.tidyUrl(null) == null, "Save: host only / nothing: left alone");
        // review 2026-12-05: the screen never dims to black under a coordinator in the middle of a form
        // owner 2026-12-07 07:20: the coordinator tablet goes dark when nobody uses it; a tap on the screen turns it on
        ok(Mode.dimsWhenIdle(true) && Mode.dimsWhenIdle(false), "idle dark screen: kiosk tablet yes (unchanged), office tablet yes");
        ok(Mode.idleDarkMs(false, 315_000L) == 315_000L, "kiosk tablet: dark after the same time as before (unchanged)");
        ok(Mode.idleDarkMs(true, 315_000L) == 120_000L, "office tablet: dark after 2 minutes without a touch");
        ok(Mode.wakeTapSwallowed(true, true), "office tablet, dark: the tap that lights the screen does NOT press the button under it");
        ok(!Mode.wakeTapSwallowed(true, false), "office tablet, lit: taps work normally");
        ok(!Mode.wakeTapSwallowed(false, true), "kiosk tablet, dark: unchanged (the kiosk page covers itself in black and handles the tap)");
        // no punches on the office tablet either: office commands are not refused for "punch rush time"
        ok(Mode.noPunches(false, true) && Mode.noPunches(true, false) && !Mode.noPunches(false, false), "no punches = roll-call phone or office tablet; a kiosk tablet has punches");
        ok(!Mode.rushBlocks(true, Mode.noPunches(false, true)), "OFFICE TABLET during rush: command NOT refused");
        ok(Mode.rushBlocks(true, Mode.noPunches(false, false)), "KIOSK TABLET during rush: still refused (protected)");
        // the lock itself is the kiosk tablet's: only the RSR app, no Home button, no camera app
        ok(Mode.lockPackages("ph.rsr.kiosk", false, media).length == 1 && !Mode.phoneHomeButton(false), "office tablet: locked to the RSR app like a kiosk tablet");

        // Main warehouse tablet (owner 2026-12-09): fully off 3 min after the last touch, any hour
        String wh = base + "/warehouse/";
        ok(Mode.isWarehouseUrl(wh), "warehouse page = warehouse tablet");
        ok(Mode.isWarehouseUrl(base + "/warehouse/index.html?x=1"), "warehouse index with a query = warehouse tablet");
        ok(!Mode.isWarehouseUrl(base + "/kiosk/"), "kiosk = not warehouse");
        ok(!Mode.isWarehouseUrl(base + "/material-issuance/"), "yard material issuance = not warehouse");
        ok(!Mode.isWarehouseUrl(base + "/kiosk/?p=/warehouse/"), "'/warehouse/' only in the query does not count");
        ok(!Mode.isWarehouseUrl("https://evil.example/rsr-engineering/warehouse/"), "other site never = warehouse");
        ok(!Mode.isWarehouseUrl(null), "no address = not warehouse");
        ok(Mode.idleOffMin(Mode.fullyOffMin(wh), true, false, 2, 15) == 5, "warehouse, daytime: off after 5 min (owner 2026-12-10)");
        ok(Mode.idleOffMin(Mode.fullyOffMin(wh), true, true, 2, 15) == 5, "warehouse, evening: 5 min (not the kiosk's 15)");
        ok(Mode.idleOffMin(Mode.fullyOffMin(wh), false, false, 2, 15) == 2, "warehouse, outside the schedule: the shorter night 2 min");
        ok(Mode.idleOffMin(0, true, false, 2, 15) == -1, "kiosk, daytime: never off (unchanged)");
        ok(Mode.idleOffMin(0, true, true, 2, 15) == 15, "kiosk, evening: 15 min (unchanged)");
        ok(Mode.idleOffMin(0, false, false, 2, 15) == 2, "kiosk, night: 2 min (unchanged)");
        ok(Mode.fullyOffMin(base + "/kiosk/") == 0, "kiosk tablet: not a fully-off tablet");
        // owner 2026-12-10: the warehouse tablet wakes quietly at 00:30 every night (backup check-in during a power cut)
        ok("00:30".equals(Mode.nightCheckAt(wh)), "warehouse: night check at 00:30");
        ok(Mode.nightCheckAt(base + "/kiosk/") == null, "kiosk tablet: no night check (unchanged)");
        ok("00:30".equals(Mode.nightCheckAt(base + "/coordinator/")), "office (coordinator) tablet: night check at 00:30 too (owner 2026-12-10)");
        ok(Mode.nightCheckAt(null) == null, "no address: no night check");
        ok(Mode.wakeTapSwallowed(Mode.isWarehouseUrl(wh), true), "warehouse, dimmed: the tap that lights the screen does NOT press the button under it");
        ok(Mode.fullyOffMin(base + "/coordinator/") == 3, "office (coordinator) tablet: still 3 min");
        ok(Mode.idleOffMin(Mode.fullyOffMin(base + "/coordinator/"), true, false, 2, 15) == 3, "office, daytime: off after 3 min (unchanged)");

        // Office (coordinator) tablet (owner 2026-12-10, mounted in the yard): same as the warehouse tablet - fully off
        // when idle on the charger, woken by double tap / side button, report wake-ups never light it
        ok(Mode.fullyOffWhenIdle(base + "/coordinator/"), "coordinator tablet: screen fully off when idle");
        // owner 2026-12-10: a 5-minute status / update wake at 12:30 every day, for the fully-off tablets only
        ok(Mode.middayWake(base + "/coordinator/", false) && Mode.middayWake(wh, false), "office and warehouse tablets: daily 12:30 wake");
        ok(!Mode.middayWake(base + "/kiosk/", false), "kiosk tablet: never (12:30 is the lunch punch time)");
        ok(!Mode.middayWake(base + "/monitoring/roll-call.html", true), "roll-call phone: never (battery)");
        ok(Mode.MIDDAY_WAKE_AT.equals("12:30") && Mode.MIDDAY_WAKE_MS == 5 * 60_000L, "at 12:30, for 5 minutes");
        // owner 2026-12-10: fully off ON BATTERY too (power cut / brownout), not only on the charger
        ok(Mode.offMinNow(base + "/coordinator/", false) == 3, "office tablet on battery: fully off after 3 min too");
        ok(Mode.offMinNow(wh, false) == 5, "warehouse tablet on battery: fully off after 5 min too");
        ok(Mode.offMinNow(base + "/coordinator/", true) == 3 && Mode.offMinNow(wh, true) == 5, "on the charger: unchanged (3 / 5 min)");
        ok(Mode.offMinNow(base + "/kiosk/", false) == 0 && Mode.offMinNow(base + "/kiosk/", true) == 0, "kiosk tablet: never fully off by day, plugged or not");
        ok(Mode.fullyOffWhenIdle(wh), "warehouse tablet: still fully off when idle");
        ok(!Mode.fullyOffWhenIdle(base + "/kiosk/"), "kiosk tablet: unchanged (page goes black, screen stays on by day)");
        ok(!Mode.fullyOffWhenIdle(base + "/monitoring/roll-call.html"), "roll-call phone: unchanged");
        ok(!Mode.fullyOffWhenIdle(base + "/tools/"), "a saved Tools address is not an office tablet");
        ok(!Mode.fullyOffWhenIdle(null), "no address: unchanged");
        System.out.println(passes + " passed, " + fails + " failed");
        if (fails > 0) System.exit(1);
    }
}
