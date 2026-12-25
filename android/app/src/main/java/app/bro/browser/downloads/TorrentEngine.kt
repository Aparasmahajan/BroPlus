package app.bro.browser.downloads

import app.bro.browser.data.BroJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import org.libtorrent4j.AddTorrentParams
import org.libtorrent4j.AlertListener
import org.libtorrent4j.Priority
import org.libtorrent4j.SessionManager
import org.libtorrent4j.SessionParams
import org.libtorrent4j.SettingsPack
import org.libtorrent4j.TorrentFlags
import org.libtorrent4j.TorrentHandle
import org.libtorrent4j.TorrentInfo
import org.libtorrent4j.TorrentStatus
import org.libtorrent4j.Vectors
import org.libtorrent4j.alerts.Alert
import org.libtorrent4j.alerts.AlertType
import org.libtorrent4j.alerts.SaveResumeDataAlert
import org.libtorrent4j.alerts.TorrentAlert
import org.libtorrent4j.alerts.TorrentRemovedAlert
import org.libtorrent4j.swig.address
import org.libtorrent4j.swig.bdecode_node
import org.libtorrent4j.swig.error_code
import org.libtorrent4j.swig.int_string_map
import org.libtorrent4j.swig.ip_filter
import org.libtorrent4j.swig.libtorrent
import org.libtorrent4j.swig.load_torrent_limits
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/** A file of a torrent: `path` below the folder it's saved in, `on` = wanted, `pad` = filler, never written. */
@Serializable data class TorrentFile(val path: String, val size: Long, val on: Boolean = true, val pad: Boolean = false)

class TorrentAbout(val name: String, val hash: String, val total: Long)
class TorrentProgress(val name: String?, val total: Long, val got: Long, val speed: Long, val peers: Int, val checking: Boolean)

/** A name Android's shared storage accepts. */
fun cleanName(name: String): String {
    val s = name.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f\\x7f]"), "_").trim('.', ' ')
    if (s.toByteArray().size <= 180) return s.ifBlank { "_" }
    val ext = s.substringAfterLast('.', "").takeIf { it.length in 1..10 }?.let { ".$it" }.orEmpty()
    var head = s.removeSuffix(ext)
    while ((head + ext).toByteArray().size > 180) head = head.dropLast(1)
    return head.trimEnd { it.isHighSurrogate() || it == ' ' } + ext
}

/** Where a torrent's files go: cleaned, none twice, below `root` (which replaces the torrent's own top name). */
fun layout(paths: List<String>, root: String): List<String> {
    val taken = HashSet<String>()
    return paths.map { p ->
        val parts = p.split('/').filter { it.isNotEmpty() }.map(::cleanName)
        val full = (listOf(root) + parts.drop(1)).joinToString("/")
        generateSequence(1) { it + 1 }.map { if (it == 1) full else numbered(full, it - 1) }.first { taken.add(it.lowercase()) }
    }
}

/** "a/film.mkv" → "a/film (1).mkv" */
fun numbered(path: String, n: Int): String {
    val dot = path.lastIndexOf('.')
    return if (dot > path.lastIndexOf('/') + 1 && path.length - dot <= 11) "${path.take(dot)} ($n)${path.drop(dot)}" else "$path ($n)"
}

/**
 * Torrents, by libtorrent. Its session (and so its sockets) only exists while one is running, and
 * a finished torrent stops: Bro doesn't go on sharing it. What's needed to carry on later is kept
 * in `dir`; for private tabs only in memory.
 */
class TorrentEngine(private val dir: File) {
    private val memory = ConcurrentHashMap<String, ByteArray>()
    private val lists = ConcurrentHashMap<String, List<TorrentFile>>()
    private val answers = ConcurrentHashMap<String, CompletableDeferred<ByteArray?>>()
    private val mutex = Mutex()
    private var session: SessionManager? = null
    private var users = 0

    // --- What's kept ------------------------------------------------------------------------

    private fun read(name: String): ByteArray? = memory[name] ?: File(dir, name).takeIf { it.exists() }?.readBytes()
    private fun write(name: String, bytes: ByteArray, keep: Boolean) {
        if (!keep) { memory[name] = bytes; return }
        dir.mkdirs()
        val tmp = File(dir, "$name.tmp")
        tmp.writeBytes(bytes)
        tmp.renameTo(File(dir, name))
    }
    private fun drop(name: String) { memory.remove(name); File(dir, name).delete() }

    fun files(id: String): List<TorrentFile> = lists[id] ?: read("$id.files")
        ?.let { runCatching { BroJson.decodeFromString(ListSerializer(TorrentFile.serializer()), String(it)) }.getOrNull() }?.also { lists[id] = it }.orEmpty()

