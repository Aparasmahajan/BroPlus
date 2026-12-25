package app.bro.browser.ui

import android.app.role.RoleManager
import android.content.Intent
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.bro.browser.BuildConfig
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.Screen
import app.bro.browser.browser.WebProfiles
import app.bro.browser.data.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun SettingsScreen(b: Browser, act: MainActivity) {
    val p by b.stores.prefs.flow.collectAsState()
    val set = { fn: (Prefs) -> Prefs -> b.stores.prefs.update(fn) }
    val leave = { b.screen = Screen.Browse }
    var dialog by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val close = { dialog = null }
    BackHandler(onBack = leave)

    Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))) {
        Bar("Settings", leave)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
            SyncSection(b, act) { dialog = it }

            SectionTitle("Privacy")
            SwitchRow("Hidden from screen share", "Screenshots, screen recordings, casting and the recent-apps picture show a blank Bro. It can’t hide from another camera.", p.hideFromCapture) { on -> set { it.copy(hideFromCapture = on) } }
            val ads by b.adblock.state.collectAsState()
            SwitchRow("Block ads and trackers", ads.error ?: if (!ads.enabled) "Off" else if (ads.loading && ads.filters == 0) "Loading filter lists" else "%,d filters".format(ads.filters), ads.enabled) { b.setAdblock(it) }
            if (ads.enabled) Row2("Update filter lists", if (ads.loading) "Updating" else "They also update by themselves every few days", onClick = { b.adblock.load(force = true) })
            if (ads.enabled) SwitchRow("Hide cookie notices", "Also hides “accept cookies” boxes. If a site stops scrolling, allow ads on it: tap the lock in the address bar.", p.hideCookieNotices) { on -> set { it.copy(hideCookieNotices = on) }; b.adblock.setCookieNotices(on) }
            val guarded = { change: (Prefs) -> Prefs -> if (p.appLock == "off") { set(change); b.lock.opened() } else act.unlock("Change Bro’s lock") { set(change); b.lock.opened() } }
            Choice("Lock", listOf("off" to "Off", "private" to "Private tabs only", "all" to "All of Bro"), p.appLock, { dialog = it }, close) { v ->
                if (v != p.appLock) { if (b.lock.canLock()) guarded { it.copy(appLock = v) } else b.say("Set a PIN or fingerprint in your phone’s settings first.") }
            }
            if (p.appLock != "off") Choice("Lock again", listOf(0 to "As soon as you leave", 1 to "After 1 minute away", 5 to "After 5 minutes away", 15 to "After 15 minutes away"), p.lockAfterMinutes, { dialog = it }, close) { v -> guarded { it.copy(lockAfterMinutes = v) } }
            SwitchRow("Prefer secure pages", "Opens the https version of a site, and asks before using one without encryption", p.httpsFirst) { on -> set { it.copy(httpsFirst = on) } }
            SwitchRow("Clean links", "Removes tracking codes such as utm_source and fbclid when you open, copy or share a link", p.cleanLinks) { on -> set { it.copy(cleanLinks = on) } }
            SwitchRow("“Hide Bro now” closes private tabs", "Hide Bro now is in the menu: it takes Bro off the screen and out of recent apps.", p.clearOnBossKey) { on -> set { it.copy(clearOnBossKey = on) } }

            SectionTitle("Appearance")
            Choice("Theme", listOf("system" to "Follow the phone", "light" to "Light", "dark" to "Dark"), p.theme, { dialog = it }, close) { v -> set { it.copy(theme = v) } }
            SwitchRow("Dark web pages", "Darken sites that have no dark theme of their own", p.darkPages) { on -> set { it.copy(darkPages = on) }; b.applyPageSettings() }
            SwitchRow("Address bar at the bottom", null, p.barAtBottom) { on -> set { it.copy(barAtBottom = on) } }
            Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text("Text size on pages: ${p.textZoom}%")
                Slider(p.textZoom.toFloat(), { v -> set { it.copy(textZoom = (v / 10).toInt() * 10) } }, valueRange = 50f..200f, steps = 14, onValueChangeFinished = { b.applyPageSettings() })
            }
            SwitchRow("Ask for desktop sites", "New tabs ask for the computer version of pages", p.desktopSites) { on -> set { it.copy(desktopSites = on) } }

            Choice("Translate pages to", LANGUAGES, p.translateTo, { dialog = it }, close) { v -> set { it.copy(translateTo = v) } }
            SwitchRow("Play in the background", "Videos and music go on when you leave Bro or turn the screen off", p.backgroundPlay) { on -> if (on) act.askNotifications(); set { it.copy(backgroundPlay = on) } }
            SitesRow(b) { dialog = it }

            SectionTitle("Tabs")
            SwitchRow("Reopen tabs when Bro starts", null, p.restoreTabs) { on -> set { it.copy(restoreTabs = on) } }
            Choice("Put unused tabs to sleep", listOf(0 to "Never", 5 to "After 5 minutes", 15 to "After 15 minutes", 30 to "After 30 minutes", 60 to "After 1 hour", 120 to "After 2 hours", 240 to "After 4 hours"), p.tabSleepMinutes, { dialog = it }, close) { v -> set { it.copy(tabSleepMinutes = v) } }

            ProfilesSection(b) { dialog = it }

            SectionTitle("Downloads")
            SwitchRow("Ask where to save", if (p.askWhereToSave) null else "Files go to your phone’s Downloads folder", p.askWhereToSave) { on -> set { it.copy(askWhereToSave = on) } }
            SwitchRow("Only on Wi-Fi", null, p.wifiOnly) { on -> set { it.copy(wifiOnly = on) }; b.downloads.schedule() }
            Choice("Connections per download", listOf(1, 2, 4, 6, 8, 16).map { it to "$it" }, p.downloadConnections, { dialog = it }, close) { v -> set { it.copy(downloadConnections = v) } }
            Choice("Downloads at once", (1..6).map { it to "$it" }, p.maxDownloads, { dialog = it }, close) { v -> set { it.copy(maxDownloads = v) }; b.downloads.schedule() }
            Choice("Speed limit", SPEEDS, p.downloadSpeedLimit, { dialog = it }, close) { v -> set { it.copy(downloadSpeedLimit = v) } }
            val hours = { h: app.bro.browser.downloads.Hours -> set { it.copy(downloadHours = h) }; b.downloads.schedule() }
            SwitchRow("Download hours", "Big files and torrents wait in the queue and only run between two times. Files under 20 MB don’t wait, and “Start now” always works.", p.downloadHours.on) { on -> if (on) act.askNotifications(); hours(p.downloadHours.copy(on = on)) }
            val clock = { t: String -> app.bro.browser.downloads.clockText(act, app.bro.browser.downloads.nextTime(t)) }
            if (p.downloadHours.on) {
                Row2("From", clock(p.downloadHours.from)) { dialog = { AskTime("Start downloads at", p.downloadHours.from, onDismiss = close) { t -> hours(p.downloadHours.copy(from = t)) } } }
                Row2("Until", clock(p.downloadHours.to)) { dialog = { AskTime("Stop downloads at", p.downloadHours.to, onDismiss = close) { t -> hours(p.downloadHours.copy(to = t)) } } }
            }
            SwitchRow("Open torrents in Bro", "Magnet links and .torrent files. Off: another app gets them", p.torrents) { on -> set { it.copy(torrents = on) } }
            Choice("Offline video quality", QUALITIES, p.videoQuality, { dialog = it }, close) { v -> set { it.copy(videoQuality = v) } }
            SwitchRow("Save English subtitles", null, p.videoSubtitles) { on -> set { it.copy(videoSubtitles = on) } }

            SearchSection(b) { dialog = it }
            DataSection(b, act) { dialog = it }

            SectionTitle("About")
            val role = act.getSystemService(RoleManager::class.java)
            Row2("Make Bro your default browser", if (role.isRoleHeld(RoleManager.ROLE_BROWSER)) "It is" else null) {
                runCatching { act.startActivity(Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)) }
            }
            Row2("Bro ${BuildConfig.VERSION_NAME}", "Web pages by Android System WebView ${androidx.webkit.WebViewCompat.getCurrentWebViewPackage(act)?.versionName ?: ""}")
        }
    }
    dialog?.invoke()
}

