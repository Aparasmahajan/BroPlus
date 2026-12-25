package app.bro.browser.offline

import app.bro.browser.browser.Browser
import app.bro.browser.browser.Tab
import app.bro.browser.browser.WebProfiles
import app.bro.browser.data.JsonStore
import app.bro.browser.data.isWeb
import app.bro.browser.downloads.TransferService
import app.bro.browser.web.hostOf
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File
import java.util.UUID

enum class OfflineWhat(val label: String) { PageAndVideo("Page and video"), Video("Video only"), Page("Page only"), Playlist("Whole playlist or course") }
enum class OfflineStatus { Queued, Working, Paused, Completed, Failed }

@Serializable
data class OfflineItem(
    val id: String, val title: String, val pageUrl: String, val what: OfflineWhat, val folder: String,
    val status: OfflineStatus = OfflineStatus.Queued, val stage: String = "", val progress: Float = -1f, val error: String? = null,
    val streams: List<String> = emptyList(), val hasPage: Boolean = false, val videos: List<String> = emptyList(),
    val started: Long = System.currentTimeMillis(), val private: Boolean = false, val profileId: String = "default", val userAgent: String? = null,
)

/**
 * "Save for offline": a page snapshot plus its video, found by yt-dlp on the page's address, else
 * from the streams the page itself played. One save at a time; paused or interrupted ones carry
 * on from the part files.
 */
class OfflineManager(private val b: Browser) {
    private val root = File(b.app.getExternalFilesDir(null) ?: b.app.filesDir, "Offline")
    private val store = JsonStore(File(b.stores.dir, "offline.json"), ListSerializer(OfflineItem.serializer()), emptyList())
    private val state = MutableStateFlow(store.value)
    val list: StateFlow<List<OfflineItem>> get() = state
    private var job: Job? = null
    private var current: String? = null
    private var toolsReady = false

    val active: List<OfflineItem> get() = state.value.filter { it.status == OfflineStatus.Queued || it.status == OfflineStatus.Working }

    fun init() {
        change { l -> l.map { if (it.status == OfflineStatus.Working) it.copy(status = OfflineStatus.Queued) else it } }
        next()
    }

    private fun change(fn: (List<OfflineItem>) -> List<OfflineItem>) {
        state.value = fn(state.value)
        store.set(state.value.filter { !it.private })
    }
    private fun edit(id: String, fn: (OfflineItem) -> OfflineItem) = change { l -> l.map { if (it.id == id) fn(it) else it } }
    private fun get(id: String) = state.value.find { it.id == id }
    fun folder(i: OfflineItem) = File(root, i.folder)

    fun save(tab: Tab, what: OfflineWhat) {
        val web = tab.view?.web
        if (web == null || !isWeb(tab.url)) return b.say("Open a page first.")
        val id = UUID.randomUUID().toString()
        val item = OfflineItem(
            id, tab.title.ifBlank { hostOf(tab.url) }, tab.url, what, id.take(8), streams = tab.media.sortedByDescending { rank(it) }.take(6),
            private = tab.private, profileId = tab.profileId, userAgent = web.settings.userAgentString,
        )
        val dir = folder(item)
        dir.mkdirs()
        change { listOf(item) + it }
        b.say("Saving for offline")
        if (what == OfflineWhat.Page || what == OfflineWhat.PageAndVideo) {
            web.saveWebArchive(File(dir, "page.mht").path, false) { path ->
                edit(id) { it.copy(hasPage = path != null, status = if (what == OfflineWhat.Page) (if (path != null) OfflineStatus.Completed else OfflineStatus.Failed) else it.status, error = if (path == null && what == OfflineWhat.Page) "The page couldn’t be saved" else null) }
                if (what == OfflineWhat.Page && path != null) b.say("Page saved for offline")
            }
        }
        if (what == OfflineWhat.Page) edit(id) { it.copy(status = OfflineStatus.Working, stage = "Saving the page") } else next()
    }

    private fun rank(u: String) = when { u.contains(".m3u8") -> 2; u.contains(".mpd") -> 1; else -> 0 }

    fun pause(id: String) {
        edit(id) { it.copy(status = OfflineStatus.Paused, stage = "Paused") }
        if (current == id) kill(id)
    }
    fun pauseAll() = active.forEach { pause(it.id) }
    fun resume(id: String) { edit(id) { it.copy(status = OfflineStatus.Queued, error = null, stage = "") }; next() }