    /** Also how the user picks which files to download; a running torrent notices. */
    fun setFiles(id: String, files: List<TorrentFile>, keep: Boolean) {
        lists[id] = files
        write("$id.files", BroJson.encodeToString(ListSerializer(TorrentFile.serializer()), files).toByteArray(), keep)
    }

    fun forget(id: String) { drop("$id.torrent"); drop("$id.resume"); drop("$id.files"); lists.remove(id) }

    // --- Reading ------------------------------------------------------------------------------

    fun aboutMagnet(uri: String): TorrentAbout {
        val p = AddTorrentParams.parseMagnetUri(uri)
        return TorrentAbout(p.name.orEmpty().ifBlank { "Torrent" }, p.infoHashes.best.toHex(), -1)
    }

    fun aboutFile(bytes: ByteArray): TorrentAbout = TorrentInfo(bytes).let { TorrentAbout(it.name(), it.infoHash().toHex(), it.totalSize()) }

    fun keepFile(id: String, bytes: ByteArray, keep: Boolean) = write("$id.torrent", bytes, keep)

    // --- Running --------------------------------------------------------------------------------

    private suspend fun open(): SessionManager = mutex.withLock {
        val s = session ?: SessionManager(false).also { s ->
            s.addListener(object : AlertListener {
                override fun types() = intArrayOf(AlertType.SAVE_RESUME_DATA.swig(), AlertType.SAVE_RESUME_DATA_FAILED.swig(), AlertType.CACHE_FLUSHED.swig(), AlertType.TORRENT_REMOVED.swig())
                override fun alert(a: Alert<*>) {
                    if (a is TorrentRemovedAlert) { answers.remove(a.infoHashes.best.toHex() + " gone")?.complete(null); return }
                    val key = (a as TorrentAlert<*>).handle().infoHash().toHex()
                    if (a.type() == AlertType.CACHE_FLUSHED) answers.remove("$key flush")?.complete(null)
                    else answers.remove(key)?.complete((a as? SaveResumeDataAlert)?.let { AddTorrentParams.writeResumeDataBuf(it.params()) })
                }
            })
            val set = SettingsPack().listenInterfaces("0.0.0.0:0,[::]:0").uploadRateLimit(UPLOAD)
            s.start(SessionParams(set).apply { setPosixDiskIO() })
            // The speed limit is for everyone: by default, peers on the same network are let off.
            val e = error_code()
            s.swig().set_peer_class_filter(ip_filter().apply {
                add_rule(address.from_string("0.0.0.0", e), address.from_string("255.255.255.255", e), 1)
                add_rule(address.from_string("::", e), address.from_string("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", e), 1)
            })
            session = s
        }
        users++
        s
    }

    private suspend fun close() = mutex.withLock {
        if (--users == 0) { session?.stop(); session = null }
    }

    private suspend fun ask(key: String, question: () -> Unit): ByteArray? {
        val answer = CompletableDeferred<ByteArray?>()
        answers[key] = answer
        question()
        return withTimeoutOrNull(5_000) { answer.await() }.also { answers.remove(key, answer) }
    }

    private suspend fun save(id: String, h: TorrentHandle, keep: Boolean) {
        ask(h.infoHash().toHex()) { h.saveResumeData(TorrentHandle.SAVE_INFO_DICT.or_(TorrentHandle.FLUSH_DISK_CACHE)) }?.let { write("$id.resume", it, keep) }
    }

    private fun params(id: String, source: String): AddTorrentParams {
        read("$id.resume")?.let { bytes ->
            val e = error_code()
            val p = libtorrent.read_resume_data_ex(Vectors.bytes2byte_vector(bytes), e)
            if (e.value() == 0) return AddTorrentParams(p)
        }
        read("$id.torrent")?.let { bytes ->
            // TorrentInfo(bytes) would leave the trackers out.
            val raw = Vectors.bytes2byte_vector(bytes) // the node points into it
            val node = bdecode_node()
            val e = error_code()
            bdecode_node.bdecode(raw, node, e)
            if (e.value() != 0) throw IOException(e.message())
            val p = AddTorrentParams(libtorrent.load_torrent_parsed(node, e, load_torrent_limits()))
            if (e.value() != 0) throw IOException(e.message())
            return p
        }
        return AddTorrentParams.parseMagnetUri(source)
    }

    private fun plan(id: String, info: TorrentInfo, folder: File, keep: Boolean): List<TorrentFile> {
        val fs = info.files()
        val name = cleanName(info.name())
        val root = generateSequence(0) { it + 1 }.map { if (it == 0) name else numbered(name, it) }.first { !File(folder, it).exists() }
        val all = 0 until fs.numFiles()
        val paths = layout(all.map { fs.filePath(it) }, root)
        return all.map { TorrentFile(paths[it], fs.fileSize(it), pad = fs.padFileAt(it)) }.also { setFiles(id, it, keep) }
    }

