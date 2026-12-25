package app.bro.browser.ui

import android.annotation.SuppressLint
import android.print.PrintAttributes
import android.print.PrintManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.*
import androidx.compose.material.icons.automirrored.outlined.*
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.LibraryView
import app.bro.browser.browser.PageError
import app.bro.browser.browser.Screen
import app.bro.browser.browser.Tab
import app.bro.browser.data.Prefs
import app.bro.browser.data.isWeb
import app.bro.browser.offline.OfflineWhat
import app.bro.browser.web.cleanLink
import app.bro.browser.web.displayHost
import app.bro.browser.web.prettyUrl
import app.bro.browser.web.resolveInput
import app.bro.browser.web.untranslated
import androidx.compose.ui.graphics.Color

@Composable
fun BrowseScreen(b: Browser, act: MainActivity, prefs: Prefs) {
    var menu by remember(b.active?.id) { mutableStateOf(false) } // a link from another app closes it
    var saving by remember(b.active?.id) { mutableStateOf(false) }
    val tab = b.active
    val browsing = b.screen == Screen.Browse
    var site by remember(b.active?.id, b.active?.url) { mutableStateOf(false) }

    BackHandler(browsing) { if (!b.back()) act.moveTaskToBack(true) }
    if (b.pip && b.fullscreen == null) { // only the page, for picture-in-picture
        tab?.view?.let { Host(it, Modifier.fillMaxSize()) }
        return
    }

    Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
        val bar = @Composable { Toolbar(b, tab, prefs.barAtBottom, { site = true }) { menu = true } }
        if (!prefs.barAtBottom) bar()
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val other = b.split
            if (tab != null && other != null) SplitView(b, tab, other, maxWidth > maxHeight) else if (tab != null) Page(b, tab, Modifier.fillMaxSize())
        }
        if (b.finding && tab != null) FindBar(b, tab)
        if (b.speaker.tab != null) SpeakBar(b)
        if (prefs.barAtBottom) bar()
    }

    if (b.editingAddress && browsing) AddressEditor(b, act, tab)
    b.panel?.let { PanelScreen(b, it) }
    if (menu && tab != null) MainMenu(b, act, tab, { menu = false }) { saving = true }
    if (site && tab != null && isWeb(tab.url)) SiteSheet(b, tab) { site = false }
    if (saving && tab != null) SaveOfflineSheet(b, act, tab) { saving = false }
    if (b.palette) Palette(b, act)
}

// --- Toolbar -------------------------------------------------------------------------------

@Composable
private fun Toolbar(b: Browser, tab: Tab?, bottom: Boolean, site: () -> Unit, menu: () -> Unit) = Column {
    val c = MaterialTheme.colorScheme
    if (bottom) Progress(tab)
    Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton({ b.home() }) { Icon(Icons.Outlined.Home, "Start page") }
        Row(
            Modifier.weight(1f).height(42.dp).clip(RoundedCornerShape(21.dp)).background(c.surfaceContainer)
                .clickable(onClickLabel = "Edit address") { b.editingAddress = true }
                .pointerInput(tab?.id) { // swipe along the bar: next / previous tab
                    var dx = 0f
                    detectHorizontalDragGestures(onDragStart = { dx = 0f }, onDragEnd = { if (dx > 120) b.activateOffset(-1) else if (dx < -120) b.activateOffset(1) }) { _, d -> dx += d }
                }.padding(end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val url = tab?.url.orEmpty()
            Box(Modifier.fillMaxHeight().width(38.dp).then(if (isWeb(url)) Modifier.clickable(onClickLabel = "Site settings", onClick = site) else Modifier), Alignment.Center) { when {
                tab?.private == true -> Icon(Icons.Filled.VisibilityOff, "Private tab", Modifier.size(18.dp), tint = c.primary)
                url.isEmpty() -> Icon(Icons.Filled.Search, null, Modifier.size(18.dp), tint = c.onSurfaceVariant)
                url.startsWith("https://") -> Icon(Icons.Filled.Lock, "Secure connection", Modifier.size(15.dp), tint = c.onSurfaceVariant)
                url.startsWith("http://") -> Icon(Icons.Filled.LockOpen, "Not secure", Modifier.size(16.dp), tint = c.error)
                else -> Icon(Icons.Filled.Description, null, Modifier.size(16.dp), tint = c.onSurfaceVariant)
            } }
            val profiles by b.stores.profiles.flow.collectAsState()
            if (tab != null && !tab.private && profiles.profiles.size > 1) {
                val p = b.stores.profile(tab.profileId)
                Box(Modifier.size(9.dp).clip(CircleShape).background(hexColor(p.color)).semantics { contentDescription = "${p.name} profile" })
                Spacer(Modifier.width(8.dp))
            }
            Text(
                if (url.isEmpty()) "Search or type a URL" else if (isWeb(url)) displayHost(url) else tab!!.label,
                Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis, color = if (url.isEmpty()) c.onSurfaceVariant else c.onSurface, fontSize = 15.sp,
            )
            if (url.isNotEmpty() && tab != null) IconButton({ if (tab.loading) tab.view?.web?.stopLoading() else b.reload(tab) }, Modifier.size(40.dp)) {
                Icon(if (tab.loading) Icons.Filled.Close else Icons.Filled.Refresh, if (tab.loading) "Stop" else "Reload", Modifier.size(20.dp), tint = c.onSurfaceVariant)
            }
        }
        IconButton({ tab?.let(b::snapshotThumb); b.screen = Screen.Tabs }) {
            val n = b.tabs.count { it.private == (tab?.private == true) }
            Box(Modifier.size(23.dp).border(2.dp, c.onSurface, RoundedCornerShape(6.dp)).semantics { contentDescription = "Tabs: $n open" }, Alignment.Center) {
                Text(if (n > 99) ":D" else "$n", fontSize = 11.sp, fontWeight = FontWeight.Bold, lineHeight = 11.sp)
            }
        }
        IconButton(menu) { Icon(Icons.Filled.MoreVert, "Menu") }
    }
    if (!bottom) Progress(tab)
}

