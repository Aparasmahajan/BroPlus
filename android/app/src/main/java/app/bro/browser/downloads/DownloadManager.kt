package app.bro.browser.downloads

import android.content.ContentValues
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import app.bro.browser.browser.Browser
import app.bro.browser.data.JsonStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

data class DownloadRequest(
    val url: String, val mime: String? = null, val disposition: String? = null, val name: String? = null, val size: Long = -1,
    val referer: String? = null, val cookies: String? = null, val userAgent: String? = null, val private: Boolean = false, val profileId: String = "default",
)

enum class DownloadStatus { Queued, Downloading, Paused, Waiting, Completed, Failed }

/** One piece of a file: bytes from..to (to = -1: until the end), `pos` = next byte wanted. */
@Serializable data class Piece(val from: Long, val to: Long, val pos: Long)

@Serializable
data class Download(
    val id: String, val url: String, val name: String, val mime: String, val uri: String,
    val total: Long = -1, val received: Long = 0, val status: DownloadStatus = DownloadStatus.Queued, val error: String? = null,
    val pieces: List<Piece> = emptyList(), val etag: String? = null, val resumable: Boolean = false,
    val referer: String? = null, val userAgent: String? = null, val cookies: String? = null,
    val started: Long = System.currentTimeMillis(), val finished: Long? = null,
    val private: Boolean = false, val profileId: String = "default",
    /** Picked with "Ask where to save": the file is the user's from the start. */
    val ownFile: Boolean = false,
    /** Bytes per second for this one, on top of the limit for all; 0 = none. */
    val speedLimit: Long = 0,
    /** Set by hand: wait until then. */
    val startAt: Long? = null,
    /** Its start time came: runs whatever the download hours. */
    val anytime: Boolean = false,
    /** "Start now": also runs beyond the number of downloads at once. */
    val forced: Boolean = false,
    /** Torrents: the magnet link, or "file" (TorrentEngine has it), and which torrent it is. */
    val source: String? = null,
    val hash: String? = null,
)

private class HttpError(val code: Int) : IOException(if (code in GONE) "The link has expired ($code). Give it a new one in Options." else "The server answered $code")
private val GONE = listOf(401, 403, 404, 410)
private class Changed : IOException("The file changed on the server")

/**
 * Downloads straight into the phone's Downloads folder, over several connections when the server
 * allows it. Each piece's progress is saved, so a download survives pauses, lost networks and
 * restarts. Torrents go through TorrentEngine. Private tabs' downloads are never written to the list on disk.
 */
class DownloadManager(private val b: Browser) {
    private val store = JsonStore(File(b.stores.dir, "downloads.json"), ListSerializer(Download.serializer()), emptyList())
    private val state = MutableStateFlow(store.value)
    val list: StateFlow<List<Download>> get() = state
    /** Bytes per second, by download. */
    val speeds = MutableStateFlow<Map<String, Long>>(emptyMap())
    /** Connected peers, by torrent. */
    val peers = MutableStateFlow<Map<String, Int>>(emptyMap())
    val torrents = TorrentEngine(File(b.stores.dir, "torrents"))
    private val jobs = HashMap<String, Job>()
    /** Stopped, but still putting their things away. */
    private val ending = HashMap<String, Job>()
    private val limiters = java.util.concurrent.ConcurrentHashMap<String, RateLimiter>()
    private var alarm = -1L
    private val resolver get() = b.app.contentResolver
    private val limiter = RateLimiter()
    private val net = b.app.getSystemService(ConnectivityManager::class.java)

    /** Running, or about to: not what waits for its time. */
    val active: List<Download> get() = state.value.filter { it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Queued && mayRun(it) }