    /** Forget a save and delete its files. */
    fun delete(id: String) {
        val i = get(id) ?: return
        change { l -> l.filter { it.id != id } }
        if (current == id) kill(id)
        b.scope.launch(Dispatchers.IO) { folder(i).deleteRecursively() }
    }

    private fun kill(id: String) = b.scope.launch(Dispatchers.IO) { runCatching { YoutubeDL.getInstance().destroyProcessById(id) } }

    private fun next() {
        if (job?.isActive == true) return
        val i = state.value.filter { it.status == OfflineStatus.Queued }.minByOrNull { it.started } ?: return
        TransferService.ensure(b)
        current = i.id
        edit(i.id) { it.copy(status = OfflineStatus.Working, stage = "Looking for the video", progress = -1f, error = null) }
        job = b.scope.launch {
            val r = runCatching { video(i) }
            current = null
            val now = get(i.id)
            if (now?.status == OfflineStatus.Working) {
                val videos = files(i)
                edit(i.id) {
                    if (videos.isNotEmpty()) it.copy(status = OfflineStatus.Completed, videos = videos, progress = 100f, stage = "", error = r.exceptionOrNull()?.let { "Some videos couldn’t be saved" })
                    else it.copy(status = OfflineStatus.Failed, error = explain(r.exceptionOrNull()), stage = "")
                }
                b.say(if (videos.isNotEmpty()) "“${now.title}” is ready for offline" else "Couldn’t save the video")
            } else if (now == null) withContext(Dispatchers.IO) { folder(i).deleteRecursively() }
        }.also { j -> j.invokeOnCompletion { Browser.main.post { if (job === j) job = null; next() } } }
    }

    private fun files(i: OfflineItem) = folder(i).listFiles().orEmpty().filter { it.extension in setOf("mp4", "webm", "mkv", "m4a", "mp3", "opus") && !it.name.contains(".part") && !Regex("\\.f\\d+\\.").containsMatchIn(it.name) }.map { it.name }.sorted()

    fun subtitles(i: OfflineItem, video: String) = folder(i).listFiles().orEmpty().filter { it.extension == "vtt" && it.name.startsWith(video.substringBeforeLast('.')) }

    private suspend fun tools(id: String) = withContext(Dispatchers.IO) {
        if (toolsReady) return@withContext
        stage(id, "Getting the video tools ready")
        YoutubeDL.getInstance().init(b.app)
        FFmpeg.getInstance().init(b.app)
        toolsReady = true
        val stamp = File(b.app.filesDir, "ytdlp-checked")
        // Sites change all the time and yt-dlp with them: look for a new one every few days.
        if (System.currentTimeMillis() - stamp.lastModified() > 3 * 86_400_000L) {
            stage(id, "Updating the video tools")
            runCatching { YoutubeDL.getInstance().updateYoutubeDL(b.app, YoutubeDL.UpdateChannel.STABLE); stamp.writeText("") ; stamp.setLastModified(System.currentTimeMillis()) }
        }
    }

    private fun stage(id: String, text: String, progress: Float = -1f) = Browser.main.post { edit(id) { if (it.status == OfflineStatus.Working) it.copy(stage = text, progress = progress) else it } }

    private suspend fun video(i: OfflineItem) {
        tools(i.id)
        val first = runCatching { ytdlp(i, i.pageUrl, false) }
        if (first.isSuccess && files(i).isNotEmpty() || get(i.id)?.status != OfflineStatus.Working) return
        // Not a site yt-dlp knows: the streams the page played.
        var last = first.exceptionOrNull()
        for (s in i.streams) {
            if (get(i.id)?.status != OfflineStatus.Working) return
            stage(i.id, "Trying the stream the page played")
            last = runCatching { ytdlp(i, s, true) }.exceptionOrNull()
            if (files(i).isNotEmpty()) return
        }
        throw last ?: Exception("No video found on this page")
    }