internal val SPEEDS = listOf(0L to "None") + listOf(256_000L, 512_000L, 1_000_000L, 2_000_000L, 5_000_000L, 10_000_000L, 20_000_000L).map { it to "${bytes(it).replace(".0", "")}/s" }

private val LANGUAGES = listOf("" to "The phone’s language") + listOf("ar", "bn", "zh-CN", "nl", "en", "fr", "de", "gu", "hi", "id", "it", "ja", "kn", "ko", "ml", "mr", "pl", "pt", "pa", "ru", "es", "ta", "te", "th", "tr", "uk", "ur", "vi")
    .map { it to java.util.Locale.forLanguageTag(it).let { l -> l.getDisplayLanguage(java.util.Locale.ENGLISH) } }.sortedBy { it.second }

/** Everything set for single sites, and a way to undo it. */
@Composable
private fun SitesRow(b: Browser, show: ((@Composable () -> Unit)?) -> Unit) {
    val sites by b.stores.sites.flow.collectAsState()
    if (sites.isEmpty()) return
    Row2("Site settings", plural(sites.size, "site") + " with settings of their own") {
        show {
            val now by b.stores.sites.flow.collectAsState()
            AlertDialog({ show(null) }, title = { Text("Site settings") }, text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (now.isEmpty()) Text("Every site uses the normal settings.")
                    for ((k, s) in now.toSortedMap(compareBy { it.removePrefix("=") })) Row2(k.removePrefix("="), siteSummary(s), end = { IconButton({ b.forgetSite(k) }) { Icon(Icons.Outlined.Delete, "Reset ${k.removePrefix("=")}") } })
                }
            }, confirmButton = { TextButton({ show(null) }) { Text("Done") } })
        }
    }
}

