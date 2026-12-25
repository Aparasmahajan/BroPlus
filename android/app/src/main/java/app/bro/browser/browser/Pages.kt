package app.bro.browser.browser

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Message
import android.util.Base64
import android.view.View
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ScriptHandler
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.bro.browser.BuildConfig
import app.bro.browser.R
import app.bro.browser.data.BroJson
import app.bro.browser.data.DEFAULT_PROFILE
import app.bro.browser.data.WebPanel
import app.bro.browser.data.isWeb
import app.bro.browser.MainActivity
import app.bro.browser.downloads.DownloadRequest
import app.bro.browser.media.Controls
import app.bro.browser.media.PageMedia
import app.bro.browser.media.Playing
import app.bro.browser.web.hostOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import java.io.ByteArrayOutputStream
import java.security.SecureRandom

/** Creates and wires WebViews: privacy settings, ad shield, and everything a page can ask for. */
@SuppressLint("SetJavaScriptEnabled")
internal class Pages(private val b: Browser) {
    private val cosmeticJs by lazy { asset("cosmetic.js") }
    private val youtubeJs by lazy { asset("youtube.js") }
    private val mediaJs by lazy { asset("media.js") }
    private val readerJs by lazy { asset("reader.js") }
    private val readerHtml by lazy { asset("reader.html") }
    private val shieldScripts = java.util.WeakHashMap<WebView, ScriptHandler>()
    private val wiredWorkers = HashSet<String>()

    private fun asset(name: String) = b.app.assets.open(name).bufferedReader().use { it.readText() }

    /** Plain Chrome, as on the desktop: Google sign-in and others turn embedded browsers away. */
    val mobileUserAgent: String by lazy { WebSettings.getDefaultUserAgent(b.app).replace("; wv)", ")").replace(Regex(" Version/[\\d.]+"), "").replace(Regex(" Build/[^;)]+"), "") }
    private val chromeVersion by lazy { Regex("Chrome/([\\d.]+)").find(mobileUserAgent)?.groupValues?.get(1) ?: "140.0.0.0" }
    private val desktopUserAgent by lazy { "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/$chromeVersion Safari/537.36" }

