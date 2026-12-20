package ph.rsr.kiosk;

import java.util.Locale;

/**
 * Owner 2026-12-20: the "battery worn out (holds 53% of new) - replace it" warning on the Carmen kiosk was false.
 * Both Galaxy Tab A9 kiosks (SM-X115) settled on exactly 2712 mAh and the warehouse Tab A9+ (SM-X216N) on exactly
 * 5000 mAh, whatever their charge cycles, while Android itself says the battery is "good". On these tablets the charge
 * counter is not a real capacity reading, so they no longer report one (no "battery life %" for them).
 *
 * Plain Java (tested by test/BatteryRulesTest.java).
 */
final class BatteryRules {
    private BatteryRules() { }

    /** False for tablets whose charge counter cannot be used to work out the battery life (Galaxy Tab A9 / A9+). */
    static boolean counterTrusted(String model) {
        String m = model == null ? "" : model.toUpperCase(Locale.US);
        return !(m.startsWith("SM-X11") || m.startsWith("SM-X21"));
    }
}
