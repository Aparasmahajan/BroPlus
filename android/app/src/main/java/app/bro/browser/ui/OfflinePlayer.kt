package app.bro.browser.ui

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.offline.OfflineItem
import java.io.File

/** Plays a saved video: speed and subtitles in its settings, and it remembers where you stopped. */
@OptIn(UnstableApi::class)
@Composable
fun OfflinePlayer(b: Browser, act: MainActivity, item: OfflineItem, first: String, close: () -> Unit) {
    val spots = remember { act.getSharedPreferences("offline-spots", 0) }
    val player = remember {
        ExoPlayer.Builder(act).build().apply {
            setAudioAttributes(androidx.media3.common.AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            setHandleAudioBecomingNoisy(true)
            setMediaItems(item.videos.map { v ->
                MediaItem.Builder().setMediaId("${item.id}/$v").setUri(Uri.fromFile(File(b.offline.folder(item), v)))
                    .setSubtitleConfigurations(b.offline.subtitles(item, v).map { MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(it)).setMimeType(MimeTypes.TEXT_VTT).setLanguage("en").setLabel(it.name.removeSuffix(".vtt").substringAfterLast('.')).build() })
                    .build()
            })
            seekTo(maxOf(0, item.videos.indexOf(first)), spots.getLong("${item.id}/$first", 0))
            prepare()
            play()
        }
    }
    val remember = { player.currentMediaItem?.let { m -> val done = player.duration > 0 && player.currentPosition > player.duration - 10_000; if (!item.private) spots.edit().putLong(m.mediaId, if (done) 0 else player.currentPosition).apply() } }
    BackHandler(onBack = close)
    DisposableEffect(Unit) {
        act.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose {
            remember()
            player.release()
            act.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }
    LaunchedEffect(b.foreground) { while (true) { kotlinx.coroutines.delay(5000); remember() } }
    Box(Modifier.fillMaxSize().background(Color.Black).pointerInput(Unit) { }.windowInsetsPadding(WindowInsets.safeDrawing)) {
        AndroidView({ c -> PlayerView(c).apply { this.player = player; setShowSubtitleButton(true); keepScreenOn = true } }, Modifier.fillMaxSize(), onRelease = { it.player = null })
        IconButton(close) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Color.White) }
    }
}
