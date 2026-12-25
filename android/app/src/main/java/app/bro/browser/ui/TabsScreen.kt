package app.bro.browser.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.VolumeOff
import androidx.compose.material.icons.automirrored.outlined.VolumeUp
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.LibraryView
import app.bro.browser.browser.Screen
import app.bro.browser.browser.Tab
import app.bro.browser.data.GROUP_COLORS
import app.bro.browser.data.TabGroupInfo
import app.bro.browser.data.isWeb

fun groupColor(g: TabGroupInfo) = Color(GROUP_COLORS[g.color] ?: 0xFF5F6368)

/** All open tabs: pinned first, then groups and loose tabs in order. */
@Composable
fun TabsScreen(b: Browser, act: MainActivity) {
    var private by remember { mutableStateOf(b.active?.private == true) }
    var q by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var menuFor by remember { mutableStateOf<Tab?>(null) }
    var groupMenu by remember { mutableStateOf<String?>(null) }
    var more by remember { mutableStateOf(false) }
    var naming by remember { mutableStateOf(false) }
    var closeAll by remember { mutableStateOf(false) }
    val leave = { b.screen = Screen.Browse }
    BackHandler { if (searching) { searching = false; q = "" } else leave() }

    BroTheme(b.stores.prefs.flow.collectAsState().value.theme, private) {
        if (b.screen == Screen.Tabs) SystemBars(private || isDark(b.stores.prefs.value.theme))
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.windowInsetsPadding(WindowInsets.safeDrawing)) {
                Row(Modifier.fillMaxWidth().height(60.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (searching) {
                        IconButton({ searching = false; q = "" }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Stop searching") }
                        TextField(q, { q = it }, Modifier.weight(1f), placeholder = { Text("Search tabs") }, singleLine = true, colors = TextFieldDefaults.colors(focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent, focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent))
                    } else {
                        Spacer(Modifier.width(8.dp))
                        FilterChip(!private, { private = false }, { Text(plural(b.tabs.count { !it.private }, "tab")) })
                        Spacer(Modifier.width(8.dp))
                        FilterChip(private, { private = true }, { Text("${b.tabs.count { it.private }} private") }, leadingIcon = { Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(16.dp)) })
                        Spacer(Modifier.weight(1f))
                        IconButton({ searching = true }) { Icon(Icons.Filled.Search, "Search tabs") }
                    }
                    Box {
                        IconButton({ more = true }) { Icon(Icons.Filled.MoreVert, "Tab options") }
                        DropdownMenu(more, { more = false }) {
                            DropdownMenuItem({ Text("Reopen closed tab") }, { more = false; b.reopen() }, enabled = b.canReopen)
                            DropdownMenuItem({ Text("Save tabs as a session") }, { more = false; naming = true }, enabled = b.openTabs().isNotEmpty())
                            DropdownMenuItem({ Text("Tabs from other devices") }, { more = false; b.showLibrary(LibraryView.Devices) })
                            DropdownMenuItem({ Text(if (private) "Close private tabs" else "Close all tabs") }, { more = false; closeAll = true })
                        }
                    }
                }
                val list = b.tabs.filter { it.private == private && (q.isBlank() || q.lowercase().split(' ').all { w -> it.label.lowercase().contains(w) || it.url.lowercase().contains(w) }) }
                if (private && b.lock.privateLocked) Locked(Modifier.weight(1f)) { act.unlock("Show private tabs") { b.lock.opened() } }
                else if (list.isEmpty()) EmptyState(if (private) Icons.Outlined.VisibilityOff else Icons.Outlined.Tab, if (q.isNotBlank()) "No open tab matches." else if (private) "Private tabs leave no history, and their cookies go when the last one closes." else "No tabs open.", Modifier.weight(1f))
                else {
                    val grid = rememberLazyGridState(maxOf(0, list.indexOfFirst { it.id == b.activeId } - 2))
                    LazyVerticalGrid(GridCells.Adaptive(160.dp), Modifier.weight(1f), grid, contentPadding = PaddingValues(12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        var last: String? = null
                        for (t in list) {
                            val g = t.groupId?.let { b.groups[it] }
                            if (g != null && g.id != last) item("g${g.id}", { GridItemSpan(maxLineSpan) }) {
                                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).combinedClickable(onLongClick = { groupMenu = g.id }) { b.updateGroup(g.id, collapsed = !g.collapsed) }.padding(vertical = 6.dp, horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Box(Modifier.size(12.dp).clip(CircleShape).background(groupColor(g)))
                                    Text(g.name.ifBlank { "Group" }, Modifier.padding(horizontal = 10.dp), fontWeight = FontWeight.SemiBold)
                                    Text("${list.count { it.groupId == g.id }}", color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Spacer(Modifier.weight(1f))
                                    IconButton({ groupMenu = g.id }, Modifier.size(36.dp)) { Icon(Icons.Filled.MoreHoriz, "Group options") }
                                    Icon(if (g.collapsed) Icons.Filled.ExpandMore else Icons.Filled.ExpandLess, if (g.collapsed) "Expand" else "Collapse")
                                }
                            }
                            else if (g == null && last != null) item("end$last", { GridItemSpan(maxLineSpan) }) { HorizontalDivider() } // the group stops here
                            last = g?.id
                            if (g?.collapsed != true || q.isNotBlank()) item(t.id) { TabCard(b, t, g, Modifier.animateItem(), { menuFor = t }) }
                        }
                    }
                }
                Row(Modifier.fillMaxWidth().padding(10.dp), Arrangement.Center) {
                    Button({ b.newTab(private = private, editAddress = true) }) { Icon(Icons.Filled.Add, null); Spacer(Modifier.width(6.dp)); Text(if (private) "New private tab" else "New tab") }
                }
            }
            menuFor?.let { TabMenu(b, it) { menuFor = null } }
            groupMenu?.let { id -> b.groups[id]?.let { GroupMenu(b, it) { groupMenu = null } } }
            if (naming) AskText("Save open tabs", java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(java.util.Date()), "Name", onDismiss = { naming = false }) { b.stores.saveSession(it, b.openTabs()); b.say("Session saved") }
            if (closeAll) Confirm(if (private) "Close all private tabs?" else "Close all tabs?", if (private) "Their cookies and site data are deleted." else "Pinned tabs stay open.", "Close", { closeAll = false }) { b.closeAll(b.tabs.filter { it.private == private && !it.pinned }) }
        }
    }
}

