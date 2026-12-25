package app.bro.browser.ui

import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.LibraryView
import app.bro.browser.browser.Screen
import app.bro.browser.data.Bookmark
import app.bro.browser.downloads.Download
import app.bro.browser.downloads.DownloadRequest
import app.bro.browser.downloads.DownloadStatus
import app.bro.browser.downloads.TorrentFile
import app.bro.browser.downloads.nextTime
import app.bro.browser.downloads.whenText
import app.bro.browser.offline.OfflineItem
import app.bro.browser.offline.OfflineStatus
import app.bro.browser.web.prettyUrl
import java.io.File

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LibraryScreen(b: Browser, act: MainActivity) {
    var q by remember { mutableStateOf("") }
    var playing by remember { mutableStateOf<Pair<OfflineItem, String>?>(null) }
    val view = b.libraryView
    val leave = { b.screen = Screen.Browse }
    BackHandler { if (q.isNotEmpty()) q = "" else leave() }
    Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))) {
        Bar(view.title, leave) {
            var clear by remember { mutableStateOf(false) }
            when (view) {
                LibraryView.History -> TextButton({ clear = true }) { Text("Clear") }
                LibraryView.Downloads -> TextButton({ b.downloads.clearFinished() }) { Text("Clear finished") }
                else -> Unit
            }
            if (clear) ClearHistory(b) { clear = false }
        }
        PrimaryScrollableTabRow(view.ordinal, edgePadding = 8.dp) {
            for (v in LibraryView.entries) Tab(v == view, { b.libraryView = v; q = "" }, text = { Text(v.title) }, unselectedContentColor = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        OutlinedTextField(q, { q = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), placeholder = { Text("Search ${view.title.lowercase()}") }, leadingIcon = { Icon(Icons.Filled.Search, null) }, trailingIcon = if (q.isNotEmpty()) { { IconButton({ q = "" }) { Icon(Icons.Filled.Close, "Clear") } } } else null, singleLine = true, shape = MaterialTheme.shapes.extraLarge)
        val words = q.lowercase().split(' ').filter { it.isNotEmpty() }
        val hit = { t: List<String> -> words.all { w -> t.any { it.lowercase().contains(w) } } }
        Box(Modifier.weight(1f)) {
            when (view) {
                LibraryView.Bookmarks -> Bookmarks(b, act, hit)
                LibraryView.History -> History(b, hit)
                LibraryView.Sessions -> Sessions(b, hit)
                LibraryView.Downloads -> Downloads(b, act, hit)
                LibraryView.Offline -> Offline(b, hit) { i, f -> playing = i to f }
                LibraryView.Devices -> Devices(b, hit)
            }
        }
    }
    playing?.let { (i, f) -> OfflinePlayer(b, act, i, f) { playing = null } }
}

@Composable
private fun <T> Items(list: List<T>, icon: androidx.compose.ui.graphics.vector.ImageVector, empty: String, key: (T) -> Any, row: @Composable (T) -> Unit) =
    if (list.isEmpty()) EmptyState(icon, empty) else LazyColumn(Modifier.fillMaxSize()) { items(list, key) { row(it) } }

@Composable
private fun Bookmarks(b: Browser, act: MainActivity, hit: (List<String>) -> Boolean) {
    val list by b.library.bookmarks.flow.collectAsState()
    var menu by remember { mutableStateOf<Bookmark?>(null) }
    var rename by remember { mutableStateOf<Bookmark?>(null) }
    Items(list.filter { hit(listOf(it.title, it.url)) }, Icons.Outlined.StarBorder, if (list.isEmpty()) "Bookmark pages with the star in the menu." else "No results.", { it.url }) { m ->
        Row2(m.title, prettyUrl(m.url), icon = { SiteIcon(b, m.url) }, onLong = { menu = m }, end = { IconButton({ menu = m }) { Icon(Icons.Filled.MoreVert, "Options") } }) { b.screen = Screen.Browse; b.open(m.url) }
    }
    menu?.let { m ->
        Sheet({ menu = null }) {
            val run = { f: () -> Unit -> { menu = null; f() } }
            IconRow(Icons.Filled.Add, "Open in new tab", onClick = run { b.newTab(m.url) })
            IconRow(Icons.Outlined.VisibilityOff, "Open in private tab", onClick = run { b.newTab(m.url, private = true) })
            IconRow(Icons.Outlined.Edit, "Rename", onClick = run { rename = m })
            IconRow(Icons.Outlined.Share, "Share", onClick = run { shareText(act, m.url, m.title) })
            IconRow(Icons.Outlined.Delete, "Remove", danger = true, onClick = run { b.library.removeBookmark(m.url); b.sync.soon() })
        }
    }
    rename?.let { m -> AskText("Rename bookmark", m.title, onDismiss = { rename = null }) { b.library.renameBookmark(m.url, it); b.sync.soon() } }
}

private fun day(ts: Long): String = when {
    DateUtils.isToday(ts) -> "Today"
    DateUtils.isToday(ts + DateUtils.DAY_IN_MILLIS) -> "Yesterday"
    else -> java.text.DateFormat.getDateInstance(java.text.DateFormat.FULL).format(java.util.Date(ts))
}

@Composable
private fun History(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.library.history.flow.collectAsState()
    val found = list.filter { hit(listOf(it.title, it.url)) }
    if (found.isEmpty()) return EmptyState(Icons.Outlined.History, if (list.isEmpty()) "Pages you visit will appear here." else "No results.")
    val days = remember(found) { found.groupBy { day(it.ts) } }
    LazyColumn(Modifier.fillMaxSize()) {
        for ((d, entries) in days) {
            item(d) { SectionTitle(d) }
            items(entries, { "${it.ts}${it.url}" }) { h ->
                Row2(h.title, "${java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(h.ts))} · ${prettyUrl(h.url)}", icon = { SiteIcon(b, h.url) }, end = { IconButton({ b.library.removeHistory(h); b.sync.soon() }) { Icon(Icons.Filled.Close, "Remove", Modifier.size(18.dp)) } }) { b.screen = Screen.Browse; b.open(h.url) }
            }
        }
    }
}

@Composable
fun ClearHistory(b: Browser, close: () -> Unit) {
    val synced = if (b.sync.paired != null) " It’s cleared on ${b.sync.paired!!.name} too." else ""
    AlertDialog(close, title = { Text("Clear browsing history") }, text = {
        Column {
            Text("For the ${b.stores.profile(b.profileId).name} profile.$synced")
            val now = System.currentTimeMillis()
            for ((label, since) in listOf("Last hour" to now - 3_600_000, "Last 24 hours" to now - 86_400_000, "Everything" to 0L)) TextButton({ b.library.clearHistory(since); b.sync.soon(); b.say("History cleared"); close() }) { Text(label) }
        }
    }, confirmButton = {}, dismissButton = { TextButton(close) { Text("Cancel") } })
}

@Composable
private fun Sessions(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.stores.sessions.flow.collectAsState()
    var naming by remember { mutableStateOf(false) }
    var delete by remember { mutableStateOf<String?>(null) }
    Column {
        FilledTonalButton({ naming = true }, Modifier.padding(horizontal = 16.dp), enabled = b.openTabs().isNotEmpty()) { Text("Save the ${plural(b.openTabs().size, "tab")} open now") }
        Items(list.filter { s -> hit(listOf(s.name) + s.tabs.flatMap { listOf(it.title, it.url) }) }, Icons.Outlined.Tab, if (list.isEmpty()) "Save the tabs you have open and reopen them all later, here or on your computer." else "No results.", { it.id }) { s ->
            Row2(s.name, "${plural(s.tabs.size, "tab")} · ${ago(s.ts)}\n" + s.tabs.take(3).joinToString(", ") { it.title.ifBlank { prettyUrl(it.url) } }, icon = { Icon(Icons.Outlined.Tab, null) }, end = { IconButton({ delete = s.id }) { Icon(Icons.Outlined.Delete, "Delete session") } }) { b.restore(s.tabs) }
        }
    }
    if (naming) AskText("Save open tabs", "", "Name", onDismiss = { naming = false }) { b.stores.saveSession(it, b.openTabs()) }
    delete?.let { id -> Confirm("Delete this session?", if (b.sync.paired != null) "It’s deleted on your computer too." else "This can’t be undone.", "Delete", { delete = null }) { b.stores.sessions.update { l -> l.filter { it.id != id } } } }
}

@Composable
private fun Downloads(b: Browser, act: MainActivity, hit: (List<String>) -> Boolean) {
    val list by b.downloads.list.collectAsState()
    val speeds by b.downloads.speeds.collectAsState()
    val peers by b.downloads.peers.collectAsState()
    var menu by remember { mutableStateOf<String?>(null) }
    var dialog by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val close = { dialog = null }
    val view = { i: android.content.Intent?, name: String -> runCatching { act.startActivity(i!!) }.onFailure { b.say(if (i == null) "The file is gone." else "No app on this phone opens ${name.substringAfterLast('.', "that")} files.") }; Unit }
    val files = { d: Download -> dialog = { TorrentFiles(b, d.id, close) { f -> b.downloads.openTorrentFile(f) { view(it, f.path) } } } }
    val open = { d: Download ->
        val own = if (d.source != null) b.downloads.torrents.files(d.id).filter { it.on && !it.pad } else emptyList()
        if (d.source == null) view(b.downloads.openIntent(d), d.name) else if (own.size == 1) b.downloads.openTorrentFile(own[0]) { view(it, own[0].path) } else files(d)
    }
    Column {
        Row(Modifier.padding(horizontal = 12.dp)) {
            TextButton({ dialog = { AskText("New download", "", "Link or magnet link", "Download", close) { u -> newDownload(b, act, u.trim()) } } }) { Text("New download") }
            if (list.any { it.status == DownloadStatus.Downloading || it.status == DownloadStatus.Queued }) TextButton({ b.downloads.pauseAll() }) { Text("Pause all") }
            if (list.any { it.status == DownloadStatus.Paused }) TextButton({ b.downloads.resumeAll() }) { Text("Resume all") }
        }
        Items(list.filter { hit(listOf(it.name, it.url)) }, Icons.Outlined.FileDownload, if (list.isEmpty()) "Files you download appear here, and in your phone’s Downloads folder." else "No results.", { it.id }) { d ->
            Column {
                val size = if (d.total > 0) "${bytes(d.received)} of ${bytes(d.total)}" else bytes(d.received)
                val speed = speeds[d.id] ?: 0
                val left = if (speed > 0 && d.total > 0) (d.total - d.received) / speed else -1
                val now = when (d.status) {
                    DownloadStatus.Completed -> "${bytes(d.received)} · ${if (d.source != null) "Torrent" else prettyUrl(d.url).substringBefore('/').take(40)} · ${ago(d.finished ?: d.started)}"
                    DownloadStatus.Downloading -> if (d.source != null && d.total < 0) "Looking for peers" else size + (if (speed > 0) " · ${bytes(speed)}/s" else "") + (if (left >= 0) " · ${if (left < 60) "$left s" else "${left / 60} min"} left" else "") + (peers[d.id]?.let { " · ${plural(it, "peer")}" } ?: "")
                    DownloadStatus.Queued -> (b.downloads.startsAt(d)?.let { "Starts ${whenText(b.app, it)}" } ?: "Waiting its turn") + if (d.received > 0) " · $size" else ""
                    DownloadStatus.Paused -> "Paused · $size"
                    DownloadStatus.Waiting -> "${d.error} · $size"
                    DownloadStatus.Failed -> (d.error ?: "Failed") + if (d.received > 0) " · $size" else ""
                }
                val text = if (d.speedLimit > 0 && d.status != DownloadStatus.Completed) "$now · max ${speedName(d.speedLimit)}" else now
                Row2(d.name, text, danger = d.status == DownloadStatus.Failed, icon = { Icon(fileIcon(d.mime), null) }, onLong = { menu = d.id }, end = {
                    Row {
                        when (d.status) {
                            DownloadStatus.Downloading, DownloadStatus.Queued -> IconButton({ b.downloads.pause(d.id) }) { Icon(Icons.Filled.Pause, "Pause") }
                            DownloadStatus.Paused, DownloadStatus.Waiting -> IconButton({ b.downloads.resume(d.id) }) { Icon(Icons.Filled.PlayArrow, "Resume") }
                            DownloadStatus.Failed -> IconButton({ b.downloads.retry(d.id) }) { Icon(Icons.Filled.Refresh, if (d.received > 0) "Continue" else "Try again") }
                            else -> Unit
                        }
                        IconButton({ menu = d.id }) { Icon(Icons.Filled.MoreVert, "Options") }
                    }
                }) { if (d.status == DownloadStatus.Completed) open(d) else menu = d.id }
                if (d.status == DownloadStatus.Downloading) { if (d.total > 0) LinearProgressIndicator({ d.received.toFloat() / d.total }, Modifier.fillMaxWidth().padding(horizontal = 16.dp), drawStopIndicator = {}) else LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) }
            }
        }
    }
    list.find { it.id == menu }?.let { d ->
        Sheet({ menu = null }) {
            val run = { f: () -> Unit -> { menu = null; f() } }
            val done = d.status == DownloadStatus.Completed
            if (done) {
                IconRow(Icons.Outlined.FileOpen, if (d.source == null) "Open" else "Files", onClick = run { open(d) })
                if (d.source == null) IconRow(Icons.Outlined.Share, "Share", onClick = run { runCatching { act.startActivity(b.downloads.shareIntent(d)) } })
            } else {
                if (d.status == DownloadStatus.Failed && d.received > 0) IconRow(Icons.Outlined.PlayArrow, "Continue", "From ${bytes(d.received)}", onClick = run { b.downloads.retry(d.id) })
                if (d.status != DownloadStatus.Downloading) IconRow(Icons.Outlined.Bolt, "Start now", "Whatever the queue or the hours", onClick = run { act.askNotifications(); b.downloads.startNow(d.id) })
                IconRow(Icons.Outlined.Schedule, "Start at…", d.startAt?.let { "Starts ${whenText(b.app, it)}" }, onClick = run {
                    dialog = { AskTime("Start this download at", d.startAt?.let { java.time.Instant.ofEpochMilli(it).atZone(java.time.ZoneId.systemDefault()).toLocalTime().toString().take(5) } ?: "01:00", "Set", close) { t -> act.askNotifications(); b.downloads.setStart(d.id, nextTime(t)) } }
                })
                IconRow(Icons.Outlined.Speed, "Speed limit…", if (d.speedLimit > 0) speedName(d.speedLimit) else "None of its own", onClick = run { dialog = { SpeedLimit(d.speedLimit, close) { b.downloads.setLimit(d.id, it) } } })
                if (d.source != null && b.downloads.torrents.files(d.id).isNotEmpty()) IconRow(Icons.Outlined.Checklist, "Choose files…", onClick = run { files(d) })
                if (d.source == null) IconRow(Icons.Outlined.AddLink, "Continue with a new link…", "For when the old one has expired", onClick = run { dialog = { NewLink(b, d, close) } })
            }
            if (!d.private) d.referer?.let { page -> IconRow(Icons.Outlined.Public, "Open the page it came from", onClick = run { b.newTab(page); b.screen = Screen.Browse }) }
            if (d.source != "file") IconRow(Icons.Outlined.ContentCopy, "Copy link", onClick = run { copyText(act, d.url) })
            IconRow(Icons.Filled.Close, if (done) "Remove from list" else "Cancel and remove", onClick = run { b.downloads.remove(d.id) })
            if (done) IconRow(Icons.Outlined.Delete, if (d.source == null) "Delete file" else "Delete files", danger = true, onClick = run { b.downloads.remove(d.id, deleteFile = true) })
        }
    }
    dialog?.invoke()
}

