package app.bro.browser.browser

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.Intent
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.View
import android.webkit.WebView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.bro.browser.data.*
import app.bro.browser.MainActivity
import app.bro.browser.downloads.DownloadManager
import app.bro.browser.downloads.DownloadRequest
import app.bro.browser.media.MediaService
import app.bro.browser.media.Playing
import app.bro.browser.media.Speaker
import app.bro.browser.offline.OfflineManager
import app.bro.browser.sync.SyncManager
import app.bro.browser.sync.parsePairingLink
import app.bro.browser.web.AdBlock
import app.bro.browser.web.cleanLink
import app.bro.browser.web.hostOf
import app.bro.browser.web.resolveInput
import app.bro.browser.web.secureVersion
import app.bro.browser.web.siteOf
import app.bro.browser.web.translateCode
import app.bro.browser.web.translated
import app.bro.browser.web.untranslated
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.lang.ref.WeakReference
import java.util.UUID

enum class Screen { Browse, Tabs, Library, Settings }
enum class LibraryView(val title: String) { Bookmarks("Bookmarks"), History("History"), Sessions("Sessions"), Downloads("Downloads"), Offline("Offline"), Devices("Devices") }

private class Closed(val tab: SessionTab, val state: Bundle?, val index: Int)

class Notice(val text: String, val button: String?, val action: () -> Unit)