    private suspend fun ytdlp(i: OfflineItem, url: String, stream: Boolean) {
        val p = b.prefs
        val dir = folder(i)
        val jar = cookieFile(i, url)
        val playlist = i.what == OfflineWhat.Playlist
        val r = YoutubeDLRequest(url).apply {
            addOption("--continue")
            addOption("--no-mtime")
            addOption("--newline")
            addOption("--restrict-filenames")
            addOption("--retries", "10")
            addOption("--fragment-retries", "10")
            // yt-dlp counts its limit per connection, so with one there's just one.
            if (p.downloadSpeedLimit > 0) addOption("--limit-rate", p.downloadSpeedLimit.toString()) else addOption("-N", "4")
            if (playlist) { addOption("--yes-playlist"); addOption("--ignore-errors") } else { addOption("--no-playlist"); addOption("--playlist-items", "1") }
            addOption("-o", File(dir, if (playlist) "%(playlist_index)03d %(title).80B.%(ext)s" else "%(title).80B.%(ext)s").path)
            when (p.videoQuality) {
                -1 -> { addOption("-f", "ba[ext=m4a]/ba/b"); addOption("-x"); addOption("--audio-format", "m4a") }
                0 -> { addOption("-f", "bv*+ba/b"); addOption("--merge-output-format", "mp4/mkv") }
                else -> { val h = p.videoQuality; addOption("-f", "bv*[height<=$h][vcodec^=avc]+ba[ext=m4a]/bv*[height<=$h]+ba/b[height<=$h]/bv*+ba/b"); addOption("--merge-output-format", "mp4/mkv") }
            }
            if (p.videoSubtitles && p.videoQuality != -1 && !stream) { addOption("--write-subs"); addOption("--write-auto-subs"); addOption("--sub-langs", "en,en-US,en-GB,en-orig"); addOption("--convert-subs", "vtt") }
            i.userAgent?.let { if (stream) addOption("--user-agent", it) }
            if (stream) { addOption("--use-extractors", "generic"); addOption("--referer", i.pageUrl) }
            jar?.let { addOption("--cookies", it.path) }
        }
        var n = 0
        try {
            withContext(Dispatchers.IO) {
                YoutubeDL.getInstance().execute(r, i.id) { progress, eta, line ->
                    if (line.contains("Destination:") && !line.contains(".vtt")) n++
                    val text = when {
                        line.contains("[Merger]") || line.contains("[ExtractAudio]") -> "Putting the video together"
                        progress > 0 -> (if (playlist) "Item $n · " else "") + "${progress.toInt()}%" + if (eta > 0) " · ${if (eta < 60) "$eta s" else "${eta / 60} min"} left" else ""
                        else -> null
                    }
                    if (text != null) stage(i.id, text, progress)
                }
            }
        } finally {
            jar?.delete()
        }
    }

    /** The tab's sign-in for this site, in the format yt-dlp reads; deleted straight after. */
    private suspend fun cookieFile(i: OfflineItem, url: String): File? {
        val done = CompletableDeferred<String?>()
        Browser.main.post { done.complete(runCatching { WebProfiles.cookies(i.private, i.profileId).getCookie(url) }.getOrNull()) }
        val cookies = done.await()?.takeIf { it.isNotBlank() } ?: return null
        val domain = "." + app.bro.browser.web.siteOf(hostOf(url))
        val secure = if (url.startsWith("https")) "TRUE" else "FALSE"
        return withContext(Dispatchers.IO) {
            File.createTempFile("jar", ".txt", b.app.cacheDir).apply {
                writeText("# Netscape HTTP Cookie File\n" + cookies.split("; ").filter { it.contains('=') }.joinToString("\n") { "$domain\tTRUE\t/\t$secure\t0\t${it.substringBefore('=')}\t${it.substringAfter('=')}" } + "\n")
            }
        }
    }

    private fun explain(e: Throwable?): String {
        val m = e?.message.orEmpty()
        return when {
            m.contains("DRM", true) -> "This video is copy-protected (DRM), so it can’t be saved."
            m.contains("Sign in", true) || m.contains("login", true) -> "The site wants you to sign in first."
            m.contains("Unsupported URL") || m.contains("No video", true) -> "No video found on this page."
            m.contains("resolve host", true) || m.contains("Network is unreachable", true) || m.contains("timed out", true) -> "The connection was lost."
            m.contains("403") -> "The site refused the download."
            else -> m.lineSequence().lastOrNull { it.contains("ERROR") }?.substringAfter("ERROR:")?.trim()?.take(200) ?: "The video couldn’t be saved."
        }
    }

    fun flush() = store.flush()
}