private fun newDownload(b: Browser, act: MainActivity, url: String) {
    act.askNotifications()
    when {
        url.startsWith("magnet:", true) -> b.downloads.addTorrent(url)
        !app.bro.browser.data.isWeb(url) -> b.say("That isn’t a web address or a magnet link.")
        url.substringBefore('?').endsWith(".torrent", true) -> b.downloads.addTorrentFrom(DownloadRequest(url, profileId = b.profileId))
        else -> b.downloads.start(DownloadRequest(url, profileId = b.profileId))
    }
}

private fun speedName(rate: Long) = SPEEDS.find { it.first == rate }?.second ?: "${bytes(rate)}/s"

@Composable
private fun SpeedLimit(now: Long, close: () -> Unit, pick: (Long) -> Unit) = AlertDialog(close, title = { Text("Speed limit") }, text = {
    Column(Modifier.verticalScroll(rememberScrollState())) {
        for ((v, name) in SPEEDS) Row2(if (v == 0L) "None of its own" else name, end = { RadioButton(v == now, null) }) { close(); pick(v) }
    }
}, confirmButton = { TextButton(close) { Text("Cancel") } })

/** Asks for another address of the same file; stays open until it's the right one. */
@Composable
private fun NewLink(b: Browser, d: Download, close: () -> Unit) {
    var url by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    AlertDialog(close, title = { Text("Continue with a new link") }, text = {
        Column {
            Text("Copy the download link again on the page this file came from, and paste it here. What you already have is kept.")
            OutlinedTextField(url, { url = it; error = null }, Modifier.fillMaxWidth().padding(top = 12.dp), label = { Text("Link") }, singleLine = true, isError = error != null, supportingText = (if (busy) "Checking that it’s the same file…" else error)?.let { { Text(it) } })
        }
    }, confirmButton = { TextButton({ busy = true; b.continueDownload(d.id, url) { e -> busy = false; error = e; if (e == null) close() } }, enabled = !busy && url.isNotBlank()) { Text("Continue") } }, dismissButton = { TextButton(close) { Text("Cancel") } })
}