    private fun wanted(files: List<TorrentFile>) = files.map { if (it.on) Priority.DEFAULT else Priority.IGNORE }.toTypedArray()

    /** Returns when every wanted file is here; cancel it to pause. */
    suspend fun run(id: String, source: String, folder: File, keep: Boolean, limit: () -> Long, all: () -> Long, tell: suspend (TorrentProgress) -> Unit): Unit = withContext(Dispatchers.IO) {
        folder.mkdirs()
        val s = open()
        try {
            // A magnet link runs twice: once for the names of its files, then for the files.
            while (!attempt(s, id, source, folder, keep, limit, all, tell)) Unit
            drop("$id.resume")
            drop("$id.torrent")
        } finally {
            withContext(NonCancellable) { close() }
        }
    }

    /** False: only the file names are here now. */
    private suspend fun attempt(s: SessionManager, id: String, source: String, folder: File, keep: Boolean, limit: () -> Long, all: () -> Long, tell: suspend (TorrentProgress) -> Unit): Boolean {
        val p = params(id, source)
        if (source.startsWith("magnet:", true)) p.peers(p.peers() + AddTorrentParams.parseMagnetUri(source).peers())
        p.savePath = folder.path
        p.flags = p.flags.and_(TorrentFlags.AUTO_MANAGED.or_(TorrentFlags.PAUSED).or_(TorrentFlags.DEFAULT_DONT_DOWNLOAD).inv())
        val info = p.torrentInfo?.takeIf { it.isValid }
        var applied: List<TorrentFile>? = null
        if (info != null) {
            val files = files(id).ifEmpty { plan(id, info, folder, keep) }
            p.swig().set_renamed_files(int_string_map().apply { files.forEachIndexed { i, f -> if (!f.pad) put(i, f.path) } })
            p.filePriorities(wanted(files))
            p.piecePriorities(emptyArray()) // the saved ones may be from before the files were chosen
            applied = files
        } else p.flags = p.flags.or_(TorrentFlags.DEFAULT_DONT_DOWNLOAD) // until the file names are known, and cleaned
        val e = error_code()
        val h = TorrentHandle(s.swig().add_torrent(p.swig(), e))
        if (e.value() != 0) throw IOException(e.message())
        val hash = h.infoHash().toHex()
        var done = false
        try {
            var saved = System.nanoTime()
            while (true) {
                val st = h.status()
                if (st.errorCode().isError) throw IOException(st.errorCode().message)
                val now = files(id)
                if (st.hasMetadata() && applied == null) {
                    // Wanting nothing, it looked finished, and peers hang up on that: start afresh.
                    if (now.isEmpty()) plan(id, h.torrentFile(), folder, keep)
                    save(id, h, keep)
                    if (read("$id.resume") == null) throw IOException("The torrent’s details couldn’t be kept")
                    done = true
                    return false
                }
                if (applied != null && now != applied) {
                    h.prioritizeFiles(wanted(now))
                    applied = now
                    save(id, h, keep)
                    delay(300)
                    continue
                }
                if (h.downloadLimit.coerceAtLeast(0).toLong() != limit()) h.downloadLimit = limit().toInt()
                if (s.downloadRateLimit().toLong() != all()) s.downloadRateLimit(all().toInt())
                val checking = st.state() == TorrentStatus.State.CHECKING_FILES || st.state() == TorrentStatus.State.CHECKING_RESUME_DATA
                val files = applied
                tell(TorrentProgress(files?.firstOrNull { !it.pad }?.path?.substringBefore('/'), if (files == null) -1 else st.totalWanted(), st.totalWantedDone(), st.downloadPayloadRate().toLong(), st.numPeers(), checking))
                if (files != null && !checking && st.totalWantedDone() >= st.totalWanted() && (st.totalWanted() > 0 || files.none { it.on && it.size > 0 })) break
                if (System.nanoTime() - saved > 30_000_000_000) { save(id, h, keep); saved = System.nanoTime() }
                delay(700)
            }
            ask("$hash flush") { h.flushCache() }
            done = true
        } finally {
            withContext(NonCancellable) {
                if (!done && h.isValid) save(id, h, keep)
                // Wait until it's gone: the same torrent may be added again right away.
                if (h.isValid) ask("$hash gone") { s.remove(h) }
            }
        }
        return true
    }

    private companion object {
        /** Bytes per second given back while downloading: enough for others to keep sending. */
        const val UPLOAD = 256_000
    }
}
