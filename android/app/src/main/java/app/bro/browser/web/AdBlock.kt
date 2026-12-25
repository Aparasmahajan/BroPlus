package app.bro.browser.web

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

data class AdblockState(val enabled: Boolean, val loading: Boolean = false, val filters: Int = 0, val error: String? = null)

/**
 * Ad + tracker blocking with the lists the desktop's engine uses (EasyList, EasyPrivacy,
 * uBlock Origin's). Downloaded on first run, kept on disk, refreshed every few days. Until they
 * are in, a short built-in list covers the biggest ad servers.
 */
class AdBlock(private val dir: File, private val scope: CoroutineScope, enabled: Boolean, private var cookieNotices: Boolean = false) {
    private val lists: Map<String, String> get() = if (cookieNotices) LISTS + COOKIE_LISTS else LISTS
    private var again = false
    @Volatile private var engine: FilterEngine = FilterEngine.Builder().addAll(listOf(BUILT_IN.lineSequence())).build()
    @Volatile var enabled = enabled
        private set
    val state = MutableStateFlow(AdblockState(enabled))
    val blocked = AtomicInteger()
    val blockedTotal = MutableStateFlow(0)

    fun setEnabled(on: Boolean) {
        enabled = on
        state.value = state.value.copy(enabled = on)
        if (on && state.value.filters == 0) load()
    }

    /** Also hide "accept cookies" boxes. */
    fun setCookieNotices(on: Boolean) {
        cookieNotices = on
        if (state.value.loading) again = true else load()
    }

    fun load(force: Boolean = false) {
        if (state.value.loading || !enabled) return
        state.value = state.value.copy(loading = true, error = null)
        scope.launch(Dispatchers.IO) {
            dir.mkdirs()
            build() // what's on disk first: instant, and works offline
            val stale = lists.keys.filter { force || !File(dir, it).exists() || System.currentTimeMillis() - File(dir, it).lastModified() > MAX_AGE }
            val errors = coroutineScope { stale.map { n -> async { runCatching { fetch(ALL.getValue(n), File(dir, n)) }.exceptionOrNull() } }.awaitAll() }.filterNotNull()
            if (errors.size < stale.size) build()
            val none = lists.keys.none { File(dir, it).exists() }
            state.value = state.value.copy(loading = false, error = if (none) errors.firstOrNull()?.message ?: "Couldn’t download the filter lists" else null)
            if (again) { again = false; load() }
        }
    }

    private fun build() {
        val files = lists.keys.map { File(dir, it) }.filter { it.exists() }
        if (files.isEmpty()) return
        val readers = files.map { it.bufferedReader() }
        try {
            engine = FilterEngine.Builder().addAll(readers.map { it.lineSequence() } + listOf(BUILT_IN.lineSequence())).build()
            state.value = state.value.copy(filters = engine.size)
        } finally {
            readers.forEach { it.close() }
        }
    }

    private fun fetch(url: String, to: File) {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 30_000
        try {
            if (c.responseCode != 200) throw IOException("HTTP ${c.responseCode}")
            val tmp = File(to.path + ".tmp")
            c.inputStream.use { i -> tmp.outputStream().use { i.copyTo(it) } }
            if (tmp.length() < 1000 || !tmp.renameTo(to)) throw IOException("incomplete list")
        } finally {
            c.disconnect()
        }
    }

    /** An empty answer for a request that should be blocked, else null. Any thread. */
    fun check(req: WebResourceRequest, docUrl: String?): WebResourceResponse? {
        if (!enabled || req.isForMainFrame) return null
        val url = req.url.toString()
        if (!url.startsWith("http", true)) return null
        val e = engine
        val page = docUrl ?: req.requestHeaders["Referer"] ?: return null
        if (!e.shouldBlock(url, hostOf(page), typeOf(req.url, req.requestHeaders)) || e.pageAllowed(page)) return null
        blocked.incrementAndGet()
        blockedTotal.value = blocked.get()
        return WebResourceResponse("text/plain", "utf-8", 403, "Blocked by Bro", mapOf("Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(ByteArray(0)))
    }

    /** Answers cosmetic.js: "init", or a JSON list of the page's class names and ids. */
    fun cosmetics(pageUrl: String, names: List<String>?): List<String> {
        if (!enabled) return emptyList()
        val e = engine
        if (e.pageAllowed(pageUrl)) return emptyList()
        return if (names == null) e.cosmetics(hostOf(pageUrl)) else e.cosmeticsFor(hostOf(pageUrl), names)
    }

    companion object {
        private const val MAX_AGE = 4 * 86_400_000L
        private val LISTS = linkedMapOf(
            "easylist.txt" to "https://easylist.to/easylist/easylist.txt",
            "easyprivacy.txt" to "https://easylist.to/easylist/easyprivacy.txt",
            "ubo-filters.txt" to "https://ublockorigin.github.io/uAssets/filters/filters.min.txt",
            "ubo-privacy.txt" to "https://ublockorigin.github.io/uAssets/filters/privacy.min.txt",
            "ubo-unbreak.txt" to "https://ublockorigin.github.io/uAssets/filters/unbreak.min.txt",
        )
        private val COOKIE_LISTS = linkedMapOf(
            "easylist-cookies.txt" to "https://ublockorigin.github.io/uAssets/thirdparties/easylist-cookies.txt",
            "ubo-cookies.txt" to "https://ublockorigin.github.io/uAssets/filters/annoyances-cookies.txt",
        )
        private val ALL = LISTS + COOKIE_LISTS
        private val BUILT_IN = """
            ||doubleclick.net^
            ||googlesyndication.com^
            ||googleadservices.com^
            ||adservice.google.com^
            ||google-analytics.com^
            ||amazon-adsystem.com^
            ||adnxs.com^
            ||taboola.com^${'$'}third-party
            ||outbrain.com^${'$'}third-party
            ||criteo.com^${'$'}third-party
            ||scorecardresearch.com^
            ||pubmatic.com^${'$'}third-party
            ||rubiconproject.com^
        """.trimIndent()

        fun typeOf(uri: Uri, headers: Map<String, String>): Int =
            if (headers.keys.any { it.equals("Ping-To", true) }) ReqType.PING else guessType(uri.path.orEmpty(), headers["Accept"].orEmpty())

        fun guessType(path: String, accept: String): Int {
            when {
                accept.startsWith("text/html") -> return ReqType.FRAME
                accept.startsWith("text/css") -> return ReqType.CSS
                accept.startsWith("image/") -> return ReqType.IMAGE
            }
            return when (path.substringAfterLast('/').substringAfterLast('.', "").lowercase()) {
                "js", "mjs" -> ReqType.SCRIPT
                "css" -> ReqType.CSS
                "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico" -> ReqType.IMAGE
                "woff", "woff2", "ttf", "otf" -> ReqType.FONT
                "mp4", "webm", "m4a", "mp3", "m3u8", "mpd", "ts", "m4s", "ogg" -> ReqType.MEDIA or ReqType.XHR
                // Not PING: the lists block every ping to another site, and this could be anything.
                else -> ReqType.SCRIPT or ReqType.XHR or ReqType.OTHER
            }
        }
    }
}