@Composable
private fun Progress(tab: Tab?) = Box(Modifier.fillMaxWidth().height(2.dp)) {
    if (tab?.loading == true && tab.url.isNotEmpty()) LinearProgressIndicator({ maxOf(0.08f, tab.progress / 100f) }, Modifier.fillMaxSize(), trackColor = Color.Transparent, drawStopIndicator = {})
    else HorizontalDivider(Modifier.align(Alignment.Center))
}

// --- The page -----------------------------------------------------------------------------------

@Composable
private fun Page(b: Browser, tab: Tab, modifier: Modifier) = Box(modifier) {
    val v = tab.view
    val error = tab.error
    val article = tab.reader
    when {
        tab.url.isEmpty() && v == null -> StartPage(b, tab)
        v != null -> Host(v, Modifier.fillMaxSize())
    }
    if (error != null) ErrorPage(b, tab, error)
    if (article != null) ReaderPage(b, tab, article)
}

@Composable
private fun SplitView(b: Browser, one: Tab, two: Tab, wide: Boolean) {
    var size by remember { mutableIntStateOf(1) }
    val c = MaterialTheme.colorScheme
    val bar = @Composable {
        Box(
            (if (wide) Modifier.fillMaxHeight().width(18.dp) else Modifier.fillMaxWidth().height(18.dp)).background(c.surfaceContainerHigh)
                .pointerInput(wide) { detectDragGestures { _, d -> b.splitRatio = (b.splitRatio + (if (wide) d.x else d.y) / size).coerceIn(0.2f, 0.8f) } },
            Alignment.Center,
        ) { Box((if (wide) Modifier.size(4.dp, 40.dp) else Modifier.size(40.dp, 4.dp)).clip(CircleShape).background(c.outline)) }
    }
    val half = @Composable { t: Tab, m: Modifier ->
        Column(m) {
            // The other half's address, and a way to make it the one the toolbar acts on.
            if (t === two) Row(Modifier.fillMaxWidth().height(34.dp).background(c.surfaceContainerLow).clickable { b.activate(t) }.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                SiteIcon(b, t.url, 16.dp, t.icon)
                Text(t.label, Modifier.weight(1f).padding(horizontal = 8.dp), maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 13.sp)
                Icon(Icons.Filled.Close, "Close split view", Modifier.size(20.dp).clickable { b.toggleSplit() })
            }
            Page(b, t, Modifier.weight(1f).fillMaxWidth())
        }
    }
    if (wide) Row(Modifier.fillMaxSize().onSizeChanged { size = it.width.coerceAtLeast(1) }) { half(one, Modifier.weight(b.splitRatio)); bar(); half(two, Modifier.weight(1 - b.splitRatio)) }
    else Column(Modifier.fillMaxSize().onSizeChanged { size = it.height.coerceAtLeast(1) }) { half(one, Modifier.weight(b.splitRatio)); bar(); half(two, Modifier.weight(1 - b.splitRatio)) }
}

