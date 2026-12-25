package app.bro.browser.downloads

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Application
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import app.bro.browser.browser.Browser

/** Wakes Bro when a download is due, or the download hours begin or end. */
class Alarms : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        // Android may not let a restart or a new clock start downloads, but it does let an alarm.
        if (i.action == DUE) Browser.get(c.applicationContext as Application).downloads.onAlarm()
        else if (saved(c) > 0) set(c, System.currentTimeMillis() + 5_000)
    }

    companion object {
        private const val DUE = "app.bro.browser.DUE"
        private fun store(c: Context) = c.getSharedPreferences("alarms", Context.MODE_PRIVATE)
        private fun saved(c: Context) = store(c).getLong("next", 0)

        /** One alarm at `at`, instead of any before; 0 = none. */
        @SuppressLint("ScheduleExactAlarm") // checked just below
        fun set(c: Context, at: Long) {
            store(c).edit().putLong("next", at).apply()
            val am = c.getSystemService(AlarmManager::class.java)
            val i = PendingIntent.getBroadcast(c, 0, Intent(c, Alarms::class.java).setAction(DUE), PendingIntent.FLAG_IMMUTABLE)
            when {
                at <= 0 -> am.cancel(i)
                Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms() -> am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, i)
                else -> am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, i)
            }
        }
    }
}