@Composable
private fun <T> Choice(title: String, options: List<Pair<T, String>>, now: T, show: (@Composable () -> Unit) -> Unit, close: () -> Unit, pick: (T) -> Unit) =
    Row2(title, options.find { it.first == now }?.second ?: "$now") {
        show {
            AlertDialog(close, title = { Text(title) }, text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    for ((v, l) in options) Row(Modifier.fillMaxWidth().clickable { pick(v); close() }.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) { RadioButton(v == now, null, Modifier.padding(12.dp)); Text(l) }
                }
            }, confirmButton = { TextButton(close) { Text("Cancel") } })
        }
    }

@Composable
private fun SyncSection(b: Browser, act: MainActivity, show: ((@Composable () -> Unit)?) -> Unit) {
    val cfg by b.sync.config.flow.collectAsState()
    val status by b.sync.status.collectAsState()
    SectionTitle("Sync with computer")
    val p = cfg.paired
    if (p == null) {
        Text("Keep bookmarks, history, sessions, open tabs, profiles, search engines and panels the same here and in Bro on your computer. They talk directly over your own Wi-Fi, encrypted; there is no account and no server in between.", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        Text("On the computer: Settings → Sync with phone → turn it on → Show code.", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.bodyMedium)
        Row(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), Arrangement.spacedBy(10.dp)) {
            Button({ act.scanCode() }) { Icon(Icons.Filled.QrCodeScanner, null, Modifier.size(20.dp)); Spacer(Modifier.width(8.dp)); Text("Scan code") }
            OutlinedButton({ show { AskText("Pairing code", "", "bro://pair?…", "Pair", { show(null) }) { act.onCode(it) } } }) { Text("Enter code") }
        }
        return
    }
    val last = if (p.lastSync > 0) "Synced ${ago(p.lastSync)}" else "Not synced yet"
    Row2(p.name, status.error?.let { "$it\n$last" } ?: if (status.busy) "Syncing" else last, icon = { Icon(Icons.Outlined.Computer, null) }, end = { IconButton({ b.scope.launch { b.sync.syncNow() } }, enabled = !status.busy) { Icon(Icons.Filled.Sync, "Sync now") } })
    if (status.removed) Row(Modifier.padding(horizontal = 16.dp)) { Button({ act.scanCode() }) { Text("Pair again") } }
    Row2("Stop syncing", "What’s on this phone stays on it", danger = true) { show { Confirm("Stop syncing with ${p.name}?", "Bookmarks, history and everything else stay on both. You can pair again any time.", "Stop", { show(null) }) { b.scope.launch { b.sync.unpair() } } } }
}

