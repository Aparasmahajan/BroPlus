package app.bro.browser.downloads

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import app.bro.browser.MainActivity
import app.bro.browser.R
import app.bro.browser.browser.Browser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Keeps downloads and offline saves going while Bro is in the background, with a progress notification. */
class TransferService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var awake: PowerManager.WakeLock? = null
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val b = Browser.get(application)
        if (intent?.action == PAUSE) {
            b.downloads.pauseAll(waiting = false)
            b.offline.pauseAll()
        }
        startForeground(ID, build(b), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (!running) {
            running = true
            // The screen may be off all night: keep the processor going while there's work.
            awake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bro:downloads").apply { acquire(6 * 3600_000L) }
            scope.launch {
                while (busy(b)) {
                    getSystemService(NotificationManager::class.java).notify(ID, build(b))
                    delay(1000)
                }
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    /** Android 15+ limits this kind of service to six hours a day: pause, to carry on next time. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Browser.running?.run { downloads.pauseAll(waiting = false); offline.pauseAll() }
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        awake?.takeIf { it.isHeld }?.release()
        scope.cancel()
    }

    private fun busy(b: Browser) = b.downloads.active.isNotEmpty() || b.offline.active.isNotEmpty()

    private fun build(b: Browser): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW))
        val d = b.downloads.active
        val o = b.offline.active
        val total = d.filter { it.total > 0 }.sumOf { it.total }
        val got = d.filter { it.total > 0 }.sumOf { it.received }
        val hidden = d.any { it.private }
        val title = when {
            d.size + o.size > 1 -> "${d.size + o.size} downloads"
            hidden -> "Downloading" // a private tab's file name stays off the lock screen
            d.isNotEmpty() -> d[0].name
            o.isNotEmpty() -> o[0].title
            else -> "Finishing"
        }
        val percent = if (total > 0) (got * 100 / total).toInt() else o.firstOrNull()?.progress?.toInt() ?: -1
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).setAction(MainActivity.SHOW_DOWNLOADS), PendingIntent.FLAG_IMMUTABLE)
        val pause = PendingIntent.getService(this, 1, Intent(this, TransferService::class.java).setAction(PAUSE), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_download).setContentTitle(title)
            .setContentText(if (d.isEmpty() && o.isNotEmpty()) o[0].stage else if (percent >= 0) "$percent%" else null)
            .setProgress(100, percent.coerceAtLeast(0), percent < 0)
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(open).setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(Notification.Action.Builder(null, "Pause", pause).build())
            .build()
    }

    companion object {
        private const val ID = 1
        private const val CHANNEL = "transfers"
        private const val PAUSE = "app.bro.browser.PAUSE"
        private var running = false

        fun ensure(b: Browser) {
            if (running) return
            // Refused if Bro is in the background; the transfer still runs while the process lives.
            runCatching { b.app.startForegroundService(Intent(b.app, TransferService::class.java)) }
        }
    }
}