@Composable
private fun ErrorPage(b: Browser, tab: Tab, e: PageError) = Column(
    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).verticalScroll(rememberScrollState()).padding(32.dp), Arrangement.Center,
) {
    var sure by remember(e) { mutableStateOf(false) }
    Icon(if (e.canProceed != null) Icons.Filled.GppBad else Icons.Outlined.CloudOff, null, Modifier.size(48.dp), tint = if (e.canProceed != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.outline)
    Spacer(Modifier.height(18.dp))
    Text(e.title, style = MaterialTheme.typography.headlineSmall)
    Spacer(Modifier.height(8.dp))
    Text(e.detail, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Spacer(Modifier.height(24.dp))
    if (e.canProceed == null) Button({ b.reload(tab) }) { Text("Try again") }
    else {
        Button({ if (!b.back()) b.home() }) { Text("Go back") }
        if (!sure) TextButton({ sure = true }) { Text("Advanced") }
        else {
            Text(e.warning, Modifier.padding(top = 12.dp), style = MaterialTheme.typography.bodySmall)
            TextButton(e.canProceed) { Text("Continue without protection", color = MaterialTheme.colorScheme.error) }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun ReaderPage(b: Browser, tab: Tab, html: String) = AndroidView(
    factory = { c ->
        // A page of its own with no way back into the site: only the reader's script runs in it.
        WebView(c).apply {
            app.bro.browser.browser.WebProfiles.attach(this, tab.private, tab.profileId)
            settings.javaScriptEnabled = true
            settings.allowFileAccess = false
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean { b.open(req.url.toString(), tab); return true }
                override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean { tab.reader = null; return true }
            }
            loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
        }
    },
    modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface),
    onRelease = { it.destroy() },
)

// --- Start page ------------------------------------------------------------------------------------

@Composable
private fun StartPage(b: Browser, tab: Tab) {
    val c = MaterialTheme.colorScheme
    val lib = b.stores.library(tab.profileId)
    val history by lib.history.flow.collectAsState()
    val marks by lib.bookmarks.flow.collectAsState()
    val remote by b.sync.remoteTabs.collectAsState()
    val panels by b.stores.panels.flow.collectAsState()
    val top = remember(history, marks) {
        val fixed = listOf("https://www.google.com/" to "Google", "https://www.youtube.com/" to "YouTube", "https://github.com/" to "GitHub")
        val often = history.groupBy { app.bro.browser.web.hostOf(it.url) }.entries.sortedByDescending { it.value.size }.map { (h, v) -> "https://$h/" to (h.removePrefix("www.").removePrefix("m.").substringBefore('.').replaceFirstChar(Char::uppercase)).also { _ -> v.size } }
        (often + fixed).distinctBy { app.bro.browser.web.siteOf(app.bro.browser.web.hostOf(it.first)) }.take(8)
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Spacer(Modifier.height(48.dp))
        Text("Bro", fontSize = 52.sp, fontWeight = FontWeight.ExtraBold, color = c.primary, letterSpacing = (-2).sp)
        val hidden = b.stores.prefs.flow.collectAsState().value.hideFromCapture
        Text(if (hidden) "Private browsing. Hidden from screen share." else "Private browsing.", color = c.onSurfaceVariant)
        Spacer(Modifier.height(24.dp))
        Row(Modifier.widthIn(max = 560.dp).fillMaxWidth().height(54.dp).clip(RoundedCornerShape(27.dp)).background(c.surfaceContainer).clickable { b.editingAddress = true }.padding(horizontal = 18.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Search, null, tint = c.onSurfaceVariant)
            Text("Search, or try “yt lofi”", Modifier.padding(start = 12.dp), color = c.onSurfaceVariant)
        }
        Spacer(Modifier.height(26.dp))
        if (tab.private) {
            Column(Modifier.widthIn(max = 560.dp).clip(RoundedCornerShape(16.dp)).background(c.surfaceContainer).padding(18.dp)) {
                Text("You’re in a private tab", fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(6.dp))
                Text("Pages you visit here aren’t saved to history, synced or restored next time. Cookies and site data are deleted when you close your last private tab. Ads are still blocked. Sites, your employer or your network can still see what you visit.", color = c.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
            }
            return@Column
        }
        for (row in top.chunked(4)) Row(Modifier.widthIn(max = 560.dp).fillMaxWidth()) {
            for ((url, name) in row) Tile(name, Modifier.weight(1f), { SiteIcon(b, url, 30.dp) }) { b.load(tab, url) }
            repeat(4 - row.size) { Spacer(Modifier.weight(1f)) }
        }
        if (panels.isNotEmpty()) {
            StartTitle("Panels")
            Row(Modifier.widthIn(max = 560.dp).fillMaxWidth().horizontalScroll(rememberScrollState())) { for (p in panels) Tile(p.title, Modifier.width(80.dp), { SiteIcon(b, p.url, 30.dp) }) { b.panel = p } }
        }
        remote.firstOrNull()?.let { d ->
            StartTitle("Open on ${d.name}")
            Column(Modifier.widthIn(max = 560.dp)) {
                for (t in d.tabs.take(4)) Row2(t.title.ifBlank { prettyUrl(t.url) }, prettyUrl(t.url), icon = { SiteIcon(b, t.url) }) { b.load(tab, t.url) }
                if (d.tabs.size > 4) TextButton({ b.showLibrary(LibraryView.Devices) }) { Text("All ${d.tabs.size} tabs") }
            }
        }
        if (marks.isNotEmpty()) {
            StartTitle("Bookmarks")
            Column(Modifier.widthIn(max = 560.dp)) {
                for (m in marks.take(5)) Row2(m.title, prettyUrl(m.url), icon = { SiteIcon(b, m.url) }) { b.load(tab, m.url) }
                if (marks.size > 5) TextButton({ b.showLibrary(LibraryView.Bookmarks) }) { Text("All bookmarks") }
            }
        }
        Spacer(Modifier.height(32.dp))
    }
}

@Composable
private fun StartTitle(text: String) = Text(text, Modifier.widthIn(max = 560.dp).fillMaxWidth().padding(top = 22.dp, bottom = 6.dp), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun Tile(name: String, modifier: Modifier, icon: @Composable () -> Unit, onClick: () -> Unit) = Column(modifier.clip(RoundedCornerShape(16.dp)).clickable(onClick = onClick).padding(vertical = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
    Box(Modifier.size(54.dp).clip(RoundedCornerShape(17.dp)).background(MaterialTheme.colorScheme.surfaceContainer), Alignment.Center) { icon() }
    Text(name, Modifier.padding(top = 6.dp, start = 4.dp, end = 4.dp), fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

/** A one-line text field without a box around it. */
@Composable
private fun LineField(state: TextFieldState, hint: String, label: String, modifier: Modifier, keys: KeyboardOptions = KeyboardOptions.Default, done: () -> Unit) {
    val c = MaterialTheme.colorScheme
    BasicTextField(
        state, modifier.semantics { contentDescription = label }, lineLimits = TextFieldLineLimits.SingleLine, keyboardOptions = keys, onKeyboardAction = { done() },
        textStyle = MaterialTheme.typography.bodyLarge.copy(color = c.onSurface), cursorBrush = SolidColor(c.primary),
        decorator = { inner -> Box { if (state.text.isEmpty()) Text(hint, color = c.onSurfaceVariant, maxLines = 1); inner() } },
    )
}

// --- Address bar editing -------------------------------------------------------------------------------

@Composable
private fun AddressEditor(b: Browser, act: MainActivity, tab: Tab?) {
    val start = tab?.url.orEmpty()
    // State-based on purpose: the value/callback kind drops keys typed quickly on a busy phone.
    val text = remember { TextFieldState(start, TextRange(0, start.length)) }
    val now = text.text.toString()
    val focus = remember { FocusRequester() }
    val c = MaterialTheme.colorScheme
    val search by b.stores.search.flow.collectAsState()
    val go = { s: String -> if (s.isBlank()) b.editingAddress = false else if (tab == null) b.submit(s, b.newTab()) else b.submit(s, tab) }
    BackHandler { b.editingAddress = false }
    LaunchedEffect(Unit) { focus.requestFocus() }

    Column(Modifier.fillMaxSize().background(c.surface).windowInsetsPadding(WindowInsets.safeDrawing)) {
        Row(Modifier.fillMaxWidth().height(60.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton({ b.editingAddress = false }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
            LineField(text, "Search or type a URL", "Address and search", Modifier.weight(1f).focusRequester(focus), KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false)) { go(text.text.toString()) }
            if (now.isNotEmpty()) IconButton({ text.clearText() }) { Icon(Icons.Filled.Close, "Clear") }
            else { IconButton({ act.voice() }) { Icon(Icons.Outlined.Mic, "Speak") }; IconButton({ act.scanAnything() }) { Icon(Icons.Filled.QrCodeScanner, "Scan a QR code") } }
        }
        HorizontalDivider()
        val q = now.trim()
        val typed = q.isNotEmpty() && q != start
        val lib = b.stores.library(if (tab == null || tab.private) b.stores.profiles.value.current else tab.profileId)
        val found = remember(q) {
            if (!typed) emptyList() else {
                val words = q.lowercase().split(' ').filter { it.isNotEmpty() }
                fun hit(t: String, u: String) = words.all { t.lowercase().contains(it) || u.lowercase().contains(it) }
                val open = b.tabs.filter { it.private == (tab?.private == true) && it !== tab && isWeb(it.url) && hit(it.title, it.url) }.take(3).map { Triple(it.url, it.title, it) }
                val marks = lib.bookmarks.value.asSequence().filter { hit(it.title, it.url) }.take(5).map { Triple(it.url, it.title, null) }
                val seen = lib.history.value.asSequence().filter { hit(it.title, it.url) }.distinctBy { it.url }.take(12).map { Triple(it.url, it.title, null) }
                (open + (marks + seen).distinctBy { it.first }.filter { m -> open.none { it.first == m.first } }).take(14)
            }
        }
        LazyColumn(Modifier.weight(1f)) {
            if (!typed && start.isNotEmpty()) item {
                val ctx = LocalContext.current
                Row2(tab?.title.orEmpty().ifBlank { start }, prettyUrl(start), icon = { SiteIcon(b, start, 24.dp, tab?.icon) }, end = {
                    Row { IconButton({ copyText(ctx, if (b.prefs.cleanLinks) cleanLink(start) else start); b.editingAddress = false }) { Icon(Icons.Outlined.ContentCopy, "Copy address") }; IconButton({ shareText(ctx, if (b.prefs.cleanLinks) cleanLink(start) else start, tab?.title) }) { Icon(Icons.Outlined.Share, "Share") } }
                })
            }
            if (typed) item {
                val url = resolveInput(q, search)
                val kw = Regex("^!?(\\S+)\\s+(.+)$").find(q)
                val engine = kw?.let { m -> search.engines.find { it.keyword.equals(m.groupValues[1], true) } } ?: search.engines.find { it.keyword == search.defaultKeyword }
                val isSearch = engine != null && url.startsWith(engine.url.substringBefore("%s"))
                Row2(if (isSearch) (if (kw != null && engine!!.keyword.equals(kw.groupValues[1], true)) kw.groupValues[2] else q) else prettyUrl(url), if (isSearch) "Search ${engine!!.name}" else "Open", icon = { Icon(if (isSearch) Icons.Filled.Search else Icons.Filled.Public, null) }) { go(q) }
            }
            items(found) { (url, title, open) ->
                Row2(title.ifBlank { prettyUrl(url) }, if (open != null) "Switch to this tab" else prettyUrl(url), icon = { SiteIcon(b, url) }, end = {
                    if (open == null) IconButton({ text.setTextAndPlaceCursorAtEnd(url) }) { Icon(Icons.Filled.NorthWest, "Edit this address", Modifier.size(20.dp)) }
                }) { if (open != null) { b.editingAddress = false; b.activate(open) } else go(url) }
            }
            if (!typed) item {
                SectionTitle("Search a site: type its keyword first")
                for (e in search.engines.take(12)) Row2(e.name, "${e.keyword} …", icon = { SiteIcon(b, e.url) }) { text.setTextAndPlaceCursorAtEnd(e.keyword + " ") }
            }
        }
    }
}

// --- Listening ---------------------------------------------------------------------------------------------

@Composable
private fun SpeakBar(b: Browser) {
    val s = b.speaker
    val c = MaterialTheme.colorScheme
    Column(Modifier.background(c.surfaceContainer)) {
        LinearProgressIndicator({ if (s.parts == 0) 0f else (s.part + 1f) / s.parts }, Modifier.fillMaxWidth().height(2.dp), trackColor = Color.Transparent, drawStopIndicator = {})
        Row(Modifier.fillMaxWidth().height(54.dp).padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(s.title, Modifier.weight(1f).clickable { s.tab?.let(b::activate) }, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
            TextButton({ s.changeSpeed() }, Modifier.semantics { contentDescription = "Speed" }, contentPadding = PaddingValues(4.dp)) { Text("${s.speed.toString().removeSuffix(".0")}×") }
            IconButton({ s.step(-1) }, Modifier.size(40.dp)) { Icon(Icons.Filled.SkipPrevious, "Back a little") }
            IconButton({ if (s.on) s.pause() else s.play() }, Modifier.size(40.dp)) { Icon(if (s.on) Icons.Filled.Pause else Icons.Filled.PlayArrow, if (s.on) "Pause" else "Play") }
            IconButton({ s.step(1) }, Modifier.size(40.dp)) { Icon(Icons.Filled.SkipNext, "Forward a little") }
            IconButton({ s.stop() }, Modifier.size(44.dp)) { Icon(Icons.Filled.Close, "Stop listening") }
        }
    }
}

// --- Find in page ----------------------------------------------------------------------------------------

@Composable
private fun FindBar(b: Browser, tab: Tab) {
    val field = remember { TextFieldState() }
    val text = field.text.toString()
    val focus = remember { FocusRequester() }
    val c = MaterialTheme.colorScheme
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(text) { b.find(text) }
    BackHandler { b.stopFind() }
    Row(Modifier.fillMaxWidth().height(54.dp).background(c.surfaceContainer).padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        LineField(field, "Find in page", "Find in page", Modifier.weight(1f).focusRequester(focus), KeyboardOptions(imeAction = ImeAction.Search)) { b.findNext(true) }
        if (text.isNotEmpty()) Text("${tab.findActive}/${tab.findCount}", color = if (tab.findCount == 0) c.error else c.onSurfaceVariant)
        IconButton({ b.findNext(false) }) { Icon(Icons.Filled.KeyboardArrowUp, "Previous") }
        IconButton({ b.findNext(true) }) { Icon(Icons.Filled.KeyboardArrowDown, "Next") }
        IconButton({ b.stopFind() }) { Icon(Icons.Filled.Close, "Close") }
    }
}

// --- Sidebar panels ------------------------------------------------------------------------------------------

@Composable
private fun PanelScreen(b: Browser, p: app.bro.browser.data.WebPanel) {
    val c = MaterialTheme.colorScheme
    val v = remember(p.id) { b.panelView(p) }
    val panels by b.stores.panels.flow.collectAsState()
    BackHandler { if (v.web.canGoBack()) v.web.goBack() else b.panel = null }
    DisposableEffect(p.id) { v.web.onResume(); onDispose { } }
    Column(Modifier.fillMaxSize().background(c.surface).windowInsetsPadding(WindowInsets.safeDrawing)) {
        Row(Modifier.fillMaxWidth().height(56.dp).background(c.surfaceContainerLow).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState())) {
                for (x in panels) Box(Modifier.padding(3.dp).size(44.dp).clip(RoundedCornerShape(13.dp)).background(if (x.id == p.id) c.primaryContainer else Color.Transparent).clickable(onClickLabel = x.title) { b.panel = x }.semantics { contentDescription = x.title }, Alignment.Center) { SiteIcon(b, x.url, 26.dp) }
            }
            var more by remember { mutableStateOf(false) }
            Box {
                IconButton({ more = true }) { Icon(Icons.Filled.MoreVert, "Panel options") }
                DropdownMenu(more, { more = false }) {
                    val item = @Composable { t: String, f: () -> Unit -> DropdownMenuItem({ Text(t) }, { more = false; f() }) }
                    item("Reload") { v.web.reload() }
                    item("Back to ${p.title}") { v.web.loadUrl(p.url) }
                    item("Open as a tab") { b.panel = null; b.newTab(v.web.url ?: p.url) }
                    item("Remove panel") { b.closePanelView(p.id); b.stores.panels.update { l -> l.filter { it.id != p.id } }; b.sync.soon() }
                }
            }
            IconButton({ b.panel = null }) { Icon(Icons.Filled.Close, "Close panel") }
        }
        Host(v, Modifier.weight(1f).fillMaxWidth())
    }
}

// --- Menus ----------------------------------------------------------------------------------------------------

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Sheet(close: () -> Unit, content: @Composable ColumnScope.() -> Unit) = ModalBottomSheet(close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
    Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 20.dp), content = content)
}

@Composable
private fun MainMenu(b: Browser, act: MainActivity, tab: Tab, close: () -> Unit, saveOffline: () -> Unit) = Sheet(close) {
    val c = MaterialTheme.colorScheme
    val lib = b.stores.library(tab.profileId)
    val marks by lib.bookmarks.flow.collectAsState()
    val page = isWeb(tab.url)
    val run = { f: () -> Unit -> { close(); f() } }

    @Composable
    fun Top(icon: ImageVector, label: String, on: Boolean = true, f: () -> Unit) = Column(Modifier.width(62.dp).clip(RoundedCornerShape(14.dp)).clickable(on, onClick = run(f)).padding(vertical = 9.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(icon, null, tint = if (on) c.onSurface else c.outline)
        Text(label, fontSize = 11.sp, color = if (on) c.onSurfaceVariant else c.outline, modifier = Modifier.padding(top = 4.dp), maxLines = 1)
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), Arrangement.SpaceEvenly) {
        val saved = marks.any { it.url == tab.url }
        Top(Icons.AutoMirrored.Filled.ArrowBack, "Back", tab.canBack || tab.opener != null) { b.back() }
        Top(Icons.AutoMirrored.Filled.ArrowForward, "Forward", tab.canForward) { b.forward() }
        Top(if (saved) Icons.Filled.Star else Icons.Outlined.StarBorder, if (saved) "Saved" else "Bookmark", page) { b.toggleBookmark(tab) }
        Top(Icons.Outlined.Share, "Share", page) { shareText(act, if (b.prefs.cleanLinks) cleanLink(tab.url) else tab.url, tab.title) }
        Top(Icons.Outlined.DownloadForOffline, if (tab.media.isNotEmpty()) "Save video" else "Save", page, saveOffline)
    }
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Filled.Add, "New tab", onClick = run { b.newTab(editAddress = true) })
    IconRow(Icons.Outlined.VisibilityOff, "New private tab", onClick = run { b.newTab(private = true, editAddress = true) })
    val profiles by b.stores.profiles.flow.collectAsState()
    if (profiles.profiles.size > 1) Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 56.dp, end = 12.dp)) {
        for (p in profiles.profiles) AssistChip(run { b.newTab(profileId = p.id, editAddress = true) }, { Text(p.name) }, Modifier.padding(end = 8.dp), leadingIcon = { Box(Modifier.size(10.dp).clip(CircleShape).background(hexColor(p.color))) })
    }
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Outlined.BookmarkBorder, "Bookmarks", onClick = run { b.showLibrary(LibraryView.Bookmarks) })
    IconRow(Icons.Outlined.History, "History", onClick = run { b.showLibrary(LibraryView.History) })
    IconRow(Icons.Outlined.FileDownload, "Downloads", onClick = run { b.showLibrary(LibraryView.Downloads) })
    IconRow(Icons.Outlined.Devices, "Tabs from other devices", onClick = run { b.showLibrary(LibraryView.Devices) })
    IconRow(Icons.AutoMirrored.Outlined.ViewSidebar, "Panels", "Chats and apps that stay open", onClick = run { b.panel = b.stores.panels.value.firstOrNull(); if (b.panel == null) b.addPanel(tab) })
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    if (page) {
        IconRow(Icons.Filled.Search, "Find in page", onClick = run { b.finding = true })
        IconRow(Icons.AutoMirrored.Outlined.MenuBook, if (tab.reader != null) "Leave reader view" else "Reader view", onClick = run { b.toggleReader(tab) })
        IconRow(Icons.Outlined.RecordVoiceOver, if (b.speaker.tab === tab) "Stop listening" else "Listen to this page", "Reads the article out loud, also with the screen off", onClick = run { act.askNotifications(); b.listen(tab) })
        IconRow(Icons.Outlined.Translate, if (untranslated(tab.url) != null) "Show the original" else "Translate", if (untranslated(tab.url) != null) null else "Google Translate gets the page’s address", onClick = run { b.translate(tab) })
        val prefs by b.stores.prefs.flow.collectAsState()
        IconRow(Icons.Outlined.Headphones, "Play in the background", "Videos and music go on when you leave Bro", end = { Switch(prefs.backgroundPlay, null) }) { act.askNotifications(); b.stores.prefs.update { it.copy(backgroundPlay = !it.backgroundPlay) } }
        IconRow(Icons.Outlined.PictureInPictureAlt, "Picture-in-picture", "Float this page’s video", onClick = run { act.floatVideo() })
        IconRow(Icons.Outlined.DesktopWindows, "Desktop site", end = { Switch(b.isDesktop(tab), null) }, onClick = run { b.setDesktop(tab, !b.isDesktop(tab)) })
        val paired = b.sync.paired
        if (paired != null && !tab.private) IconRow(Icons.Outlined.Computer, "Send to ${paired.name}", onClick = run { b.sync.send(tab.url, tab.title) })
        IconRow(Icons.Outlined.PushPin, "Add to panels", onClick = run { b.addPanel(tab) })
        IconRow(Icons.Outlined.AddToHomeScreen, "Add to home screen", onClick = run { act.pinToHome(tab) })
        IconRow(Icons.Outlined.Print, "Print or save as PDF", onClick = run { printPage(act, tab) })
    }
    IconRow(Icons.Outlined.VerticalSplit, if (b.splitId != null) "Exit split view" else "Split view", onClick = run { b.toggleSplit() })
    val total by b.adblock.blockedTotal.collectAsState()
    val ads by b.adblock.state.collectAsState()
    IconRow(Icons.Outlined.Shield, "Block ads and trackers", if (ads.enabled) "${tab.blocked} on this page, $total since Bro started" else "Off", end = { Switch(ads.enabled, null) }, onClick = { b.setAdblock(!ads.enabled) })
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Outlined.Terminal, "All commands", "Search commands, tabs, bookmarks and history", onClick = run { b.palette = true })
    IconRow(Icons.Outlined.Bolt, "Hide Bro now", "Off the screen and out of recent apps", onClick = run { b.bossKey() })
    IconRow(Icons.Outlined.Settings, "Settings", onClick = run { b.screen = Screen.Settings })
}

fun printPage(act: MainActivity, tab: Tab) {
    val web = tab.view?.web ?: return
    val name = tab.label.take(80)
    act.getSystemService(PrintManager::class.java).print(name, web.createPrintDocumentAdapter(name), PrintAttributes.Builder().build())
}

@Composable
private fun SaveOfflineSheet(b: Browser, act: MainActivity, tab: Tab, close: () -> Unit) = Sheet(close) {
    Text("Save for offline", Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.titleLarge)
    Text(if (tab.media.isNotEmpty()) "This page plays a video. Bro can keep it on this phone to watch without internet." else "Keep this page on your phone. If it has a video, Bro looks for that too.", Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
    Spacer(Modifier.height(8.dp))
    val icons = listOf(Icons.Outlined.VideoFile, Icons.Outlined.Movie, Icons.Outlined.Article, Icons.AutoMirrored.Outlined.PlaylistPlay)
    OfflineWhat.entries.forEachIndexed { i, w -> IconRow(icons[i], w.label) { close(); act.askNotifications(); b.offline.save(tab, w) } }
    val p by b.stores.prefs.flow.collectAsState()
    SectionTitle("Quality")
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp)) {
        for ((q, l) in QUALITIES) FilterChip(p.videoQuality == q, { b.stores.prefs.update { it.copy(videoQuality = q) } }, { Text(l) }, Modifier.padding(horizontal = 4.dp))
    }
    TextButton({ close(); b.showLibrary(LibraryView.Offline) }, Modifier.padding(start = 6.dp, top = 8.dp)) { Text("Show saved pages and videos") }
}