/** A torrent's files: which to download, and once it's done, a way to open them. */
@Composable
private fun TorrentFiles(b: Browser, id: String, close: () -> Unit, open: (TorrentFile) -> Unit) {
    val list by b.downloads.list.collectAsState()
    val d = list.find { it.id == id } ?: return
    val done = d.status == DownloadStatus.Completed
    val before = remember { b.downloads.torrents.files(id) }
    var files by remember { mutableStateOf(before) }
    val shown = files.withIndex().filter { !it.value.pad && (!done || it.value.on) }
    AlertDialog(close, title = { Text(if (done) "Files" else "Choose files") }, text = {
        LazyColumn {
            items(shown.size) { n ->
                val (i, f) = shown[n]
                val flip = { files = files.toMutableList().also { it[i] = f.copy(on = !f.on) } }
                Row2(f.path.substringAfter('/'), bytes(f.size), end = if (done) null else { { Checkbox(f.on, null) } }) { if (done) open(f) else flip() }
            }
        }
    }, confirmButton = {
        if (done) TextButton(close) { Text("Done") }
        else TextButton({ close(); if (files != before) b.downloads.torrents.setFiles(id, files, !d.private) }, enabled = shown.any { it.value.on }) { Text("Save") }
    }, dismissButton = if (done) null else { { TextButton(close) { Text("Cancel") } } })
}

