package app.bro.browser.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.LinkTarget
import app.bro.browser.browser.Prompt
import app.bro.browser.data.isWeb
import app.bro.browser.web.cleanLink
import kotlinx.coroutines.launch

/** What pages (and Bro) ask, one question at a time, and the long-press menu. */
@Composable
fun Dialogs(b: Browser, act: MainActivity) {
    b.pressed?.let { LinkMenu(b, act, it) { b.pressed = null } }
    val p = b.prompts.firstOrNull() ?: return
    val done = { b.prompts.remove(p) }
    val cancel: () -> Unit = { done(); p.cancel() }
    key(p) {
        when (p) {
            is Prompt.Permission -> {
                var keep by remember { mutableStateOf(false) }
                val say = { yes: Boolean -> if (keep) p.remember?.invoke(yes); done(); if (yes) act.withPermissions(p.android, p.answer) else p.answer(false) }
                AlertDialog(cancel, title = { Text("Allow ${p.host}?") }, text = {
                    Column {
                        Text("This site wants to ${p.what}.")
                        if (p.remember != null) Row(Modifier.fillMaxWidth().padding(top = 8.dp).toggleable(keep, role = Role.Checkbox) { keep = it }, verticalAlignment = Alignment.CenterVertically) { Checkbox(keep, null, Modifier.padding(end = 10.dp, top = 8.dp, bottom = 8.dp)); Text("Remember for this site") }
                    }
                }, confirmButton = { TextButton({ say(true) }) { Text("Allow") } }, dismissButton = { TextButton({ say(false) }) { Text("Don’t allow") } })
            }
            is Prompt.OpenApp -> AlertDialog(cancel, title = { Text("Leave Bro?") }, text = { Text("This link opens in ${p.label}.") },
                confirmButton = { TextButton({ done(); runCatching { act.startActivity(p.intent) }.onFailure { b.say("Couldn’t open ${p.label}.") } }) { Text("Open") } }, dismissButton = { TextButton(cancel) { Text(if (p.fallback != null) "Stay here" else "Cancel") } })
            is Prompt.HttpAuth -> {
                var user by remember { mutableStateOf("") }
                var pass by remember { mutableStateOf("") }
                AlertDialog(cancel, title = { Text("Sign in to ${p.host}") }, text = {
                    Column {
                        if (p.realm.isNotBlank()) Text("The site says: “${p.realm.take(120)}”", Modifier.padding(bottom = 8.dp))
                        OutlinedTextField(user, { user = it }, label = { Text("User name") }, singleLine = true)
                        OutlinedTextField(pass, { pass = it }, label = { Text("Password") }, singleLine = true, visualTransformation = PasswordVisualTransformation())
                    }
                }, confirmButton = { TextButton({ done(); p.answer(user to pass) }) { Text("Sign in") } }, dismissButton = { TextButton(cancel) { Text("Cancel") } })
            }
            is Prompt.Torrent -> AlertDialog(cancel, title = { Text("Download this torrent?") }, text = {
                Text("${p.name}\n\nTorrents come from other people’s computers, and they can see your internet address. Bro stops sharing when the download is done.")
            }, confirmButton = { TextButton({ done(); p.start() }) { Text("Download") } }, dismissButton = {
                p.otherLabel?.let { TextButton({ done(); p.other() }) { Text(it) } }
                TextButton(cancel) { Text("Cancel") }
            })
            is Prompt.Download -> LaunchedEffect(p) {
                done()
                val name = b.downloads.nameFor(p.request)
                act.createDocument(name, b.downloads.mimeFor(name, p.request.mime)) { uri -> if (uri != null) b.downloads.start(p.request, uri) }
            }
            is Prompt.Pair_ -> PairDialog(b, p, { done() })
        }
    }
}

@Composable
private fun PairDialog(b: Browser, p: Prompt.Pair_, close: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val other = b.sync.paired
    AlertDialog({ if (!busy) close() }, title = { Text("Sync with ${p.pairing.name}?") }, text = {
        Column {
            Text("Bookmarks, history, sessions, open tabs, profiles, search engines and panels from this phone and that computer are combined, then stay the same on both. Only do this with your own computer.")
            if (other != null) Text("This replaces the pairing with ${other.name}.", Modifier.padding(top = 8.dp))
            if (busy) Row(Modifier.padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp); Text("Pairing", Modifier.padding(start = 12.dp)) }
            error?.let { Text(it, Modifier.padding(top = 12.dp), color = MaterialTheme.colorScheme.error) }
        }
    }, confirmButton = {
        TextButton({
            busy = true; error = null
            b.scope.launch {
                error = b.sync.pair(p.pairing)
                busy = false
                if (error == null) { close(); b.say("Paired with ${p.pairing.name}") }
            }
        }, enabled = !busy) { Text(if (error == null) "Sync" else "Try again") }
    }, dismissButton = { TextButton(close, enabled = !busy) { Text("Cancel") } })
}

/** Long-press on a link or picture: the desktop's right-click menu. */
@Composable
private fun LinkMenu(b: Browser, act: MainActivity, t: LinkTarget, close: () -> Unit) = Sheet(close) {
    val run = { f: () -> Unit -> { close(); f() } }
    Text(t.link ?: t.image.orEmpty().take(300), Modifier.padding(horizontal = 16.dp, vertical = 8.dp), maxLines = 3, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
    val link = t.link
    if (isWeb(link)) {
        IconRow(Icons.Filled.Add, "Open in new tab", onClick = run { b.newTab(link!!, t.tab.private, t.tab.profileId, background = true, opener = t.tab); b.say("Opened in a new tab") })
        IconRow(Icons.Outlined.VisibilityOff, "Open in private tab", onClick = run { b.newTab(link!!, private = true) })
        IconRow(Icons.Outlined.VerticalSplit, "Open in split view", onClick = run { b.splitWith(b.newTab(link!!, t.tab.private, t.tab.profileId, background = true, after = t.tab)) })
        if (!t.tab.private) for (p in b.stores.profiles.value.profiles.filter { it.id != t.tab.profileId }) IconRow(Icons.Outlined.Person, "Open in ${p.name}", onClick = run { b.newTab(link!!, profileId = p.id) })
        if (!t.tab.private) b.sync.paired?.let { p -> IconRow(Icons.Outlined.Computer, "Send to ${p.name}", onClick = run { b.sync.send(link!!, t.text.orEmpty()) }) }
        IconRow(Icons.Outlined.FileDownload, "Save link", onClick = run { act.askNotifications(); b.download(t.tab, link!!) })
        IconRow(Icons.Outlined.Share, "Share link", onClick = run { shareText(act, link!!, t.text) })
    }
    if (link != null) IconRow(Icons.Outlined.ContentCopy, "Copy link", onClick = run { copyText(act, if (b.prefs.cleanLinks) cleanLink(link) else link) })
    if (!t.text.isNullOrBlank()) IconRow(Icons.Outlined.TextFields, "Copy link text", onClick = run { copyText(act, t.text) })
    if (t.image != null) {
        if (link != null) HorizontalDivider(Modifier.padding(vertical = 6.dp))
        if (isWeb(t.image)) IconRow(Icons.Outlined.Image, "Open image in new tab", onClick = run { b.newTab(t.image, t.tab.private, t.tab.profileId, opener = t.tab) })
        IconRow(Icons.Outlined.Download, "Save image", onClick = run { act.askNotifications(); b.download(t.tab, t.image) })
        if (isWeb(t.image)) IconRow(Icons.Outlined.ContentCopy, "Copy image address", onClick = run { copyText(act, t.image) })
    }
}