    fun init() {
        // Interrupted by the last exit: carry on.
        change { l -> l.map { if (it.status == DownloadStatus.Downloading) it.copy(status = DownloadStatus.Queued) else it } }
        net.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) { Browser.main.post(::networkChanged) }
        })
        schedule()
    }

    private fun networkChanged() {
        if (!allowed()) {
            for (d in state.value) if (d.status == DownloadStatus.Downloading) stop(d.id, DownloadStatus.Waiting, "Waiting for Wi-Fi")
        } else if (state.value.any { it.status == DownloadStatus.Waiting }) {
            change { l -> l.map { if (it.status == DownloadStatus.Waiting) it.copy(status = DownloadStatus.Queued, error = null) else it } }
            schedule()
        }
    }

    private fun allowed(): Boolean {
        val caps = net.getNetworkCapabilities(net.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && (!b.prefs.wifiOnly || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
    }

    private fun change(fn: (List<Download>) -> List<Download>) {
        state.value = fn(state.value)
        store.set(state.value.filter { !it.private })
    }

    private fun edit(id: String, fn: (Download) -> Download) = change { l -> l.map { if (it.id == id) fn(it) else it } }
    fun get(id: String) = state.value.find { it.id == id }

    // --- Adding ------------------------------------------------------------------------

    /** `to`: a file the user picked; else a new one in Downloads. */
    fun start(r: DownloadRequest, to: Uri? = null) {
        b.scope.launch {
            val made = withContext(Dispatchers.IO) {
                runCatching {
                    if (r.url.startsWith("data:")) { val (mime, bytes) = dataUrl(r.url); return@runCatching saveBytes(r.copy(mime = mime), bytes, to) to null }
                    val name = nameFor(r)
                    val mime = mimeFor(name, r.mime)
                    val uri = to ?: createFile(name, mime)
                    val shown = displayName(uri) ?: name
                    shown to Download(UUID.randomUUID().toString(), r.url, shown, mime, uri.toString(), r.size, referer = r.referer, userAgent = r.userAgent, cookies = r.cookies, private = r.private, profileId = r.profileId, ownFile = to != null)
                }
            }
            made.onFailure { b.say("Couldn’t start the download: ${it.message}") }
            val (name, d) = made.getOrNull() ?: return@launch
            if (d == null) return@launch b.say("Saved $name")
            // The same file as one that stopped half-way? Then this is a fresh link for that one.
            val old = if (to == null) state.value.find { isSameFile(it, d) } else null
            if (old != null && continueWith(old.id, d.url, d.cookies, d.referer) == null) {
                withContext(Dispatchers.IO) { resolver.delete(Uri.parse(d.uri), null, null) }
                b.say("Continuing ${old.name} from ${old.received * 100 / old.total}%")
                return@launch
            }
            change { listOf(d) + it }
            schedule()
            val at = startsAt(get(d.id) ?: d)
            b.say(if (at != null) "$name starts ${whenText(b.app, at)}" else "Downloading $name")
        }
    }

    /** `file`: the .torrent's bytes, instead of a magnet link. */
    fun addTorrent(url: String, file: ByteArray? = null, referer: String? = null, private: Boolean = false, profileId: String = b.profileId) {
        b.scope.launch {
            val id = UUID.randomUUID().toString()
            val about = withContext(Dispatchers.IO) {
                runCatching { if (file != null) torrents.aboutFile(file).also { torrents.keepFile(id, file, !private) } else torrents.aboutMagnet(url) }
            }.getOrElse { return@launch b.say("That torrent can’t be read.") }
            val old = state.value.find { it.hash == about.hash && it.status != DownloadStatus.Completed && it.private == private }
            if (old != null) {
                withContext(Dispatchers.IO) { torrents.forget(id) }
                if (old.status != DownloadStatus.Downloading) resume(old.id)
                return@launch b.say("That torrent is already in your downloads.")
            }
            change { listOf(Download(id, url, about.name, TORRENT, "", about.total, referer = referer, private = private, profileId = profileId, source = if (file != null) "file" else url, hash = about.hash)) + it }
            schedule()
            val at = get(id)?.let(::startsAt)
            b.say(if (at != null) "${about.name} starts ${whenText(b.app, at)}" else "Downloading ${about.name}")
        }
    }

    /** Fetches a .torrent file and starts it. */
    fun addTorrentFrom(r: DownloadRequest) {
        b.scope.launch {
            val got = withContext(Dispatchers.IO) {
                runCatching {
                    val c = connect(Download("", r.url, "", "", "", referer = r.referer, userAgent = r.userAgent, cookies = r.cookies), null)
                    try {
                        if (c.responseCode != 200) throw HttpError(c.responseCode)
                        c.inputStream.use { it.readUpTo(MAX_TORRENT) }
                    } finally { c.disconnect() }
                }
            }
            got.onSuccess { addTorrent(r.url, it, r.referer, r.private, r.profileId) }.onFailure { b.say("Couldn’t get the torrent: ${it.message}") }
        }
    }

    /** Ready-made bytes (blob: and data: addresses). Returns the file's name. */
    fun saveBytes(r: DownloadRequest, bytes: ByteArray, to: Uri? = null): String {
        val name = nameFor(r)
        val mime = mimeFor(name, r.mime)
        val uri = to ?: createFile(name, mime)
        resolver.openOutputStream(uri, "w")!!.use { it.write(bytes) }
        if (to == null) publish(uri)
        val shown = displayName(uri) ?: name
        val d = Download(UUID.randomUUID().toString(), r.url.take(200), shown, mime, uri.toString(), bytes.size.toLong(), bytes.size.toLong(), DownloadStatus.Completed, finished = System.currentTimeMillis(), private = r.private, profileId = r.profileId, ownFile = to != null)
        Browser.main.post { change { listOf(d) + it } }
        return shown
    }

    private fun dataUrl(url: String): Pair<String, ByteArray> {
        val head = url.substringAfter("data:").substringBefore(',')
        val body = url.substringAfter(',')
        val bytes = if (head.endsWith(";base64")) android.util.Base64.decode(URLDecoder.decode(body.replace("+", "%2B"), "UTF-8"), android.util.Base64.DEFAULT) else URLDecoder.decode(body.replace("+", "%2B"), "UTF-8").toByteArray()
        return head.substringBefore(';').ifBlank { "text/plain" } to bytes
    }

    fun nameFor(r: DownloadRequest): String {
        val star = Regex("filename\\*=(?:UTF-8|utf-8)''([^;]+)").find(r.disposition.orEmpty())?.groupValues?.get(1)?.let { runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrNull() }
        val raw = r.name ?: star ?: URLUtil.guessFileName(if (r.url.startsWith("http")) r.url else null, r.disposition, r.mime)
        return raw.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim('.', ' ').take(120).ifBlank { "download" }
    }

    fun mimeFor(name: String, given: String?): String =
        given?.substringBefore(';')?.trim()?.takeIf { it.contains('/') && it != "application/octet-stream" && it != "application/force-download" }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    private fun createFile(name: String, mime: String): Uri = resolver.insert(
        MediaStore.Downloads.EXTERNAL_CONTENT_URI,
        ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
            // Unfinished files are cleared by Android after a week by default: allow a month.
            put(MediaStore.MediaColumns.DATE_EXPIRES, System.currentTimeMillis() / 1000 + 30 * 86_400)
        },
    ) ?: throw IOException("no room in Downloads")

    private fun publish(uri: Uri) = resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0); putNull(MediaStore.MediaColumns.DATE_EXPIRES) }, null, null)

    private fun displayName(uri: Uri): String? = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }

    // --- Commands ------------------------------------------------------------------------

    fun pause(id: String) = stop(id, DownloadStatus.Paused, null)

    fun resume(id: String) {
        edit(id) { it.copy(status = DownloadStatus.Queued, error = null) }
        schedule()
    }

    /** Whatever the hours, the queue or a start time say. */
    fun startNow(id: String) {
        edit(id) { it.copy(status = DownloadStatus.Queued, error = null, startAt = null, forced = true) }
        schedule()
    }

    /** Wait until `at`. */
    fun setStart(id: String, at: Long) {
        end(id)
        edit(id) { it.copy(status = DownloadStatus.Queued, error = null, startAt = at, anytime = false, forced = false) }
        schedule()
    }

    fun setLimit(id: String, limit: Long) = edit(id) { it.copy(speedLimit = limit) }

    /**
     * An unfinished download goes on from another address of the same file (its link expired, or a
     * mirror). The size and some of the bytes already here must match. Returns an error, or null.
     */
    suspend fun continueWith(id: String, link: String, cookies: String?, referer: String? = null): String? {
        val d = get(id)
        val url = link.trim()
        if (d == null || d.source != null || d.status == DownloadStatus.Completed) return "This download can’t be continued."
        if (!url.startsWith("http://", true) && !url.startsWith("https://", true)) return "Paste a web address (https://…)."
        val next = d.copy(url = url, cookies = cookies, referer = referer ?: d.referer)
        val fresh = !d.resumable || d.received == 0L // nothing here worth keeping
        val was = d.status
        end(id)
        ending[id]?.join()
        val now = get(id) ?: return "This download can’t be continued."
        val (error, etag) = if (fresh) null to null else withContext(Dispatchers.IO) { runCatching { compare(now, next) }.getOrElse { "That link doesn’t work: ${it.message}" to null } }
        if (error != null) {
            if (was == DownloadStatus.Downloading) { edit(id) { it.copy(status = DownloadStatus.Queued) }; schedule() }
            return error
        }
        edit(id) {
            val e = it.copy(url = next.url, cookies = next.cookies, referer = next.referer, etag = etag, status = DownloadStatus.Queued, error = null)
            if (fresh) e.copy(pieces = emptyList(), received = 0) else e
        }
        schedule()
        return null
    }

    /** Is it the same file at `next`? An error, or its new ETag. */
    private fun compare(d: Download, next: Download): Pair<String?, String?> {
        fun <T> ask(range: String, read: (HttpURLConnection) -> T): T {
            val c = connect(next.copy(pieces = emptyList()), range)
            try { if (c.responseCode !in listOf(200, 206)) throw IOException("the server answered ${c.responseCode}"); return read(c) } finally { c.disconnect() }
        }
        val (total, etag) = ask("bytes=0-0") { c -> (if (c.responseCode == 206) c.getHeaderField("Content-Range")?.substringAfter('/')?.toLongOrNull() else null) to tagOf(c) }
        if (total == null) return "That server can’t continue a file part-way." to null
        if (total != d.total) return "That’s a different file: ${mb(total)}, not ${mb(d.total)}." to null
        val p = d.pieces.find { it.pos > it.from } ?: return null to etag
        val n = minOf(64 * 1024L, p.pos - p.from).toInt()
        val theirs = ask("bytes=${p.from}-${p.from + n - 1}") { it.inputStream.use { s -> s.readUpTo(n) } }
        val ours = ByteBuffer.allocate(n)
        resolver.openFileDescriptor(Uri.parse(d.uri), "r")!!.use { fd -> java.io.FileInputStream(fd.fileDescriptor).channel.let { while (ours.hasRemaining()) if (it.read(ours, p.from + ours.position()) < 0) break } }
        return if (theirs.contentEquals(ours.array())) null to etag else "That’s a different file: what’s already downloaded doesn’t match it." to null
    }

    /** From the beginning again, unless the server can carry on. */
    fun retry(id: String) {
        edit(id) { if (it.resumable || it.source != null) it.copy(status = DownloadStatus.Queued, error = null) else it.copy(status = DownloadStatus.Queued, error = null, pieces = emptyList(), received = 0) }
        schedule()
    }

    /** `waiting`: those that wait for their time too. */
    fun pauseAll(waiting: Boolean = true) = (if (waiting) state.value.filter { it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Queued } else active).forEach { pause(it.id) }
    fun resumeAll() = state.value.filter { it.status == DownloadStatus.Paused || it.status == DownloadStatus.Waiting }.forEach { resume(it.id) }

    /** Off the list; an unfinished file goes too, a finished one only with `deleteFile`. */
    fun remove(id: String, deleteFile: Boolean = false) {
        val d = get(id) ?: return
        end(id)
        val job = ending[id]
        limiters.remove(id)
        change { l -> l.filter { it.id != id } }
        if (d.source != null) b.scope.launch(Dispatchers.IO) {
            job?.join()
            if (d.status != DownloadStatus.Completed || deleteFile) deleteTorrent(d)
            torrents.forget(id)
        } else if (d.status != DownloadStatus.Completed || deleteFile) b.scope.launch(Dispatchers.IO) {
            job?.join()
            runCatching { if (d.ownFile) android.provider.DocumentsContract.deleteDocument(resolver, Uri.parse(d.uri)) else resolver.delete(Uri.parse(d.uri), null, null) }
        }
        schedule()
    }

    /** Failed ones stay if there's something to continue. */
    fun clearFinished() = state.value.filter { it.status == DownloadStatus.Completed || it.status == DownloadStatus.Failed && it.received == 0L }.forEach { remove(it.id) }

    private fun stop(id: String, to: DownloadStatus, why: String?) {
        end(id)
        edit(id) { if (it.status == DownloadStatus.Completed) it else it.copy(status = to, error = why, forced = false, startAt = if (to == DownloadStatus.Paused) null else it.startAt) }
        schedule()
    }

    private fun end(id: String) {
        val job = jobs.remove(id) ?: return
        ending[id] = job
        job.invokeOnCompletion { Browser.main.post { if (ending[id] === job) ending.remove(id) } }
        job.cancel()
        speeds.value -= id
        peers.value -= id
    }

    // --- Torrents' files --------------------------------------------------------------------

    /** Android 10 lets apps write to Downloads only through MediaStore: download elsewhere, then copy. */
    private val direct = android.os.Build.VERSION.SDK_INT >= 30
    @Suppress("DEPRECATION") private val shared: File get() = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
    private val torrentFolder: File get() = if (direct) shared else File(b.app.getExternalFilesDir(null), "torrents")

    /** The finished torrent's files into Downloads, where other apps see them. */
    private fun publishTorrent(id: String) {
        val files = torrents.files(id).filter { it.on && !it.pad }
        if (!direct) for (f in files) {
            val from = File(torrentFolder, f.path)
            val name = f.path.substringAfterLast('/')
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mimeFor(name, null))
                put(MediaStore.Downloads.RELATIVE_PATH, relative(f))
                put(MediaStore.Downloads.IS_PENDING, 1)
            }) ?: throw IOException("no room in Downloads")
            resolver.openOutputStream(uri, "w")!!.use { out -> from.inputStream().use { it.copyTo(out) } }
            publish(uri)
            from.delete()
        }
        android.media.MediaScannerConnection.scanFile(b.app, files.map { File(shared, it.path).path }.toTypedArray(), null, null)
    }

    private fun relative(f: TorrentFile) = Environment.DIRECTORY_DOWNLOADS + "/" + f.path.substringBeforeLast('/', "").let { if (it.isEmpty()) "" else "$it/" }

    /** Only the files it made, and folders that are empty without them. */
    private fun deleteTorrent(d: Download) {
        val files = torrents.files(d.id).filter { !it.pad }
        val folder = torrentFolder
        for (f in files) {
            if (!direct && d.status == DownloadStatus.Completed) resolver.delete(MediaStore.Downloads.EXTERNAL_CONTENT_URI, "relative_path=? AND _display_name=?", arrayOf(relative(f), f.path.substringAfterLast('/')))
            else File(folder, f.path).delete()
        }
        files.mapNotNull { File(folder, it.path).parentFile }.toSet().sortedByDescending { it.path.length }.forEach { var p: File? = it; while (p != null && p != folder && p.delete()) p = p.parentFile }
        if (direct) android.media.MediaScannerConnection.scanFile(b.app, files.map { File(folder, it.path).path }.toTypedArray(), null, null)
    }

    /** `then` gets an intent that opens one file of a finished torrent, or null if it's gone. */
    fun openTorrentFile(f: TorrentFile, then: (Intent?) -> Unit) {
        val name = f.path.substringAfterLast('/')
        android.media.MediaScannerConnection.scanFile(b.app, arrayOf(File(shared, f.path).path), null) { _, uri ->
            Browser.main.post { then(uri?.let { Intent(Intent.ACTION_VIEW).setDataAndType(it, mimeFor(name, null)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK) }) }
        }
    }

    private suspend fun torrent(d: Download) {
        torrents.run(d.id, d.source!!, torrentFolder, !d.private, { get(d.id)?.speedLimit ?: 0 }, { b.prefs.downloadSpeedLimit }) { p ->
            withContext(Dispatchers.Main) {
                speeds.value += (d.id to p.speed)
                peers.value += (d.id to p.peers)
                edit(d.id) { it.copy(name = p.name ?: it.name, total = p.total, received = if (p.checking) it.received else p.got) }
            }
        }
        withContext(Dispatchers.IO) { publishTorrent(d.id) }
    }

    fun openIntent(d: Download): Intent = Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse(d.uri), d.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    fun shareIntent(d: Download): Intent = Intent.createChooser(Intent(Intent.ACTION_SEND).setType(d.mime).putExtra(Intent.EXTRA_STREAM, Uri.parse(d.uri)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), d.name)

    // --- The queue -------------------------------------------------------------------------

    /** Not waiting for a start time or the download hours? */
    private fun mayRun(d: Download): Boolean = when {
        d.forced -> true
        d.startAt != null -> false
        else -> d.anytime || !waitsForHours(d) || withinHours(b.prefs.downloadHours)
    }

    /** Small files, and ones of unknown size, just come down. */
    private fun waitsForHours(d: Download) = d.source != null || d.total >= SMALL_FILE

    /** When a queued one starts, if it waits for a time. */
    fun startsAt(d: Download): Long? = if (d.status != DownloadStatus.Queued || mayRun(d)) null else d.startAt ?: nextTime(b.prefs.downloadHours.from)

    /** Back into the queue, keeping what it has. */
    private fun hold(id: String) {
        end(id)
        edit(id) { it.copy(status = DownloadStatus.Queued, error = null) }
    }

    /** The next moment something starts or stops by the clock, 0 = nothing does. */
    private fun nextAlarm(): Long {
        val h = b.prefs.downloadHours
        val live = state.value.filter { it.status == DownloadStatus.Queued || it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Waiting }
        val byHours = h.on && h.from != h.to && live.any { !it.forced && !it.anytime && it.startAt == null && (it.total < 0 || waitsForHours(it)) }
        return (live.mapNotNull { it.startAt } + if (byHours) listOf(nextTime(h.from), nextTime(h.to)) else emptyList()).minOrNull() ?: 0
    }

    /** The alarm rang, so there is none now; it may also be the one that follows a change of the clock. */
    fun onAlarm() { alarm = -1; schedule() }

    /** Starts what's due and has room, and puts away what runs on after the download hours. */
    fun schedule() {
        val clock = System.currentTimeMillis()
        if (state.value.any { it.startAt != null && it.startAt <= clock }) change { l -> l.map { if (it.startAt != null && it.startAt <= clock) it.copy(startAt = null, anytime = true) else it } }
        state.value.filter { it.status == DownloadStatus.Downloading && !mayRun(it) }.forEach { hold(it.id) }
        val limit = b.prefs.maxDownloads.coerceIn(1, 10)
        for (d in state.value.filter { it.status == DownloadStatus.Queued && mayRun(it) }.sortedBy { it.started }) {
            if (d.id in jobs || jobs.size >= limit && !d.forced) continue
            if (!allowed()) { edit(d.id) { it.copy(status = DownloadStatus.Waiting, error = if (b.prefs.wifiOnly) "Waiting for Wi-Fi" else "Waiting for a connection") }; continue }
            edit(d.id) { it.copy(status = DownloadStatus.Downloading, error = null) }
            val before = ending[d.id]
            jobs[d.id] = b.scope.launch { before?.join(); run(d.id) }
        }
        nextAlarm().let { if (it != alarm) { alarm = it; Alarms.set(b.app, it) } }
        if (active.isNotEmpty()) TransferService.ensure(b)
    }

    private suspend fun run(id: String) {
        var tries = 0
        var last = get(id)?.received ?: 0
        while (true) {
            try {
                val d = get(id) ?: return
                if (d.source != null) torrent(d) else {
                    transfer(d)
                    val name = withContext(Dispatchers.IO) { val uri = Uri.parse(d.uri); if (!d.ownFile) publish(uri); displayName(uri) } // "(1)" if there was one already
                    if (name != null) edit(id) { it.copy(name = name) }
                }
                edit(id) { it.copy(status = DownloadStatus.Completed, finished = System.currentTimeMillis(), total = it.received, cookies = null, pieces = emptyList(), forced = false, anytime = false) }
                b.say("${get(id)?.name} downloaded")
                break
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val d = get(id) ?: return
                if (d.received > last) { tries = 0; last = d.received }
                if (e is Changed) edit(id) { it.copy(pieces = emptyList(), received = 0, etag = null) }
                val fatal = e is HttpError && e.code in 400..499 && e.code != 408 && e.code != 429 || e is FileNotFoundException || e is SecurityException
                if (!fatal && !allowed()) {
                    edit(id) { it.copy(status = DownloadStatus.Waiting, error = "Waiting for a connection") }
                    break
                }
                if (fatal || ++tries > 6) {
                    edit(id) { it.copy(status = DownloadStatus.Failed, error = e.message ?: "The download stopped") }
                    break
                }
                delay(minOf(30_000L, 1000L shl tries))
            }
        }
        jobs.remove(id)
        speeds.value -= id
        peers.value -= id
        schedule()
    }

    private fun connect(d: Download, range: String?): HttpURLConnection {
        val c = URL(d.url).openConnection() as HttpURLConnection
        c.connectTimeout = 20_000
        c.readTimeout = 30_000
        c.setRequestProperty("Accept-Encoding", "identity")
        d.userAgent?.let { c.setRequestProperty("User-Agent", it) }
        d.referer?.let { c.setRequestProperty("Referer", it) }
        d.cookies?.let { c.setRequestProperty("Cookie", it) }
        range?.let { c.setRequestProperty("Range", it); if (d.pieces.isNotEmpty()) d.etag?.let { e -> c.setRequestProperty("If-Range", e) } }
        return c
    }

    private suspend fun transfer(start: Download) = withContext(Dispatchers.IO) {
        val id = start.id
        var d = start
        if (d.pieces.isEmpty()) {
            // One byte tells whether the server can send parts, and how big the file is.
            val c = connect(d, "bytes=0-0")
            try {
                val code = c.responseCode
                if (code !in listOf(200, 206, 416)) throw HttpError(code)
                val total = if (code == 206) c.getHeaderField("Content-Range")?.substringAfter('/')?.toLongOrNull() ?: -1 else c.contentLengthLong
                val parts = code == 206 && total > 0
                val etag = tagOf(c)
                val n = if (!parts || total < 4L * 1024 * 1024) 1 else minOf(b.prefs.downloadConnections.coerceIn(1, 16).toLong(), total / (2L * 1024 * 1024)).toInt()
                val pieces = if (parts) (0 until n).map { i -> val f = total * i / n; Piece(f, total * (i + 1) / n - 1, f) } else listOf(Piece(0, -1, 0))
                d = d.copy(total = total, pieces = pieces, etag = etag, resumable = parts, received = 0)
            } finally { c.disconnect() }
        } else if (!d.resumable) d = d.copy(pieces = listOf(Piece(0, -1, 0)), received = 0)
        val plan = d
        withContext(Dispatchers.Main.immediate) {
            // Only what this found out: the user may have changed the rest meanwhile.
            edit(id) { it.copy(total = plan.total, pieces = plan.pieces, etag = plan.etag, resumable = plan.resumable, received = plan.received) }
            if (get(id)?.let(::mayRun) == false) schedule() // big after all: it waits for the download hours
        }
        currentCoroutineContext().ensureActive()

        resolver.openFileDescriptor(Uri.parse(d.uri), "rw").use { pfd ->
            if (pfd == null) throw FileNotFoundException("The file is gone")
            val channel = FileOutputStream(pfd.fileDescriptor).channel
            if (plan.received == 0L) runCatching { channel.truncate(0) }
            val pos = plan.pieces.map { AtomicLong(it.pos) }
            fun snapshot() = plan.pieces.mapIndexed { i, p -> p.copy(pos = pos[i].get()) }
            try {
                coroutineScope {
                    val meter = launch {
                        var before = snapshot().sumOf { it.pos - it.from }
                        while (true) {
                            delay(700)
                            val now = snapshot()
                            val got = now.sumOf { it.pos - it.from }
                            val speed = (got - before) * 1000 / 700
                            before = got
                            withContext(Dispatchers.Main) {
                                speeds.value += (id to speed)
                                edit(id) { it.copy(pieces = now, received = got) }
                            }
                        }
                    }
                    coroutineScope { plan.pieces.forEachIndexed { i, p -> launch { piece(plan, p, pos[i], channel) } } }
                    meter.cancel()
                }
            } finally {
                val now = snapshot()
                Browser.main.post { edit(id) { if (it.pieces.isEmpty() && it.status == DownloadStatus.Completed) it else it.copy(pieces = now, received = now.sumOf { p -> p.pos - p.from }) } }
            }
            val got = snapshot().sumOf { it.pos - it.from }
            if (plan.total > 0 && got != plan.total) throw IOException("The connection closed early")
            channel.force(true)
            withContext(Dispatchers.Main) { edit(id) { it.copy(received = got) } }
        }
    }

    @OptIn(kotlinx.coroutines.InternalCoroutinesApi::class)
    private suspend fun piece(d: Download, p: Piece, pos: AtomicLong, out: FileChannel) {
        if (p.to >= 0 && pos.get() > p.to) return
        val own = limiters.getOrPut(d.id) { RateLimiter() }
        val c = connect(d, if (d.resumable) "bytes=${pos.get()}-${p.to}" else null)
        // Blocking reads don't notice cancellation: closing the connection makes them.
        val ctx = currentCoroutineContext()
        val watcher = ctx[Job]!!.invokeOnCompletion(onCancelling = true, invokeImmediately = true) { if (it != null) runCatching { c.disconnect() } }
        try {
            val code = c.responseCode
            if (d.resumable && code == 200) throw Changed()
            if (code != if (d.resumable) 206 else 200) throw HttpError(code)
            val buf = ByteArray(64 * 1024)
            c.inputStream.use { input ->
                while (true) {
                    ctx.ensureActive()
                    val room = if (p.to >= 0) minOf(buf.size.toLong(), p.to + 1 - pos.get()).toInt() else buf.size
                    if (room <= 0) break
                    val n = input.read(buf, 0, room)
                    if (n < 0) break
                    val bb = ByteBuffer.wrap(buf, 0, n)
                    var at = pos.get()
                    while (bb.hasRemaining()) at += out.write(bb, at)
                    pos.set(at)
                    maxOf(limiter.take(n, b.prefs.downloadSpeedLimit), own.take(n, get(d.id)?.speedLimit ?: 0)).let { if (it > 0) delay(it) }
                }
            }
            if (p.to >= 0 && pos.get() <= p.to) throw IOException("The connection closed early")
        } catch (e: IOException) {
            ctx.ensureActive() // closed because we were cancelled
            throw e
        } finally {
            watcher.dispose()
            c.disconnect()
        }
    }

    fun flush() = store.flush()
}