@Composable
private fun TabCard(b: Browser, t: Tab, g: TabGroupInfo?, modifier: Modifier, menu: () -> Unit) {
    val c = MaterialTheme.colorScheme
    val active = t.id == b.activeId
    Column(
        modifier.fillMaxWidth().height(208.dp).clip(RoundedCornerShape(16.dp)).background(c.surfaceContainer)
            .border(if (active) 2.5.dp else 1.dp, if (active) c.primary else g?.let { groupColor(it) } ?: c.outlineVariant, RoundedCornerShape(16.dp))
            .combinedClickable(onLongClick = menu) { b.activate(t); b.screen = Screen.Browse },
    ) {
        Row(Modifier.fillMaxWidth().height(42.dp).padding(start = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            if (t.pinned) Icon(Icons.Filled.PushPin, "Pinned", Modifier.size(15.dp), tint = c.primary) else SiteIcon(b, t.url, 18.dp, t.icon)
            Text(t.label, Modifier.weight(1f).padding(horizontal = 8.dp), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (b.playing?.let { it.on && it.tabId == t.id } == true && !t.muted) Icon(Icons.AutoMirrored.Outlined.VolumeUp, "Playing", Modifier.size(16.dp), tint = c.primary)
            if (t.muted) Icon(Icons.AutoMirrored.Outlined.VolumeOff, "Muted", Modifier.size(16.dp))
            IconButton({ b.close(t) }, Modifier.size(42.dp)) { Icon(Icons.Filled.Close, "Close ${t.label}", Modifier.size(18.dp)) }
        }
        Box(Modifier.fillMaxSize().padding(horizontal = 5.dp).padding(bottom = 5.dp).clip(RoundedCornerShape(11.dp)).background(c.surface), Alignment.Center) {
            val pic = t.thumb
            if (pic != null && t.url.isNotEmpty()) Image(pic.asImageBitmap(), null, Modifier.fillMaxSize().alpha(if (t.view == null) 0.55f else 1f), Alignment.TopCenter, ContentScale.Crop)
            else SiteIcon(b, t.url, 40.dp, t.icon)
            if (t.view == null && t.url.isNotEmpty()) Icon(Icons.Outlined.Bedtime, "Asleep", Modifier.align(Alignment.BottomEnd).padding(7.dp).size(18.dp), tint = c.onSurfaceVariant)
            val names = b.stores.profiles.value.profiles
            if (!t.private && names.size > 1) Box(Modifier.align(Alignment.BottomStart).padding(8.dp).size(11.dp).clip(CircleShape).background(hexColor(b.stores.profile(t.profileId).color)).semantics { contentDescription = b.stores.profile(t.profileId).name })
        }
    }
}

/** Long-press on a tab: the desktop's right-click tab menu. */
@Composable
private fun TabMenu(b: Browser, t: Tab, close: () -> Unit) = Sheet(close) {
    val run = { f: () -> Unit -> { close(); f() } }
    Text(t.label, Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
    IconRow(Icons.Outlined.PushPin, if (t.pinned) "Unpin" else "Pin", onClick = run { b.setPinned(t, !t.pinned) })
    IconRow(Icons.AutoMirrored.Outlined.VolumeOff, if (t.muted) "Unmute" else "Mute", onClick = run { b.setMuted(t, !t.muted) })
    IconRow(Icons.Outlined.ContentCopy, "Duplicate", onClick = run { b.duplicate(t) })
    if (t.id != b.activeId) IconRow(Icons.Outlined.VerticalSplit, "Open in split view with current tab", onClick = run { b.splitWith(t) })
    if (t.id != b.activeId && t.view != null) IconRow(Icons.Outlined.Bedtime, "Put to sleep", onClick = run { b.sleep(t) })
    val i = b.tabs.indexOf(t)
    IconRow(Icons.Filled.KeyboardArrowUp, "Move earlier", onClick = { b.move(t, i - 1) })
    IconRow(Icons.Filled.KeyboardArrowDown, "Move later", onClick = { b.move(t, i + 1) })
    if (!t.private && isWeb(t.url)) {
        IconRow(Icons.Outlined.StarBorder, "Bookmark", onClick = run { b.toggleBookmark(t) })
        b.sync.paired?.let { p -> IconRow(Icons.Outlined.Computer, "Send to ${p.name}", onClick = run { b.sync.send(t.url, t.title) }) }
    }
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Outlined.CreateNewFolder, "Add to new group", onClick = run { b.newGroup(t) })
    for (g in b.groups.values.filter { it.id != t.groupId && b.tabs.any { x -> x.groupId == it.id && x.private == t.private } }) Row2("Add to ${g.name.ifBlank { "group" }}", icon = { Box(Modifier.size(14.dp).clip(CircleShape).background(groupColor(g))) }, onClick = run { b.addToGroup(t, g.id) })
    if (t.groupId != null) IconRow(Icons.Outlined.FolderOff, "Remove from group", onClick = run { b.addToGroup(t, null) })
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Filled.Close, "Close", onClick = run { b.close(t) })
    IconRow(Icons.Outlined.ClearAll, "Close other tabs", onClick = run { b.closeAll(b.tabs.filter { it !== t && !it.pinned && it.private == t.private }) })
}

@Composable
private fun GroupMenu(b: Browser, g: TabGroupInfo, close: () -> Unit) = Sheet(close) {
    var name by remember { mutableStateOf(g.name) }
    OutlinedTextField(name, { name = it; b.updateGroup(g.id, name = it) }, Modifier.fillMaxWidth().padding(16.dp), label = { Text("Group name") }, singleLine = true)
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp)) {
        for ((k, v) in GROUP_COLORS) Box(Modifier.padding(5.dp).size(38.dp).clip(CircleShape).background(Color(v)).clickable(onClickLabel = k) { b.updateGroup(g.id, color = k) }.semantics { contentDescription = k }, Alignment.Center) { if (g.color == k) Icon(Icons.Filled.Check, "Chosen", tint = Color.White) }
    }
    Spacer(Modifier.height(8.dp))
    val tabs = b.tabs.filter { it.groupId == g.id }
    IconRow(Icons.Outlined.FolderOff, "Ungroup") { close(); tabs.forEach { b.addToGroup(it, null) } }
    IconRow(Icons.Filled.Close, "Close group") { close(); b.closeAll(tabs) }
}