    fun applyUserAgent(web: WebView, desktop: Boolean) {
        val s = web.settings
        s.userAgentString = if (desktop) desktopUserAgent else mobileUserAgent
        s.useWideViewPort = true
        s.loadWithOverviewMode = true
        if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) runCatching {
            val major = chromeVersion.substringBefore('.')
            fun brand(n: String, v: String, full: String) = UserAgentMetadata.BrandVersion.Builder().setBrand(n).setMajorVersion(v).setFullVersion(full).build()
            WebSettingsCompat.setUserAgentMetadata(
                s,
                UserAgentMetadata.Builder(WebSettingsCompat.getUserAgentMetadata(s))
                    .setBrandVersionList(listOf(brand("Chromium", major, chromeVersion), brand("Google Chrome", major, chromeVersion), brand("Not_A Brand", "24", "24.0.0.0")))
                    .setFullVersion(chromeVersion)
                    .setMobile(!desktop)
                    .setPlatform(if (desktop) "Linux" else "Android")
                    .build(),
            )
        }
    }

    /** Bro's settings and this site's own, for the page about to load. Returns whether its kind (phone / computer) changed. */
    fun applySite(web: WebView, tab: Tab, url: String): Boolean {
        if (web.settings.allowFileAccess) return false // a saved page keeps its scripts off
        val s = b.site(url, tab.private)
        web.settings.javaScriptEnabled = s.js != false
        applySettings(web.settings, s.textZoom)
        applyShield(web, b.adblock.enabled && s.ads != false)
        val desktop = s.desktop ?: tab.desktop
        if ((web.settings.userAgentString == desktopUserAgent) == desktop) return false
        applyUserAgent(web, desktop)
        return true
    }

    fun applySettings(s: WebSettings, zoom: Int? = null) {
        s.textZoom = zoom ?: b.prefs.textZoom
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) WebSettingsCompat.setAlgorithmicDarkeningAllowed(s, b.prefs.darkPages)
    }

    /** The YouTube shield follows the ad-block switch (from the next page load). */
    fun applyShield(web: WebView, on: Boolean = b.adblock.enabled) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        val have = shieldScripts[web]
        if (on && have == null) {
            shieldScripts[web] = WebViewCompat.addDocumentStartJavaScript(
                web, youtubeJs, setOf("https://youtube.com", "https://*.youtube.com", "https://youtube-nocookie.com", "https://*.youtube-nocookie.com"),
            )
        } else if (!on && have != null) {
            have.remove()
            shieldScripts.remove(web)
        }
    }

    @android.annotation.SuppressLint("RestrictedApi", "RequiresFeature") // each feature is checked first
    private fun base(private: Boolean, profileId: String, desktop: Boolean, localFiles: Boolean = false): TabView {
        val v = TabView(newWrapper(b))
        val web = v.web
        WebProfiles.attach(web, private, profileId)
        web.settings.run {
            javaScriptEnabled = true
            domStorageEnabled = true
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            allowFileAccess = localFiles
            allowContentAccess = false
            setGeolocationEnabled(true)
        }
        if (localFiles) web.settings.javaScriptEnabled = false // a saved page is just something to read
        applySettings(web.settings)
        applyUserAgent(web, desktop)
        WebProfiles.cookies(private, profileId).setAcceptThirdPartyCookies(web, false)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
            WebSettingsCompat.setRequestedWithHeaderOriginAllowList(web.settings, emptySet())
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addWebMessageListener(web, "__broShield", setOf("*")) { view, message, origin, _, reply ->
                if (b.adsAllowed(view.url.orEmpty(), private)) return@addWebMessageListener
                val text = message.data ?: return@addWebMessageListener
                val names = if (text == "init") null else runCatching { BroJson.decodeFromString(ListSerializer(String.serializer()), text) }.getOrNull() ?: return@addWebMessageListener
                val css = b.adblock.cosmetics(origin.toString() + "/", names)
                if (css.isNotEmpty()) reply.postMessage(BroJson.encodeToString(ListSerializer(String.serializer()), css))
            }
            WebViewCompat.addDocumentStartJavaScript(web, cosmeticJs, setOf("*"))
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) WebViewCompat.addDocumentStartJavaScript(web, NAME_BLOBS, setOf("*"))
        applyShield(web)
        wireWorkers(private, profileId)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        return v
    }

    /** Service workers fetch outside any page: block ads there too. */
    private fun wireWorkers(private: Boolean, profileId: String) {
        val p = WebProfiles.of(private, profileId) ?: return
        if (!wiredWorkers.add(p.name)) return
        p.serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest) = if (b.adsAllowed(request.requestHeaders["Referer"].orEmpty(), private)) null else b.adblock.check(request, null)
        })
    }

    fun create(tab: Tab, localFiles: Boolean = false): TabView {
        val v = base(tab.private, tab.profileId, tab.desktop, localFiles)
        val web = v.web
        web.webViewClient = Client(tab, v, localFiles)
        web.staysAwake = { b.staysAwake(tab) }
        if (!localFiles) watchMedia(tab, web)
        web.webChromeClient = Chrome(tab)
        web.setFindListener { active, count, _ -> tab.findActive = if (count == 0) 0 else active + 1; tab.findCount = count }
        web.setDownloadListener { url, _, disposition, mime, size ->
            // The address went to the file, but the page on screen is still the one before it.
            val shown = web.copyBackForwardList().currentItem?.url?.takeIf { it != "about:blank" }
            tab.url = shown.orEmpty()
            tab.loading = false
            b.download(tab, url, mime, disposition, size = size)
            if (shown == null) { if (b.tabs.size > 1) b.close(tab) else b.home() } // opened only for this download
        }
        web.setOnLongClickListener { longPress(tab, web) }
        if (tab.muted) b.setMuted(tab, true)
        return v
    }

    /** Learn what plays in the page (any frame), and be able to pause it from the notification. */
    @SuppressLint("RequiresFeature") // checked first
    private fun watchMedia(tab: Tab, web: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        WebViewCompat.addWebMessageListener(web, "__broMedia", setOf("*")) { _, message, _, _, reply ->
            val m = runCatching { BroJson.decodeFromString(PageMedia.serializer(), message.data.orEmpty()) }.getOrNull() ?: return@addWebMessageListener
            val now = b.playing
            val mine = now?.source is FrameControls && now.source.frame === reply
            if (!m.playing && !mine) return@addWebMessageListener // something else is what you hear
            if (m.playing && now?.spoken == true && now.on) b.speaker.pause()
            val c = if (mine) now!!.source as FrameControls else FrameControls(reply)
            b.playing = Playing(tab.id, m.title.take(200).ifBlank { tab.label }, m.artist.take(100).ifBlank { hostOf(tab.url).removePrefix("www.") }, m.playing, tab.private, m.pos, m.dur, source = c, controls = c)
        }
        WebViewCompat.addDocumentStartJavaScript(web, mediaJs, setOf("*"))
    }

    @SuppressLint("RequiresFeature")
    private class FrameControls(val frame: JavaScriptReplyProxy) : Controls {
        private fun say(text: String) { runCatching { frame.postMessage(text) } }
        override fun play() = say("play")
        override fun pause() = say("pause")
        override fun step(by: Int) = say("by ${by * 10}")
        override fun seek(ms: Long) = say("to ${ms / 1000.0}")
    }

    /** A sidebar panel: its links open as normal tabs. */
    fun createPanel(p: WebPanel): TabView {
        // Chat sites offer their full web app only to desktop browsers.
        val desktop = hostOf(p.url) == "web.whatsapp.com"
        val v = base(false, DEFAULT_PROFILE, desktop)
        val site = app.bro.browser.web.siteOf(hostOf(p.url))
        val tab = Tab(-1, false, DEFAULT_PROFILE).apply { url = p.url }
        v.web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val url = req.url.toString()
                if (!req.isForMainFrame) return false
                if (!isWeb(url)) { b.openExternal(url, tab); return true }
                if (!req.hasGesture() || app.bro.browser.web.siteOf(hostOf(url)) == site) return false
                b.newTab(url, profileId = DEFAULT_PROFILE)
                b.panel = null
                return true
            }
            override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest) = b.adblock.check(req, p.url)
            override fun onPageFinished(view: WebView, url: String) { v.isRefreshing = false }
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { b.closePanelView(p.id); return true }
        }
        v.web.webChromeClient = Chrome(tab, panel = true)
        v.web.setDownloadListener { url, _, disposition, mime, size -> b.download(tab, url, mime, disposition, size = size) }
        v.web.loadUrl(p.url)
        return v
    }

    private fun longPress(tab: Tab, web: WebView): Boolean {
        val hit = web.hitTestResult
        val image = hit.extra?.takeIf { hit.type == WebView.HitTestResult.IMAGE_TYPE || hit.type == WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE }
        return when (hit.type) {
            WebView.HitTestResult.SRC_ANCHOR_TYPE, WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                val h = Handler(web.looper()) { m ->
                    val link = m.data.getString("url") ?: hit.extra?.takeIf { image == null }
                    if (link != null || image != null) b.pressed = LinkTarget(tab, link, m.data.getString("title")?.trim(), image)
                    true
                }
                web.requestFocusNodeHref(h.obtainMessage())
                true
            }
            WebView.HitTestResult.IMAGE_TYPE -> { b.pressed = LinkTarget(tab, null, null, image); true }
            else -> false // text: the system's own selection menu
        }
    }

    private fun WebView.looper() = webViewLooper

    // --- A tab's page ------------------------------------------------------------------

    /** The secure address didn't answer: say so, and offer the old one. */
    fun noSecurePage(tab: Tab, host: String, url: String) {
        tab.upgraded = null
        tab.loading = false
        tab.error = PageError(url, "$host has no secure page", "Bro asked for the encrypted version and didn’t get one. Without it, anyone on the network can read or change what you see and type there.", "Fine for reading. Don’t type passwords or card numbers.") {
            b.allowPlain(host)
            b.load(tab, "http" + url.removePrefix("https"))
        }
    }

    private inner class Client(private val tab: Tab, private val v: TabView, private val local: Boolean) : WebViewClient() {
        /** For shouldInterceptRequest, which runs on other threads. */
        @Volatile private var pageUrl = tab.url
        private val trustedOnce = HashSet<String>()

        override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
            val url = req.url.toString()
            if (isWeb(url)) {
                if (!req.isForMainFrame || local) return false
                val host = hostOf(url)
                // The site itself sends secure visitors back to http: insisting would go round in circles.
                if (req.isRedirect && url.startsWith("http://", true) && tab.upgraded == host) b.allowPlain(host)
                val to = b.address(url, tab)
                val other = applySite(view, tab, to)
                if (to == url && !other) return false
                b.load(tab, to, ready = true)
                return true
            }
            if (!req.isForMainFrame && !req.hasGesture()) return true
            val scheme = req.url.scheme?.lowercase()
            return when (scheme) {
                "about", "blob", "data", "javascript" -> false
                "file", "content", "chrome" -> true
                "bro" -> { if (req.hasGesture()) b.open(url, tab); true }
                else -> { b.openExternal(url, tab); true }
            }
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            pageUrl = url
            tab.error = null
            tab.reader = null
            tab.url = url.takeIf { it != "about:blank" } ?: tab.url
            tab.loading = true
            tab.icon = b.icons.cached(url)
            tab.media.clear()
            tab.blocked = 0
            nav(view)
            // Back and forward skip shouldOverrideUrlLoading: the site's settings come in here.
            if (!local && isWeb(url)) {
                val js = view.settings.javaScriptEnabled
                val s = b.site(url, tab.private)
                applySettings(view.settings, s.textZoom)
                applyShield(view, b.adblock.enabled && s.ads != false)
                if (js != (s.js != false)) { view.settings.javaScriptEnabled = !js; view.reload() }
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (tab.error == null && hostOf(url) == tab.upgraded) tab.upgraded = null // not for a page that was on its way out
        }

        override fun onPageFinished(view: WebView, url: String) {
            tab.loading = false
            v.isRefreshing = false
            nav(view)
            b.changed()
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            pageUrl = url
            if (url != "about:blank") tab.url = url
            nav(view)
            if (!tab.private && !isReload && tab.error == null) b.stores.library(tab.profileId).addVisit(url, "")
        }

        private fun nav(view: WebView) {
            tab.canBack = view.canGoBack()
            tab.canForward = view.canGoForward()
        }

        override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest): WebResourceResponse? {
            val blocked = if (b.adsAllowed(pageUrl, tab.private)) null else b.adblock.check(req, pageUrl)
            if (blocked != null) {
                Browser.main.post { tab.blocked++ }
                return blocked
            }
            val url = req.url.toString()
            if (MEDIA.containsMatchIn(req.url.path.orEmpty()) && isWeb(url)) Browser.main.post {
                if (tab.view === v && url !in tab.media && tab.media.size < 40) tab.media += url
            }
            return null
        }

        override fun onReceivedError(view: WebView, req: WebResourceRequest, error: WebResourceError) {
            if (!req.isForMainFrame) return
            val url = req.url.toString()
            val host = hostOf(url)
            val (title, detail) = when (error.errorCode) {
                ERROR_HOST_LOOKUP -> "Can’t find $host" to "Check the address, or your internet connection."
                ERROR_CONNECT, ERROR_TIMEOUT -> "$host isn’t answering" to "The site may be down, or your connection dropped."
                ERROR_FAILED_SSL_HANDSHAKE -> "No secure connection to $host" to "The site and Bro couldn’t agree on a safe way to talk."
                ERROR_UNSUPPORTED_SCHEME, ERROR_BAD_URL -> "Bro can’t open this address" to url
                else -> "This page didn’t load" to error.description.toString()
            }
            if (error.description.toString().contains("ERR_ABORTED")) return
            if (tab.upgraded == host && error.errorCode != ERROR_HOST_LOOKUP) { v.isRefreshing = false; return noSecurePage(tab, host, url) }
            tab.loading = false
            v.isRefreshing = false
            tab.error = PageError(url, title, detail)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            val host = hostOf(error.url)
            if (host in trustedOnce) return handler.proceed()
            handler.cancel()
            if (hostOf(view.url ?: tab.url) != host && error.url != tab.url) return // a part of the page: just leave it out
            if (tab.upgraded == host) return noSecurePage(tab, host, error.url)
            val why = when (error.primaryError) {
                SslError.SSL_EXPIRED -> "Its security certificate has expired."
                SslError.SSL_IDMISMATCH -> "Its security certificate belongs to another site."
                SslError.SSL_UNTRUSTED -> "Its security certificate isn’t from an authority this phone trusts."
                else -> "Its security certificate isn’t valid."
            }
            tab.loading = false
            tab.error = PageError(error.url, "Your connection to $host isn’t private", "$why Someone could be reading or changing what you send.") {
                trustedOnce += host
                b.load(tab, error.url)
            }
        }

        override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String, realm: String) {
            b.prompts += Prompt.HttpAuth(host, realm) { if (it == null) handler.cancel() else handler.proceed(it.first, it.second) }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            b.onCrashed(tab)
            return true
        }
    }

    private inner class Chrome(private val tab: Tab, private val panel: Boolean = false) : WebChromeClient() {
        override fun onProgressChanged(view: WebView, progress: Int) { tab.progress = progress }

        override fun onReceivedTitle(view: WebView, title: String?) {
            if (panel || title.isNullOrBlank() || tab.error != null) return
            tab.title = title
            val url = view.url ?: return
            if (!tab.private && isWeb(url)) b.stores.library(tab.profileId).refineTitle(url, title)
            b.changed()
        }

        override fun onReceivedIcon(view: WebView, icon: Bitmap) {
            if (panel) return
            tab.icon = icon
            val url = view.url ?: return
            if (!tab.private) b.scope.launch { b.icons.save(url, icon) }
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            if (!isUserGesture) return false // pop-ups nobody asked for
            if (panel) b.panel = null
            return b.openWindow(tab, resultMsg)
        }

        override fun onCloseWindow(window: WebView) { if (tab.opener != null) b.close(tab) }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            b.exitFullscreen?.invoke()
            b.fullscreen = view
            b.exitFullscreen = { b.exitFullscreen = null; b.fullscreen = null; callback.onCustomViewHidden() }
        }

        override fun onHideCustomView() { b.exitFullscreen?.invoke() }

        override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)

        override fun onPermissionRequest(request: PermissionRequest) {
            val host = hostOf(request.origin.toString())
            val needs = request.resources.mapNotNull {
                when (it) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> "camera" to Manifest.permission.CAMERA
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> "microphone" to Manifest.permission.RECORD_AUDIO
                    else -> null
                }
            }
            val ok = b.allowed(request.origin.toString(), tab.private)
            val drm = request.resources.filter { it == PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID }
            if (needs.isEmpty()) return if (drm.isNotEmpty()) request.grant(drm.toTypedArray()) else request.deny()
            val answer = { yes: Boolean -> if (yes) request.grant(request.resources) else request.deny() }
            val known = needs.map { if (it.first == "camera") ok.camera else ok.microphone }
            if (known.any { it == false }) return answer(false)
            if (known.all { it == true }) return withAndroid(needs.map { it.second }, answer)
            b.prompts += Prompt.Permission(host, "use your ${needs.joinToString(" and ") { it.first }}", needs.map { it.second }, { yes: Boolean ->
                b.setSite(request.origin.toString(), tab.private, exact = true) { s -> s.copy(camera = if (needs.any { it.first == "camera" }) yes else s.camera, microphone = if (needs.any { it.first == "microphone" }) yes else s.microphone) }
            }.takeIf { !tab.private && !panel }, answer)
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            val android = listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            val answer = { yes: Boolean -> callback.invoke(origin, yes, false) }
            when (b.allowed(origin, tab.private).location) {
                true -> withAndroid(android, answer)
                false -> answer(false)
                null -> b.prompts += Prompt.Permission(hostOf(origin), "know your location", android, { yes: Boolean -> b.setSite(origin, tab.private, exact = true) { it.copy(location = yes) } }.takeIf { !tab.private && !panel }, answer)
            }
        }

        /** The site has your yes; Android may still want its own. */
        private fun withAndroid(names: List<String>, answer: (Boolean) -> Unit) = (b.activity as? MainActivity)?.withPermissions(names, answer) ?: answer(false)

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            val host = b.activity as? FileChooserHost ?: return false
            return host.chooseFiles(params.createIntent().apply {
                if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }, callback)
        }
    }

    // --- Reader view ---------------------------------------------------------------------

    @Serializable
    private data class Article(val title: String = "", val byline: String = "", val siteName: String = "", val lang: String = "", val dir: String = "", val content: String = "", val words: Int = 0)

    fun article(web: WebView, source: String, done: (String?) -> Unit) {
        web.evaluateJavascript("(()=>{$readerJs;return BroReader.extract()})()") { json ->
            val a = runCatching { BroJson.decodeFromString(Article.serializer(), json) }.getOrNull()
            if (a == null || a.content.isBlank()) return@evaluateJavascript done(null)
            val nonce = Base64.encodeToString(ByteArray(16).also { SecureRandom().nextBytes(it) }, Base64.NO_WRAP)
            val esc = { s: String -> s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&#39;") }
            val site = a.siteName.ifBlank { hostOf(source).removePrefix("www.") }
            val meta = listOf(site, a.byline, "${maxOf(1, Math.round(a.words / 230f))} min read").filter { it.isNotBlank() }.joinToString(" · ", transform = esc)
            val values = mapOf("lang" to esc(a.lang), "dir" to esc(a.dir.ifBlank { "auto" }), "nonce" to nonce, "title" to esc(a.title), "meta" to meta, "content" to a.content)
            done(Regex("\\{\\{(\\w+)\\}\\}").replace(readerHtml) { values[it.groupValues[1]].orEmpty() })
        }
    }

    class Text(val title: String, val lang: String, val paragraphs: List<String>)

    /** The article as plain paragraphs, for reading out. */
    fun text(web: WebView, done: (Text?) -> Unit) = web.evaluateJavascript("(()=>{$readerJs;return BroReader.extract()})()") { json ->
        val a = runCatching { BroJson.decodeFromString(Article.serializer(), json) }.getOrNull()
        val body = a?.content.orEmpty().replace(Regex("<(script|style|figure|table|pre|svg)\\b.*?</\\1>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL)), " ")
        val lines = android.text.Html.fromHtml(body, android.text.Html.FROM_HTML_MODE_LEGACY).toString().split('\n').map { it.replace('\uFFFC', ' ').replace(Regex("\\[\\d+]"), "").trim() }.filter { l -> l.any(Char::isLetterOrDigit) }
        done(if (a == null || lines.isEmpty()) null else Text(a.title, a.lang, listOf(a.title).filter { it.isNotBlank() && it != lines[0] } + lines))
    }

    // --- blob: downloads -------------------------------------------------------------------

    /** Files a page made itself exist only inside it: have the page hand the bytes over. */
    fun readBlob(web: WebView, url: String, req: DownloadRequest) {
        val name = "broBlob" + ByteArray(8).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val out = ByteArrayOutputStream()
        val origin = web.url?.let { Uri.parse(it) }?.let { "${it.scheme}://${it.authority}" } ?: return

        val slice = 512 * 1024
        web.evaluateJavascript(
            "fetch(${quote(url)}).then(r=>r.blob()).then(async x=>{window.$name={t:x.type,n:(window[Symbol.for('bro.names')]||new Map).get(${quote(url)})||'',d:new Uint8Array(await x.arrayBuffer())}}).catch(()=>{window.$name={e:1}})", null,
        )
        var tries = 0
        var chosen: String? = null
        fun finish(type: String) {
            web.evaluateJavascript("delete window.$name", null)
            b.scope.launch {
                val r = withContext(Dispatchers.IO) { runCatching { b.downloads.saveBytes(req.copy(name = req.name ?: chosen, mime = req.mime?.takeIf { it.isNotBlank() } ?: type), out.toByteArray()) } }
                b.say(r.fold({ "Saved $it" }, { "Couldn’t save the file: ${it.message}" }))
            }
        }
        fun pull(at: Int, type: String) {
            web.evaluateJavascript(
                "(()=>{const d=window.$name.d;let s='';const e=Math.min(d.length,$at+$slice);for(let i=$at;i<e;i+=8192)s+=String.fromCharCode(...d.subarray(i,Math.min(e,i+8192)));return btoa(s)+(e<d.length?'+more':'')})()",
            ) { r ->
                val text = r.trim('"')
                val more = text.endsWith("+more")
                runCatching { out.write(Base64.decode(text.removeSuffix("+more"), Base64.DEFAULT)) }.onFailure { b.say("Couldn’t save the file."); return@evaluateJavascript }
                if (more) pull(at + slice, type) else finish(type)
            }
        }
        fun wait() {
            web.evaluateJavascript("window.$name?(window.$name.e?'!':'='+window.$name.t+'|'+window.$name.n):''") { r ->
                val s = runCatching { BroJson.decodeFromString(String.serializer(), r) }.getOrDefault("")
                when {
                    s.startsWith("=") -> { chosen = s.substringAfter('|').ifBlank { null }; pull(0, s.drop(1).substringBefore('|')) }
                    s == "!" || ++tries > 100 || web.url?.startsWith(origin) != true -> b.say("Couldn’t save the file.")
                    else -> Browser.main.postDelayed(::wait, 100)
                }
            }
        }
        wait()
    }

    private fun quote(s: String) = BroJson.encodeToString(String.serializer(), s)

    private companion object {
        /** WebView doesn't say what name a page gave a file it made itself (<a download="…">): note it. */
        const val NAME_BLOBS = """(()=>{const m=new Map(),k=Symbol.for('bro.names');Object.defineProperty(window,k,{value:m});
const note=a=>{try{if(a&&a.download&&a.href.startsWith('blob:'))m.set(a.href,String(a.download).slice(0,200))}catch{}};
addEventListener('click',e=>note(e.composedPath().find(x=>x.localName==='a')),true);
const c=HTMLElement.prototype.click;HTMLAnchorElement.prototype.click=function click(){note(this);return c.call(this)};
const d=EventTarget.prototype.dispatchEvent;HTMLAnchorElement.prototype.dispatchEvent=function dispatchEvent(e){if(e&&e.type==='click')note(this);return d.call(this,e)}})()"""

        val MEDIA = Regex("\\.(m3u8|mpd|mp4|webm|m4v|mov)$", RegexOption.IGNORE_CASE)
    }
}

interface FileChooserHost { fun chooseFiles(intent: Intent, callback: ValueCallback<Array<Uri>>): Boolean }