/** The whole browser: tabs, their pages and every service. Lives as long as the process. */
class Browser(val app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val stores = Stores(File(app.filesDir, "data"))
    val prefs: Prefs get() = stores.prefs.value
    val adblock = AdBlock(File(app.filesDir, "adblock"), scope, prefs.adblock, prefs.hideCookieNotices)
    val icons = Favicons(File(app.cacheDir, "icons"))
    val downloads = DownloadManager(this)
    val offline = OfflineManager(this)
    val sync = SyncManager(this)
    private val pages = Pages(this)
    val speaker = Speaker(this)
    val lock = AppLock(this)

    val tabs = mutableStateListOf<Tab>()
    val groups = mutableStateMapOf<String, TabGroupInfo>()
    var activeId by mutableIntStateOf(-1)
        private set
    /** The tab beside / below the active one in split view. */
    var splitId by mutableStateOf<Int?>(null)
        private set
    var splitRatio by mutableFloatStateOf(0.5f)

    var screen by mutableStateOf(Screen.Browse)
    var libraryView by mutableStateOf(LibraryView.Bookmarks)
    var editingAddress by mutableStateOf(false)
    var finding by mutableStateOf(false)
    var palette by mutableStateOf(false)
    var panel by mutableStateOf<WebPanel?>(null)
    /** Kept running after they close, so chats stay signed in and up to date. */
    val panelViews = HashMap<String, TabView>()
    var fullscreen by mutableStateOf<View?>(null)
    var exitFullscreen: (() -> Unit)? = null
    var pip by mutableStateOf(false)
    var pressed by mutableStateOf<LinkTarget?>(null)
    val prompts = mutableStateListOf<Prompt>()
    var notice by mutableStateOf<Notice?>(null)

    /** What makes sound right now, if anything does. */
    var playing by mutableStateOf<Playing?>(null)
    /** Bro is off screen and a page or article plays on. */
    var inBackground by mutableStateOf(false)
        private set
    /** Site settings made in private tabs: gone with them. */
    private val privateSites = java.util.concurrent.ConcurrentHashMap<String, SiteSettings>()
    /** Hosts that have no https (until Bro closes). */
    private val plainHosts = HashSet<String>()

    private val closed = ArrayDeque<Closed>()
    var canReopen by mutableStateOf(false)
        private set
    private var nextId = 1
    private var saveJob: Job? = null
    private var activityRef = WeakReference<Activity>(null)
    val activity: Activity? get() = activityRef.get()
    var foreground = false
        private set

    val active: Tab? get() = tabs.find { it.id == activeId }
    val split: Tab? get() = splitId?.let { id -> tabs.find { it.id == id } }
    /** Whose bookmarks and history are on screen, and where new tabs open. */
    val profileId: String get() = active?.takeIf { !it.private }?.profileId ?: stores.profile(stores.profiles.value.current).id
    val library: Library get() = stores.library(profileId)

    init {
        WebProfiles.cleanUp(stores.profiles.value.profiles.map { it.id }.toSet())
        adblock.load()
        downloads.init()
        offline.init()
        val last = stores.last.value
        if (prefs.restoreTabs && last.tabs.isNotEmpty()) restore(last.tabs, last.active) else newTab()
        sync.init()
        scope.launch {
            while (isActive) {
                delay(60_000)
                sleepIdle()
            }
        }
    }

    // --- Activity ----------------------------------------------------------------

    fun attach(a: Activity) {
        activityRef = WeakReference(a)
        (tabs.mapNotNull { it.view } + panelViews.values).forEach { it.rebase(a) }
    }

    fun detach(a: Activity) {
        if (activity !== a) return
        activityRef = WeakReference(null)
        (tabs.mapNotNull { it.view } + panelViews.values).forEach { it.rebase(app) }
    }

    fun onResume() {
        foreground = true
        inBackground = false
        shown().forEach { it.view?.web?.onResume() }
        sync.onForeground()
    }

    fun onPause() {
        foreground = false
        val p = playing
        if (p != null && p.on && (p.spoken || prefs.backgroundPlay) && activity?.isInPictureInPictureMode != true) {
            inBackground = true
            if (!MediaService.start(this)) inBackground = false
        }
        stores.flush()
        sync.onBackground()
    }

    /** Off screen altogether, not just behind a dialog. */
    fun onStop() {
        val p = playing
        if (p != null && p.on && !p.spoken && !inBackground && activity?.isInPictureInPictureMode != true && activity?.isChangingConfigurations != true) p.controls.pause()
    }

    fun trimMemory() = tabs.filter { it.view != null && it !in shown() && !it.private }.forEach(::sleep)

    private fun shown() = listOfNotNull(active, split)

    /** A line at the bottom of the screen for a few seconds, with a button if there's something to do about it. */
    fun say(text: String, button: String? = null, action: () -> Unit = {}) { notice = Notice(text, button, action) }

    // --- Sound -----------------------------------------------------------------------

    /** Does this tab's page keep running while Bro is off screen? */
    internal fun staysAwake(tab: Tab) = inBackground && playing.let { it != null && !it.spoken && it.tabId == tab.id }

    fun backgroundEnded() {
        if (!inBackground) return
        val t = playing?.takeIf { !it.spoken }?.let { p -> tabs.find { it.id == p.tabId } }
        inBackground = false
        t?.view?.web?.rest()
    }

    internal fun stopped(source: Any) { if (playing?.source === source) playing = null }
    private fun quiet(tab: Tab) { if (playing?.let { !it.spoken && it.tabId == tab.id } == true) playing = null }

    /** From the notification: to the tab that makes the sound. */
    fun showPlaying() { playing?.let { p -> tabs.find { it.id == p.tabId } }?.let { activate(it); screen = Screen.Browse } }

    fun listen(tab: Tab? = active) {
        val t = tab ?: return
        if (speaker.tab === t) return speaker.stop()
        val web = t.view?.web ?: return
        pages.text(web) { a -> if (a == null) say("No article found on this page.") else speaker.start(t, a.title, a.paragraphs, a.lang) }
    }

    // --- Site settings ---------------------------------------------------------------

    private fun siteKey(url: String) = siteOf(hostOf(url))

    /** Choices for the page at `url`. Any thread. */
    fun site(url: String, private: Boolean): SiteSettings {
        val k = siteKey(url)
        return (if (private) privateSites[k] else null) ?: stores.sites.value[k] ?: SiteSettings()
    }

    /** What exactly this host may use (camera…): never shared with its neighbours. */
    fun allowed(url: String, private: Boolean): SiteSettings {
        val k = "=" + hostOf(url)
        return (if (private) privateSites[k] else null) ?: stores.sites.value[k] ?: SiteSettings()
    }

    fun setSite(url: String, private: Boolean, exact: Boolean = false, fn: (SiteSettings) -> SiteSettings) {
        val k = if (exact) "=" + hostOf(url) else siteKey(url)
        val now = fn(if (exact) allowed(url, private) else site(url, private))
        if (private) privateSites[k] = now
        else stores.sites.update { if (now.isDefault) it - k else it + (k to now) }
    }

    fun forgetSite(key: String) = stores.sites.update { it - key }

    fun adsAllowed(url: String, private: Boolean) = site(url, private).ads == false
    fun isDesktop(tab: Tab) = site(tab.url, tab.private).desktop ?: tab.desktop

    /** Sign out of one site and forget what it stored. */
    fun clearSite(tab: Tab) {
        val done = WebProfiles.clearSite(tab.private, tab.profileId, siteKey(tab.url)) { reload(tab) }
        say(if (done) "Cookies and data of ${siteKey(tab.url)} deleted" else "Update Android System WebView to clear one site. Settings can clear them all.")
    }

    /** What an address becomes before it's opened: without tracking, and secure if it can be. */
    internal fun address(url: String, tab: Tab): String {
        var u = if (prefs.cleanLinks) cleanLink(url) else url
        tab.upgraded = null
        if (prefs.httpsFirst && hostOf(u) !in plainHosts) secureVersion(u)?.let { u = it; tab.upgraded = hostOf(it) }
        return u
    }

    internal fun allowPlain(host: String) { plainHosts += host }

    fun translate(tab: Tab? = active) {
        val t = tab ?: return
        val original = untranslated(t.url)
        load(t, original ?: translated(t.url, prefs.translateTo.ifEmpty { translateCode(java.util.Locale.getDefault().toLanguageTag()) }))
    }

    // --- Tabs ----------------------------------------------------------------------

    fun newTab(
        url: String = "", private: Boolean = false, profileId: String = this.profileId, background: Boolean = false,
        after: Tab? = null, opener: Tab? = null, editAddress: Boolean = false,
    ): Tab {
        if (private) lock.privateTabOpens()
        if (private && !WebProfiles.supported) {
            say("Private tabs need a newer Android System WebView. Update it in the Play Store.")
            return active ?: newTab()
        }
        val tab = Tab(nextId++, private, if (private) DEFAULT_PROFILE else stores.profile(profileId).id)
        tab.desktop = prefs.desktopSites
        tab.opener = opener?.id
        val near = after ?: opener
        if (near != null && !near.pinned) tab.groupId = near.groupId
        val at = near?.let { tabs.indexOf(it) + 1 }?.takeIf { it > 0 } ?: tabs.size
        tabs.add(maxOf(at, tabs.count { it.pinned }), tab)
        if (url.isNotEmpty()) load(tab, url)
        if (!background || active == null) {
            activate(tab)
            screen = Screen.Browse
            editingAddress = editAddress
        }
        changed()
        return tab
    }

    fun activate(tab: Tab) {
        val before = shown()
        active?.let(::snapshotThumb)
        if (tab.id == splitId) splitId = activeId.takeIf { it != tab.id }
        else if (splitId != null && tab.id != activeId) splitId = null
        activeId = tab.id
        tab.lastUsed = System.currentTimeMillis()
        finding = false
        editingAddress = false
        wake(tab)
        for (t in before) if (t !in shown()) { t.lastUsed = System.currentTimeMillis(); if (!t.isPlaying) t.view?.web?.onPause() }
        shown().forEach { it.view?.web?.onResume() }
        if (!tab.private && stores.profiles.value.current != tab.profileId) stores.profiles.update { it.copy(current = tab.profileId) }
        changed()
    }

    private val Tab.isPlaying: Boolean get() = view != null && (media.isNotEmpty() || playing.let { it != null && it.on && it.tabId == id })

    fun activateOffset(by: Int) {
        val i = tabs.indexOfFirst { it.id == activeId }
        if (i >= 0) activate(tabs[(i + by + tabs.size) % tabs.size])
    }

    fun close(tab: Tab) {
        val i = tabs.indexOf(tab)
        if (i < 0) return
        if (!tab.private && isWeb(tab.url)) {
            closed.addLast(Closed(sessionTab(tab), Bundle().takeIf { b -> tab.view?.web?.saveState(b) != null } ?: tab.saved, i))
            while (closed.size > 30) closed.removeFirst()
            canReopen = true
        }
        tabs.removeAt(i)
        if (splitId == tab.id) splitId = null
        discard(tab)
        dropEmptyGroups()
        if (speaker.tab === tab) speaker.stop()
        if (tab.private && tabs.none { it.private }) { WebProfiles.endPrivate(); privateSites.clear() }
        if (activeId == tab.id) {
            val next = tabs.find { it.id == splitId } ?: tabs.find { it.id == tab.opener }
                ?: tabs.filterIndexed { j, t -> t.private == tab.private && (j == i || j == i - 1) }.firstOrNull() ?: tabs.getOrNull(minOf(i, tabs.size - 1))
            splitId = null
            if (next != null) activate(next) else newTab()
        }
        changed()
    }

    fun closeAll(list: List<Tab>) = list.toList().forEach(::close)

    fun reopen() {
        val c = closed.removeLastOrNull() ?: return
        canReopen = closed.isNotEmpty()
        val tab = Tab(nextId++, false, stores.profile(c.tab.profileId).id)
        fill(tab, c.tab)
        tab.saved = c.state
        tabs.add(c.index.coerceIn(0, tabs.size), tab)
        activate(tab)
        screen = Screen.Browse
    }

    fun duplicate(tab: Tab) {
        val t = newTab(private = tab.private, profileId = tab.profileId, after = tab)
        val state = Bundle()
        if (tab.view?.web?.saveState(state) != null) {
            t.url = tab.url; t.title = tab.title; t.icon = tab.icon; t.desktop = tab.desktop
            t.saved = state
            wake(t)
        } else if (tab.url.isNotEmpty()) load(t, tab.url)
    }

    fun move(tab: Tab, to: Int) {
        val i = tabs.indexOf(tab)
        if (i < 0) return
        tabs.removeAt(i)
        val pins = tabs.count { it.pinned }
        tabs.add(if (tab.pinned) to.coerceIn(0, pins) else to.coerceIn(pins, tabs.size), tab)
        changed()
    }

    fun setPinned(tab: Tab, on: Boolean) {
        tab.pinned = on
        if (on) tab.groupId = null
        dropEmptyGroups()
        move(tab, tabs.count { it.pinned && it !== tab })
    }

    fun setMuted(tab: Tab, on: Boolean) {
        tab.muted = on
        tab.view?.web?.let { if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) WebViewCompat.setAudioMuted(it, on) }
    }

    fun setDesktop(tab: Tab, on: Boolean) {
        tab.desktop = on
        if (site(tab.url, tab.private).desktop != null) setSite(tab.url, tab.private) { it.copy(desktop = on) }
        refreshSite(tab)
    }

    /** A setting of its site changed: show the page with it. */
    fun refreshSite(tab: Tab) = tab.view?.web?.let { pages.applySite(it, tab, tab.url); it.reload() } ?: Unit

    // --- Groups ----------------------------------------------------------------------

    fun newGroup(tab: Tab): TabGroupInfo {
        val used = groups.values.map { it.color }
        val g = TabGroupInfo(UUID.randomUUID().toString(), "", GROUP_COLORS.keys.firstOrNull { it !in used } ?: "blue")
        groups[g.id] = g
        addToGroup(tab, g.id)
        return g
    }

    fun addToGroup(tab: Tab, id: String?) {
        tab.pinned = false
        tab.groupId = id
        val last = if (id == null) -1 else tabs.indexOfLast { it !== tab && it.groupId == id }
        if (last >= 0) move(tab, if (tabs.indexOf(tab) < last) last else last + 1)
        dropEmptyGroups()
        changed()
    }

    fun updateGroup(id: String, name: String? = null, color: String? = null, collapsed: Boolean? = null) {
        val g = groups[id] ?: return
        groups[id] = g.copy(name = name ?: g.name, color = color ?: g.color, collapsed = collapsed ?: g.collapsed)
        changed()
    }

    private fun dropEmptyGroups() = groups.keys.toList().filter { id -> tabs.none { it.groupId == id } }.forEach { groups.remove(it) }

    // --- Split view ------------------------------------------------------------------

    fun splitWith(tab: Tab) {
        if (tab.id == activeId) return
        splitId = tab.id
        wake(tab)
        tab.view?.web?.onResume()
        screen = Screen.Browse
    }

    fun toggleSplit() {
        if (splitId != null) {
            val t = split
            splitId = null
            t?.view?.web?.onPause()
            return
        }
        val a = active ?: return
        val i = tabs.indexOf(a)
        val other = tabs.filter { it !== a && it.private == a.private }.minByOrNull { kotlin.math.abs(tabs.indexOf(it) - i) }
        splitWith(other ?: newTab(private = a.private, background = true))
    }

    // --- Loading -----------------------------------------------------------------------

    /** Address bar input: a search, a keyword search or an address. */
    fun submit(input: String, tab: Tab? = active) {
        val url = resolveInput(input, stores.search.value)
        editingAddress = false
        if (tab == null || url.isEmpty()) return
        open(url, tab)
    }

    fun open(url: String, tab: Tab? = active) {
        val t = tab ?: newTab()
        when {
            url.startsWith("bro://", true) -> openInternal(url)
            isWeb(url) || url.startsWith("about:") || url.startsWith("view-source:") || url.startsWith("data:") -> load(t, url)
            url.startsWith("magnet:", true) || url.startsWith("intent:", true) -> openExternal(url, t)
            else -> say("Bro can’t open that kind of address here.")
        }
    }

    private fun openInternal(url: String) {
        parsePairingLink(url)?.let { prompts += Prompt.Pair_(it); return }
        val v = LibraryView.entries.find { url.startsWith("bro://${it.name}", true) }
        if (v != null) showLibrary(v) else say("Unknown Bro page.")
    }

    fun showLibrary(v: LibraryView) {
        libraryView = v
        screen = Screen.Library
    }

    /** `ready`: address() has already been over it. */
    internal fun load(tab: Tab, url: String, ready: Boolean = false) {
        tab.error = null
        tab.reader = null
        if (tab.view == null) {
            tab.url = url
            tab.saved = null
            tab.view = pages.create(tab)
        }
        val web = tab.view!!.web
        val to = if (ready) url else address(url, tab)
        pages.applySite(web, tab, to)
        web.loadUrl(to)
        tab.upgraded?.let { host -> scope.launch { delay(12_000); if (tab.upgraded == host && tab.view?.web === web) { web.stopLoading(); pages.noSecurePage(tab, host, to) } } }
    }

    /** A page saved for offline, from Bro's own folder. */
    fun openSavedPage(file: File, title: String) {
        val t = newTab(private = false)
        t.title = title
        t.view = pages.create(t, localFiles = true)
        t.view!!.web.loadUrl(Uri.fromFile(file).toString())
    }

    /** Give a sleeping tab its page back. */
    private fun wake(tab: Tab) {
        if (tab.view != null || tab.url.isEmpty()) return
        val v = pages.create(tab)
        tab.view = v
        pages.applySite(v.web, tab, tab.url)
        val state = tab.saved
        tab.saved = null
        if (state == null || v.web.restoreState(state) == null) v.web.loadUrl(tab.url)
    }

    fun sleep(tab: Tab) {
        if (tab in shown() || tab.view == null || !isWeb(tab.url)) return
        val b = Bundle()
        tab.saved = b.takeIf { tab.view?.web?.saveState(it) != null }
        discard(tab)
    }

    private fun sleepIdle() {
        val after = prefs.tabSleepMinutes * 60_000L
        if (after <= 0) return
        val now = System.currentTimeMillis()
        tabs.filter { !it.pinned && it !in shown() && playing?.tabId != it.id && now - it.lastUsed > after }.forEach(::sleep)
    }

    /** The page's process died (low memory, usually): reload it when it's looked at. */
    internal fun onCrashed(tab: Tab) {
        discard(tab)
        if (tab in shown()) wake(tab)
    }

    private fun discard(tab: Tab) {
        val v = tab.view ?: return
        tab.view = null
        quiet(tab)
        tab.loading = false
        destroy(v, tab.private)
    }

    private fun destroy(v: TabView, private: Boolean) {
        (v.parent as? android.view.ViewGroup)?.removeView(v)
        runCatching {
            v.web.stopLoading()
            if (private) v.web.clearCache(true)
            v.web.destroy()
        }
    }

    fun back(): Boolean {
        val t = active ?: return false
        if (t.reader != null) { t.reader = null; return true }
        if (t.error != null && t.view?.web?.canGoBack() != true) { t.error = null; if (t.url.isEmpty()) return true }
        if (t.view?.web?.canGoBack() == true) { t.error = null; t.view!!.web.goBack(); return true }
        if (t.opener != null && tabs.any { it.id == t.opener }) { close(t); return true }
        return false
    }

    fun forward() { active?.view?.web?.goForward() }

    fun reload(tab: Tab? = active) {
        val t = tab ?: return
        val e = t.error
        t.error = null
        if (e != null) load(t, e.url) else t.view?.web?.reload()
    }

    fun home() {
        val t = active ?: return
        discard(t)
        t.url = ""; t.title = ""; t.icon = null; t.error = null; t.reader = null; t.canBack = false; t.canForward = false
        t.media.clear()
        changed()
    }

    // --- Pages' requests ------------------------------------------------------------------

    /** window.open(): the new tab must share the opener's profile. */
    internal fun openWindow(opener: Tab, message: Message): Boolean {
        val tab = newTab(private = opener.private, profileId = opener.profileId, opener = opener, background = true)
        tab.view = pages.create(tab)
        (message.obj as WebView.WebViewTransport).webView = tab.view!!.web
        message.sendToTarget()
        activate(tab)
        return true
    }

    private fun askTorrent(name: String, otherLabel: String?, other: () -> Unit, start: () -> Unit) {
        if (prompts.any { it is Prompt.Torrent }) return
        prompts += Prompt.Torrent(name.take(200), otherLabel, other) { (activity as? MainActivity)?.askNotifications(); start() }
    }

    /** A .torrent file another app handed over. */
    fun openTorrentFile(uri: Uri) {
        scope.launch {
            val read = withContext(Dispatchers.IO) { runCatching { app.contentResolver.openInputStream(uri)!!.use { it.readBytes() }.let { it to downloads.torrents.aboutFile(it).name } } }
            val (bytes, name) = read.getOrNull() ?: return@launch say("That torrent can’t be read.")
            askTorrent(name, null, {}) { downloads.addTorrent("file:$name", bytes) }
        }
    }

    /** `leave`: to another app, even if Bro could do it. */
    fun openExternal(url: String, tab: Tab, leave: Boolean = false) {
        if (url.startsWith("magnet:", true) && prefs.torrents && !leave) {
            val name = runCatching { Uri.parse("x://y/?" + url.substringAfter('?')).getQueryParameter("dn") }.getOrNull()
            return askTorrent(name?.takeIf { it.isNotBlank() } ?: "a magnet link", "Another app", { openExternal(url, tab, leave = true) }) {
                downloads.addTorrent(url, null, tab.url.takeIf(::isWeb), tab.private, tab.profileId)
            }
        }
        val intent = runCatching {
            if (url.startsWith("intent:", true)) Intent.parseUri(url, Intent.URI_INTENT_SCHEME) else Intent(Intent.ACTION_VIEW, Uri.parse(url))
        }.getOrNull() ?: return
        // A page may ask for an app that opens links, never for a particular private screen of one.
        intent.addCategory(Intent.CATEGORY_BROWSABLE)
        intent.component = null
        intent.selector = null
        intent.flags = Intent.FLAG_ACTIVITY_NEW_TASK
        val web = intent.getStringExtra("browser_fallback_url")?.takeIf(::isWeb)
        val app = app.packageManager.resolveActivity(intent, 0)?.takeIf { it.activityInfo.packageName != this.app.packageName }
        if (app == null) {
            if (web != null) load(tab, web) else say("No app on this phone opens that link.")
            return
        }
        if (prompts.any { it is Prompt.OpenApp }) return
        val name = app.loadLabel(this.app.packageManager).toString().takeIf { app.activityInfo.packageName != "android" } ?: "another app"
        prompts += Prompt.OpenApp(name, intent, web?.let { { load(tab, it) } })
    }

    fun download(tab: Tab?, url: String, mime: String? = null, disposition: String? = null, name: String? = null, size: Long = -1) {
        val private = tab?.private ?: false
        val profile = tab?.profileId ?: profileId
        val req = DownloadRequest(
            url = url, mime = mime, disposition = disposition, name = name, size = size, referer = tab?.url?.takeIf(::isWeb),
            cookies = WebProfiles.cookies(private, profile).getCookie(url), userAgent = tab?.view?.web?.settings?.userAgentString ?: pages.mobileUserAgent,
            private = private, profileId = profile,
        )
        (activity as? MainActivity)?.askNotifications()
        when {
            url.startsWith("blob:") -> tab?.view?.web?.let { pages.readBlob(it, url, req) }
            prefs.torrents && isWeb(url) && (mime?.startsWith("application/x-bittorrent") == true || downloads.nameFor(req).endsWith(".torrent", true)) ->
                askTorrent(downloads.nameFor(req).removeSuffix(".torrent"), "Save the .torrent file", { save(req) }) { downloads.addTorrentFrom(req) }
            else -> save(req)
        }
    }

    private fun save(req: DownloadRequest) { if (prefs.askWhereToSave) prompts += Prompt.Download(req) else downloads.start(req) }

    /** An unfinished download goes on from another address; `done` gets an error or null. */
    fun continueDownload(id: String, url: String, done: (String?) -> Unit) {
        val d = downloads.get(id) ?: return
        scope.launch { done(downloads.continueWith(id, url, runCatching { WebProfiles.cookies(d.private, d.profileId).getCookie(url.trim()) }.getOrNull())) }
    }

    // --- Tools ------------------------------------------------------------------------------

    fun toggleReader(tab: Tab? = active) {
        val t = tab ?: return
        if (t.reader != null) { t.reader = null; return }
        val web = t.view?.web ?: return
        pages.article(web, t.url) { html -> if (html == null) say("No article found on this page.") else t.reader = html }
    }

    fun find(text: String) { active?.view?.web?.findAllAsync(text) }
    fun findNext(forward: Boolean) { active?.view?.web?.findNext(forward) }
    fun stopFind() { finding = false; active?.view?.web?.clearMatches() }

    fun toggleBookmark(tab: Tab? = active) {
        val t = tab ?: return
        if (!isWeb(t.url)) return
        val on = stores.library(t.profileId).toggleBookmark(t.url, t.title)
        say(if (on) "Bookmarked" else "Bookmark removed")
        sync.soon()
    }

    fun setAdblock(on: Boolean) {
        stores.prefs.update { it.copy(adblock = on) }
        adblock.setEnabled(on)
        tabs.forEach { t -> t.view?.let { pages.applySite(it.web, t, t.url) } }
        active?.view?.web?.reload()
    }

    /** Text size / dark pages changed. */
    fun applyPageSettings() {
        panelViews.values.forEach { pages.applySettings(it.web.settings) }
        tabs.forEach { t -> t.view?.let { pages.applySettings(it.web.settings, site(t.url, t.private).textZoom) } }
    }

    fun panelView(p: WebPanel): TabView = panelViews.getOrPut(p.id) { pages.createPanel(p) }

    fun closePanelView(id: String) {
        if (panel?.id == id) panel = null
        panelViews.remove(id)?.let { destroy(it, false) }
    }

    fun addPanel(tab: Tab? = active) {
        val t = tab ?: return
        if (!isWeb(t.url)) return
        val host = hostOf(t.url)
        val have = stores.panels.value.find { hostOf(it.url) == host }
        val p = have ?: WebPanel(UUID.randomUUID().toString(), t.url, t.title.trim().take(40).ifBlank { host })
        if (have == null) stores.panels.update { it + p }
        panel = p
        sync.soon()
    }

    fun removeProfile(p: Profile) {
        if (p.id == DEFAULT_PROFILE) return
        closeAll(tabs.filter { it.profileId == p.id && !it.private })
        closed.removeAll { it.tab.profileId == p.id }
        canReopen = closed.isNotEmpty()
        WebProfiles.clear(false, p.id) // its folder goes at the next start
        stores.removeProfile(p.id)
        sync.soon()
    }

    // --- Sessions -----------------------------------------------------------------------------

    private fun sessionTab(t: Tab) = SessionTab(t.url, t.title, null, t.profileId, t.pinned.takeIf { it }, t.groupId?.let { groups[it] })

    /** Normal tabs only: private ones are never written anywhere. */
    fun openTabs(): List<SessionTab> = tabs.filter { !it.private && isWeb(it.url) }.map(::sessionTab)

    fun restore(list: List<SessionTab>, activeIndex: Int = 0) {
        val ids = HashMap<String, String>()
        val added = list.filter { isWeb(it.url) }.map { s ->
            Tab(nextId++, false, stores.profile(s.profileId).id).also { t ->
                // A reopened session gets groups of its own, apart from ones already open.
                val g = s.group?.let { g -> g.copy(id = ids.getOrPut(g.id) { if (groups.containsKey(g.id)) UUID.randomUUID().toString() else g.id }) }
                fill(t, s.copy(group = g))
            }
        }
        if (added.isEmpty()) { if (tabs.isEmpty()) newTab(); return }
        val pins = added.filter { it.pinned }
        tabs.addAll(tabs.count { it.pinned }, pins)
        tabs.addAll(added - pins.toSet())
        activate(added.getOrNull(activeIndex) ?: added[0])
        screen = Screen.Browse
    }

    private fun fill(t: Tab, s: SessionTab) {
        t.url = s.url
        t.title = s.title
        t.pinned = s.pinned == true
        t.desktop = prefs.desktopSites
        t.icon = icons.cached(s.url)
        s.group?.let { groups.putIfAbsent(it.id, it); t.groupId = it.id }
    }

    /** Something worth restoring changed: save it, a moment later. */
    internal fun changed() {
        saveJob?.cancel()
        saveJob = scope.launch {
            delay(300)
            val list = tabs.filter { !it.private && isWeb(it.url) }
            stores.last.set(LastSession(list.map(::sessionTab), maxOf(0, list.indexOfFirst { it.id == activeId })))
        }
    }

    /** A small picture of the page for the tab grid (in memory only). */
    fun snapshotThumb(tab: Tab) {
        val v = tab.view?.web ?: return
        if (v.width <= 0 || v.height <= 0 || tab.error != null) return
        val scale = 360f / v.width
        runCatching {
            val b = Bitmap.createBitmap(360, minOf(480, (v.height * scale).toInt().coerceAtLeast(1)), Bitmap.Config.RGB_565)
            Canvas(b).apply { scale(scale, scale); translate(-v.scrollX.toFloat(), -v.scrollY.toFloat()) }.also(v::draw)
            tab.thumb = b
        }
    }

    // --- Boss key --------------------------------------------------------------------------------

    /** Gone at once: off the screen and out of the recent-apps list; reopening brings it all back. */
    fun bossKey() {
        if (prefs.clearOnBossKey) closeAll(tabs.filter { it.private })
        speaker.stop()
        playing?.controls?.pause()
        lock.now()
        tabs.forEach { it.view?.web?.evaluateJavascript("document.querySelectorAll('video,audio').forEach(m => m.pause())", null) }
        stores.flush()
        activity?.finishAndRemoveTask()
    }

    companion object {
        @SuppressLint("StaticFieldLeak") // the application context, for as long as the process
        private var instance: Browser? = null
        fun get(app: Application): Browser {
            check(Looper.myLooper() == Looper.getMainLooper())
            return instance ?: Browser(app).also { instance = it }
        }
        val running: Browser? get() = instance
        val main = Handler(Looper.getMainLooper())
    }
}

internal fun newWrapper(b: Browser) = MutableContextWrapper(b.activity ?: b.app)
