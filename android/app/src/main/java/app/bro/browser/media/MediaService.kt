package app.bro.browser.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.IBinder
import androidx.compose.runtime.snapshotFlow
import app.bro.browser.MainActivity
import app.bro.browser.R
import app.bro.browser.browser.Browser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/** Keeps a page's sound (or an article being read) going while Bro is off screen, with buttons in the shade, on the lock screen and on headphones. */
class MediaService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var session: MediaSession? = null
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val b = Browser.running
        val now = b?.playing
        when (intent?.action) {
            PLAY -> now?.controls?.play()
            PAUSE -> now?.controls?.pause()
            BACK -> now?.controls?.step(-1)
            NEXT -> now?.controls?.step(1)
            STOP -> { now?.controls?.pause(); b?.backgroundEnded() }
        }
        val s = session ?: MediaSession(this, "Bro").also { it.setCallback(callback); it.isActive = true; session = it }
        startForeground(ID, build(now, s), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        if (b == null || now == null || !b.inBackground) { finish(); return START_NOT_STICKY }
        if (!running) {
            running = true
            scope.launch {
                snapshotFlow { b.playing to b.inBackground }.collectLatest { (p, background) ->
                    if (p == null || !background) return@collectLatest finish()
                    getSystemService(NotificationManager::class.java).notify(ID, build(p, s))
                    if (!p.on) { delay(PAUSED_FOR); b.backgroundEnded() } // forgotten: let the page rest
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun finish() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        scope.cancel()
        session?.release()
        session = null
    }

    private val callback = object : MediaSession.Callback() {
        private val c get() = Browser.running?.playing?.controls
        override fun onPlay() { c?.play() }
        override fun onPause() { c?.pause() }
        override fun onStop() { c?.pause(); Browser.running?.backgroundEnded() }
        override fun onSkipToNext() { c?.step(1) }
        override fun onSkipToPrevious() { c?.step(-1) }
        override fun onFastForward() { c?.step(1) }
        override fun onRewind() { c?.step(-1) }
        override fun onSeekTo(pos: Long) { c?.seek(pos) }
    }

    private fun build(p: Playing?, s: MediaSession): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Playing in the background", NotificationManager.IMPORTANCE_LOW))
        val title = if (p == null) "Bro" else if (p.private) "Private tab" else p.title // what a private tab plays is nobody's business
        val by = if (p == null || p.private) null else p.by
        s.setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, title).putString(MediaMetadata.METADATA_KEY_ARTIST, by).apply { if (p != null && p.dur > 0) putLong(MediaMetadata.METADATA_KEY_DURATION, p.dur) }.build())
        val steps = if (p?.spoken == true) PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS else PlaybackState.ACTION_FAST_FORWARD or PlaybackState.ACTION_REWIND
        s.setPlaybackState(
            PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or steps or if ((p?.dur ?: 0) > 0) PlaybackState.ACTION_SEEK_TO else 0)
                .setState(if (p?.on == true) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, p?.pos ?: 0, if (p?.on == true) 1f else 0f, p?.at ?: 0).build(),
        )
        fun button(action: String, icon: Int, label: String) = Notification.Action.Builder(Icon.createWithResource(this, icon), label, PendingIntent.getService(this, 0, Intent(this, MediaService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)).build()
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_play).setContentTitle(title).setContentText(by)
            .setContentIntent(PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).setAction(MainActivity.SHOW_PLAYING), PendingIntent.FLAG_IMMUTABLE))
            .setDeleteIntent(PendingIntent.getService(this, 0, Intent(this, MediaService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE))
            .addAction(button(BACK, R.drawable.ic_back, "Back"))
            .addAction(if (p?.on == true) button(PAUSE, R.drawable.ic_pause, "Pause") else button(PLAY, R.drawable.ic_play, "Play"))
            .addAction(button(NEXT, R.drawable.ic_forward, "Forward"))
            .addAction(button(STOP, R.drawable.ic_stop, "Stop"))
            .setStyle(Notification.MediaStyle().setMediaSession(s.sessionToken).setShowActionsInCompactView(0, 1, 2))
            .setVisibility(if (p?.private == true) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC)
            .setOngoing(p?.on == true).setOnlyAlertOnce(true).build()
    }

    companion object {
        private const val ID = 2
        private const val CHANNEL = "playing"
        private const val PAUSED_FOR = 10 * 60_000L
        private const val PLAY = "app.bro.browser.PLAY"
        private const val PAUSE = "app.bro.browser.PAUSE_MEDIA"
        private const val BACK = "app.bro.browser.BACK"
        private const val NEXT = "app.bro.browser.NEXT"
        private const val STOP = "app.bro.browser.STOP"
        private var running = false

        /** Called while Bro is still on screen (Android refuses later). */
        fun start(b: Browser) = runCatching { b.app.startForegroundService(Intent(b.app, MediaService::class.java)) }.isSuccess
    }
}
