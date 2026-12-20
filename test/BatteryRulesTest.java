package ph.rsr.kiosk;

/**
 * Plain-Java test of which tablets may report "battery life %" (owner 2026-12-20).
 * The Galaxy Tab A9 kiosks (SM-X115) both settled on exactly 2712 mAh (53% of 5100) and the warehouse Tab A9+ (SM-X216N)
 * on exactly 5000 mAh, whatever their charge cycles: their charge counter is not a real capacity reading.
 */
public class BatteryRulesTest {
    static int pass, fail;
    static void ok(boolean c, String m) { if (c) pass++; else { fail++; System.out.println("FAIL " + m); } }

    public static void main(String[] a) {
        ok(!BatteryRules.counterTrusted("SM-X115"), "Tab A9 LTE (Carmen / Mandaue kiosk): not trusted");
        ok(!BatteryRules.counterTrusted("SM-X110"), "Tab A9 Wi-Fi: not trusted");
        ok(!BatteryRules.counterTrusted("SM-X117"), "Tab A9 other: not trusted");
        ok(!BatteryRules.counterTrusted("SM-X216N"), "Tab A9+ 5G (warehouse): not trusted");
        ok(!BatteryRules.counterTrusted("SM-X210"), "Tab A9+ Wi-Fi: not trusted");
        ok(!BatteryRules.counterTrusted("sm-x115"), "lower case model name: not trusted");
        ok(BatteryRules.counterTrusted("SM-X205"), "Tab A8 (coordinator tablet): trusted");
        ok(BatteryRules.counterTrusted("moto g power - 2025"), "roll-call phone: trusted");
        ok(BatteryRules.counterTrusted(null), "unknown model: trusted (same as before)");
        ok(BatteryRules.counterTrusted(""), "empty model: trusted (same as before)");
        System.out.println("BatteryRulesTest: " + pass + " passed, " + fail + " failed");
        if (fail > 0) System.exit(1);
    }
}