val QUALITIES = listOf(360 to "360p", 480 to "480p", 720 to "720p", 1080 to "1080p", 0 to "Best", -1 to "Audio only")

// --- Command palette ---------------------------------------------------------------------------------------------

private class Command(val name: String, val icon: ImageVector, val run: () -> Unit)

private fun commands(b: Browser, act: MainActivity): List<Command> {
    val t = b.active
    val page = t != null && isWeb(t.url)
    return buildList {
        add(Command("New tab", Icons.Filled.Add) { b.newTab(editAddress = true) })
        add(Command("New private tab", Icons.Outlined.VisibilityOff) { b.newTab(private = true, editAddress = true) })
        if (t != null) add(Command("Close tab", Icons.Filled.Close) { b.close(t) })
        if (b.canReopen) add(Command("Reopen closed tab", Icons.Outlined.Restore) { b.reopen() })
        if (t != null) {
            add(Command("Duplicate tab", Icons.Outlined.ContentCopy) { b.duplicate(t) })
            add(Command(if (t.pinned) "Unpin tab" else "Pin tab", Icons.Outlined.PushPin) { b.setPinned(t, !t.pinned) })
            add(Command(if (t.muted) "Unmute tab" else "Mute tab", Icons.AutoMirrored.Outlined.VolumeOff) { b.setMuted(t, !t.muted) })
            add(Command("Group this tab", Icons.Outlined.Folder) { b.newGroup(t) })
            add(Command("Split view", Icons.Outlined.VerticalSplit) { b.toggleSplit() })
        }
        add(Command("Put other tabs to sleep", Icons.Outlined.Bedtime) { b.tabs.toList().filter { !it.pinned }.forEach(b::sleep) })
        if (page) {
            add(Command("Bookmark this page", Icons.Outlined.StarBorder) { b.toggleBookmark() })
            add(Command("Find in page", Icons.Filled.Search) { b.finding = true })
            add(Command("Reader view", Icons.AutoMirrored.Outlined.MenuBook) { b.toggleReader() })
            add(Command("Picture-in-picture", Icons.Outlined.PictureInPictureAlt) { act.floatVideo() })
            add(Command("Desktop site", Icons.Outlined.DesktopWindows) { b.setDesktop(t!!, !b.isDesktop(t)) })
            add(Command("Listen to this page", Icons.Outlined.RecordVoiceOver) { b.listen(t) })
            add(Command(if (untranslated(t.url) != null) "Show the original page" else "Translate page", Icons.Outlined.Translate) { b.translate(t) })
            add(Command("Add to home screen", Icons.Outlined.AddToHomeScreen) { act.pinToHome(t) })
            add(Command(if (b.adsAllowed(t.url, t.private)) "Block ads on this site" else "Allow ads on this site", Icons.Outlined.Shield) { b.setSite(t.url, t.private) { it.copy(ads = if (it.ads == false) null else false) }; b.refreshSite(t) })
            add(Command("Reload", Icons.Filled.Refresh) { b.reload() })
            add(Command("Print or save as PDF", Icons.Outlined.Print) { printPage(act, t!!) })
            add(Command("Save page and video for offline", Icons.Outlined.DownloadForOffline) { act.askNotifications(); b.offline.save(t!!, OfflineWhat.PageAndVideo) })
            add(Command("Add page to panels", Icons.AutoMirrored.Outlined.ViewSidebar) { b.addPanel() })
            if (b.sync.paired != null && !t!!.private) add(Command("Send to ${b.sync.paired!!.name}", Icons.Outlined.Computer) { b.sync.send(t.url, t.title) })
        }
        for (v in LibraryView.entries) add(Command(v.title, Icons.Outlined.CollectionsBookmark) { b.showLibrary(v) })
        for (p in b.stores.panels.value) add(Command("Panel: ${p.title}", Icons.AutoMirrored.Outlined.ViewSidebar) { b.panel = p })
        for (p in b.stores.profiles.value.profiles) add(Command("New tab in ${p.name}", Icons.Outlined.Person) { b.newTab(profileId = p.id, editAddress = true) })
        add(Command("Scan a QR code", Icons.Filled.QrCodeScanner) { act.scanAnything() })
        add(Command("Search by voice", Icons.Outlined.Mic) { act.voice() })
        add(Command("Hide Bro now", Icons.Outlined.Bolt) { b.bossKey() })
        if (b.sync.paired != null) add(Command("Sync now", Icons.Outlined.Sync) { b.sync.soon() })
        add(Command("Settings", Icons.Outlined.Settings) { b.screen = Screen.Settings })
    }
}

