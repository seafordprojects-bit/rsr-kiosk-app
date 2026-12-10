package ph.rsr.kiosk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After a restart or an app update: open the kiosk again. (As HOME app it usually opens anyway.) */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String a = i.getAction();
        Core core = Core.get(c);
        if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) {
            core.reportEvent("updated to build " + Updater.currentVersion(c));
        } else {
            core.reportEvent("tablet restarted");
            PowerLog.add(c, "boot", -1);   // power log: the tablet started again (after a restart or an empty battery)
            // A restart always ends maintenance: the tablet comes back locked.
            new Prefs(c).setMaintenanceUntil(0);
            core.applyAwake();   // the app may have started first and taken the maintenance screen lock
        }
        Policy.applyKioskPolicies(c);
        KeepAlive.start(c);
        core.scheduleNextAlarm();
        core.scheduleReportAlarm();
        core.scheduleUpdateAlarm();
        core.scheduleMiddayAlarm();
        core.scheduleNightCheck();
        core.afterBoot();   // holiday sleep: keep sleeping if it was (its alarms are gone after a restart)
        core.bringToFront();
    }
}