private const val TORRENT = "application/x-bittorrent"
private const val MAX_TORRENT = 10_000_000

private fun tagOf(c: HttpURLConnection): String? = c.getHeaderField("ETag")?.takeIf { !it.startsWith("W/") } ?: c.getHeaderField("Last-Modified")
private fun mb(n: Long) = "%.1f MB".format(n / 1e6)

private fun java.io.InputStream.readUpTo(max: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(16 * 1024)
    while (true) {
        val n = read(buf)
        if (n < 0) return out.toByteArray()
        if (out.size() + n > max) throw IOException("it’s too big")
        out.write(buf, 0, n)
    }
}

/** `old` stopped half-way and `d` is that file again, under the same name (but for a " (1)"). */
internal fun isSameFile(old: Download, d: Download): Boolean {
    fun plain(name: String) = name.replace(Regex(" \\(\\d+\\)(?=(\\.[^.]*)?$)"), "")
    return old.id != d.id && old.source == null && old.resumable && old.status in listOf(DownloadStatus.Paused, DownloadStatus.Failed, DownloadStatus.Waiting) &&
        old.received > 0 && old.total > 0 && old.private == d.private && old.profileId == d.profileId &&
        (old.total == d.total || d.total < 0 && old.url == d.url) && plain(old.name) == plain(d.name)
}

/** "01:00", or "1:00 AM" where the phone's clock shows that. */
fun clockText(c: android.content.Context, ts: Long): String = android.text.format.DateFormat.getTimeFormat(c).format(java.util.Date(ts))

/** "at 01:00", "tomorrow at 01:00", "on 3 Jan at 01:00". */
fun whenText(c: android.content.Context, ts: Long): String {
    val at = java.time.Instant.ofEpochMilli(ts).atZone(java.time.ZoneId.systemDefault())
    val time = clockText(c, ts)
    return when (java.time.temporal.ChronoUnit.DAYS.between(java.time.LocalDate.now(), at.toLocalDate())) {
        0L -> "at $time"
        1L -> "tomorrow at $time"
        else -> "on ${at.format(java.time.format.DateTimeFormatter.ofPattern("d MMM"))} at $time"
    }
}