@Composable
private fun ProfilesSection(b: Browser, show: ((@Composable () -> Unit)?) -> Unit) {
    val d by b.stores.profiles.flow.collectAsState()
    SectionTitle("Profiles")
    Text("Separate browsers inside Bro, each with its own sign-ins, history and bookmarks.", Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
    for (p in d.profiles) Row2(p.name, if (p.id == DEFAULT_PROFILE) "Original profile" else null, icon = { Box(Modifier.size(20.dp).clip(CircleShape).background(hexColor(p.color))) }) { show { EditProfile(b, p) { show(null) } } }
    if (WebProfiles.supported) Row2("Add a profile", icon = { Icon(Icons.Filled.Add, null) }) {
        show { AskText("New profile", "", "Name (Work, Study…)", "Create", { show(null) }) { n -> if (n.isNotBlank()) { b.stores.createProfile(n, PROFILE_COLORS.firstOrNull { c -> d.profiles.none { it.color == c } } ?: PROFILE_COLORS[0]) } } }
    } else Text("Update Android System WebView in the Play Store to use more than one profile.", Modifier.padding(16.dp))
}

@Composable
private fun EditProfile(b: Browser, p: Profile, close: () -> Unit) {
    var name by remember { mutableStateOf(p.name) }
    var color by remember { mutableStateOf(p.color) }
    var sure by remember { mutableStateOf(false) }
    if (sure) return Confirm("Delete ${p.name}?", "Its tabs close and its sign-ins, cookies, history and bookmarks are erased from this phone. On your computer it stays as it is.", "Delete", close) { b.removeProfile(p) }
    AlertDialog(close, title = { Text("Profile") }, text = {
        Column {
            OutlinedTextField(name, { name = it.take(40) }, singleLine = true, label = { Text("Name") })
            Row(Modifier.padding(top = 12.dp)) {
                for (c in PROFILE_COLORS) Box(Modifier.weight(1f).aspectRatio(1f).padding(3.dp).clip(CircleShape).background(hexColor(c)).clickable { color = c }.semantics { contentDescription = "Colour $c" }, Alignment.Center) { if (c == color) Icon(Icons.Filled.Check, "Chosen", Modifier.size(16.dp), tint = Color.White) }
            }
        }
    }, confirmButton = { TextButton({ b.stores.upsertProfile(p.id, name, color); close() }, enabled = name.isNotBlank()) { Text("Save") } }, dismissButton = {
        Row { if (p.id != DEFAULT_PROFILE) TextButton({ sure = true }) { Text("Delete", color = MaterialTheme.colorScheme.error) }; TextButton(close) { Text("Cancel") } }
    })
}

@Composable
private fun SearchSection(b: Browser, show: ((@Composable () -> Unit)?) -> Unit) {
    val s by b.stores.search.flow.collectAsState()
    val close = { show(null) }
    SectionTitle("Search")
    Choice("Search engine", s.engines.map { it.keyword to it.name }, s.defaultKeyword, { show(it) }, close) { b.stores.setSearch(s.copy(defaultKeyword = it)) }
    Row2("Site searches", "Type “yt lofi” in the address bar to search YouTube") { show { Engines(b, close) } }
}

@Composable
private fun Engines(b: Browser, close: () -> Unit) {
    val s by b.stores.search.flow.collectAsState()
    var edit by remember { mutableStateOf<SearchEngine?>(null) }
    val e = edit
    if (e != null) {
        var k by remember(e) { mutableStateOf(e.keyword) }
        var n by remember(e) { mutableStateOf(e.name) }
        var u by remember(e) { mutableStateOf(e.url) }
        val problem = engineProblem(k, u) ?: if (s.engines.any { it != e && it.keyword.equals(k.trim(), true) }) "Another site uses that keyword" else null
        AlertDialog({ edit = null }, title = { Text(if (e.keyword.isEmpty()) "New site search" else "Edit site search") }, text = {
            Column {
                OutlinedTextField(n, { n = it }, label = { Text("Name") }, singleLine = true)
                OutlinedTextField(k, { k = it }, label = { Text("Keyword") }, singleLine = true)
                OutlinedTextField(u, { u = it }, label = { Text("Address, with %s for the words") })
                if (problem != null && (k + u).isNotBlank()) Text(problem, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
        }, confirmButton = {
            TextButton({ val x = SearchEngine(k, n, u); b.stores.setSearch(s.copy(engines = if (e in s.engines) s.engines.map { if (it == e) x else it } else s.engines + x, defaultKeyword = if (s.defaultKeyword == e.keyword) k.trim() else s.defaultKeyword)); edit = null }, enabled = problem == null) { Text("Save") }
        }, dismissButton = {
            Row { if (e in s.engines && s.engines.size > 1) TextButton({ b.stores.setSearch(s.copy(engines = s.engines - e)); edit = null }) { Text("Delete", color = MaterialTheme.colorScheme.error) }; TextButton({ edit = null }) { Text("Cancel") } }
        })
        return
    }
    AlertDialog(close, title = { Text("Site searches") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) { for (x in s.engines) Row2(x.name, x.keyword, icon = { SiteIcon(b, x.url) }) { edit = x } }
    }, confirmButton = { TextButton(close) { Text("Done") } }, dismissButton = { Row { TextButton({ b.stores.setSearch(DEFAULT_SEARCH) }) { Text("Restore defaults") }; TextButton({ edit = SearchEngine("", "", "") }) { Text("Add") } } })
}

@Composable
private fun DataSection(b: Browser, act: MainActivity, show: ((@Composable () -> Unit)?) -> Unit) {
    val close = { show(null) }
    val name = b.stores.profile(b.profileId).name
    SectionTitle("Your data")
    Row2("Export a backup", "Bookmarks, history, sessions and search engines as one file. Bro on the computer can open it too.") {
        act.createDocument("bro-backup-${java.time.LocalDate.now()}.json", "application/json") { uri ->
            if (uri != null) b.scope.launch {
                val text = exportBackup(b.stores, b.profileId, b.openTabs())
                val ok = withContext(Dispatchers.IO) { runCatching { act.contentResolver.openOutputStream(uri, "wt")!!.use { it.write(text.toByteArray()) } }.isSuccess }
                b.say(if (ok) "Backup saved" else "Couldn’t write the backup")
            }
        }
    }
    Row2("Import a backup", "Adds to what’s here") {
        act.openDocument(arrayOf("application/json", "text/*", "application/octet-stream")) { uri ->
            if (uri != null) b.scope.launch {
                val text = withContext(Dispatchers.IO) { runCatching { act.contentResolver.openInputStream(uri)!!.use { it.readBytes().decodeToString() } }.getOrDefault("") }
                importBackup(b.stores, b.profileId, text).fold({ b.say(it); b.sync.soon() }, { b.say(it.message ?: "Couldn’t import that file") })
            }
        }
    }
    Row2("Clear history", "For the $name profile", danger = true) { show { ClearHistory(b, close) } }
    Row2("Clear cookies and site data", "Signs you out of websites in the $name profile", danger = true) { show { Confirm("Clear cookies and site data?", "You’ll be signed out of websites in the $name profile.", "Clear", close) { WebProfiles.clear(false, b.profileId); b.say("Cookies and site data cleared") } } }
    Row2("Clear cached files", "Frees space; pages load slower once") {
        val v = b.tabs.firstNotNullOfOrNull { t -> t.view?.takeIf { !t.private } } ?: return@Row2 b.say("Open a page first.")
        v.web.clearCache(true)
        b.icons.clear()
        b.say("Cache cleared")
    }
}