@Composable
private fun Palette(b: Browser, act: MainActivity) {
    val field = remember { TextFieldState() }
    val q = field.text.toString()
    val focus = remember { FocusRequester() }
    val c = MaterialTheme.colorScheme
    val close = { b.palette = false }
    BackHandler(onBack = close)
    LaunchedEffect(Unit) { focus.requestFocus() }
    val all = remember { commands(b, act) }
    val words = q.lowercase().split(' ').filter { it.isNotEmpty() }
    fun hit(vararg s: String) = words.all { w -> s.any { it.lowercase().contains(w) } }
    Column(Modifier.fillMaxSize().background(c.surface).windowInsetsPadding(WindowInsets.safeDrawing)) {
        Row(Modifier.height(60.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(close) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
            LineField(field, "Commands, tabs, bookmarks, history", "Search commands", Modifier.weight(1f).focusRequester(focus)) { }
        }
        HorizontalDivider()
        val lib = b.library
        LazyColumn(Modifier.weight(1f)) {
            items(all.filter { hit(it.name) }) { x -> IconRow(x.icon, x.name) { close(); x.run() } }
            if (words.isNotEmpty()) {
                val tabs = b.tabs.filter { !(it.private && b.lock.privateLocked) && hit(it.title, it.url) }.take(10)
                if (tabs.isNotEmpty()) { item { SectionTitle("Tabs") }; items(tabs) { t -> Row2(t.label, prettyUrl(t.url), icon = { SiteIcon(b, t.url, known = t.icon) }) { close(); b.activate(t) } } }
                val marks = lib.bookmarks.value.filter { hit(it.title, it.url) }.take(10)
                if (marks.isNotEmpty()) { item { SectionTitle("Bookmarks") }; items(marks) { m -> Row2(m.title, prettyUrl(m.url), icon = { SiteIcon(b, m.url) }) { close(); b.newTab(m.url) } } }
                val seen = lib.history.value.asSequence().filter { hit(it.title, it.url) }.distinctBy { it.url }.take(15).toList()
                if (seen.isNotEmpty()) { item { SectionTitle("History") }; items(seen) { h -> Row2(h.title, prettyUrl(h.url), icon = { SiteIcon(b, h.url) }) { close(); b.newTab(h.url) } } }
            }
        }
    }
}