private fun fileIcon(mime: String) = when (mime.substringBefore('/')) {
    "image" -> Icons.Outlined.Image; "video" -> Icons.Outlined.Movie; "audio" -> Icons.Outlined.MusicNote
    else -> if (mime.contains("android.package")) Icons.Outlined.Android else if (mime.contains("zip") || mime.contains("compressed")) Icons.Outlined.FolderZip else Icons.Outlined.Description
}

@Composable
private fun Offline(b: Browser, hit: (List<String>) -> Boolean, play: (OfflineItem, String) -> Unit) {
    val list by b.offline.list.collectAsState()
    var delete by remember { mutableStateOf<OfflineItem?>(null) }
    var pick by remember { mutableStateOf<OfflineItem?>(null) }
    val page = { i: OfflineItem -> b.openSavedPage(File(b.offline.folder(i), "page.mht"), i.title) }
    Items(list.filter { hit(listOf(it.title, it.pageUrl)) }, Icons.Outlined.DownloadForOffline, if (list.isEmpty()) "Pages and videos you save for offline appear here. Use Save in the menu." else "No results.", { it.id }) { i ->
        Column {
            val text = when (i.status) {
                OfflineStatus.Completed -> listOfNotNull(if (i.videos.isNotEmpty()) plural(i.videos.size, "video") else null, if (i.hasPage) "page" else null, prettyUrl(i.pageUrl).substringBefore('/')).joinToString(" · ") + (i.error?.let { "\n$it" } ?: "")
                OfflineStatus.Queued -> "Waiting its turn"
                OfflineStatus.Failed -> (i.error ?: "Failed") + if (i.hasPage) " The page itself is saved." else ""
                else -> i.stage
            }
            Row2(i.title, text, icon = { Icon(if (i.videos.isNotEmpty()) Icons.Outlined.Movie else Icons.Outlined.Article, null) }, end = {
                Row {
                    when (i.status) {
                        OfflineStatus.Working, OfflineStatus.Queued -> IconButton({ b.offline.pause(i.id) }) { Icon(Icons.Filled.Pause, "Pause") }
                        OfflineStatus.Paused, OfflineStatus.Failed -> IconButton({ b.offline.resume(i.id) }) { Icon(if (i.status == OfflineStatus.Failed) Icons.Filled.Refresh else Icons.Filled.PlayArrow, "Resume") }
                        else -> Unit
                    }
                    IconButton({ delete = i }) { Icon(Icons.Outlined.Delete, "Delete") }
                }
            }) { if (i.videos.size + (if (i.hasPage) 1 else 0) > 1) pick = i else if (i.videos.isNotEmpty()) play(i, i.videos[0]) else if (i.hasPage) page(i) }
            if (i.status == OfflineStatus.Working) { if (i.progress > 0) LinearProgressIndicator({ i.progress / 100 }, Modifier.fillMaxWidth().padding(horizontal = 16.dp), drawStopIndicator = {}) else LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) }
        }
    }
    pick?.let { i ->
        Sheet({ pick = null }) {
            Text(i.title, Modifier.padding(16.dp), style = MaterialTheme.typography.titleMedium)
            for (v in i.videos) IconRow(Icons.Outlined.PlayCircle, v.substringBeforeLast('.').replace('_', ' ')) { pick = null; play(i, v) }
            if (i.hasPage) IconRow(Icons.Outlined.Article, "The page") { pick = null; page(i) }
        }
    }
    delete?.let { i -> Confirm("Delete “${i.title}”?", "The saved page and videos are deleted from this phone.", "Delete", { delete = null }) { b.offline.delete(i.id) } }
}

@Composable
private fun Devices(b: Browser, hit: (List<String>) -> Boolean) {
    val list by b.sync.remoteTabs.collectAsState()
    val cfg by b.sync.config.flow.collectAsState()
    if (cfg.paired == null) return Column { EmptyState(Icons.Outlined.Devices, "Pair Bro on your computer to see the tabs open there, and keep bookmarks and history the same on both."); Row(Modifier.fillMaxWidth(), Arrangement.Center) { Button({ b.screen = Screen.Settings }) { Text("Set up sync") } } }
    if (list.isEmpty()) return EmptyState(Icons.Outlined.Devices, "No tabs open on your other devices.")
    LazyColumn(Modifier.fillMaxSize()) {
        for (d in list) {
            item(d.id) { SectionTitle("${d.name} · ${ago(d.ts)}") }
            items(d.tabs.filter { hit(listOf(it.title, it.url)) }) { t -> Row2(t.title.ifBlank { prettyUrl(t.url) }, prettyUrl(t.url), icon = { SiteIcon(b, t.url) }) { b.newTab(t.url) } }
        }
    }
}
