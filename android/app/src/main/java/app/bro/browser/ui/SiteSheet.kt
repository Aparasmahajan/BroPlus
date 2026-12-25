package app.bro.browser.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.bro.browser.browser.Browser
import app.bro.browser.browser.Tab
import app.bro.browser.data.SiteSettings
import app.bro.browser.web.displayHost
import app.bro.browser.web.hostOf
import app.bro.browser.web.siteOf

/** Tap the lock in the address bar: how safe this site is, and what it may do. */
@Composable
fun SiteSheet(b: Browser, tab: Tab, close: () -> Unit) = Sheet(close) {
    val sites by b.stores.sites.flow.collectAsState()
    var turn by remember { mutableIntStateOf(0) } // private tabs' choices aren't in a flow
    val s = remember(sites, turn) { b.site(tab.url, tab.private) }
    val may = remember(sites, turn) { b.allowed(tab.url, tab.private) }
    val prefs by b.stores.prefs.flow.collectAsState()
    val set = { reload: Boolean, fn: (SiteSettings) -> SiteSettings -> b.setSite(tab.url, tab.private, fn = fn); turn++; if (reload) b.refreshSite(tab) else b.applyPageSettings() }
    val secure = tab.url.startsWith("https://")
    val c = MaterialTheme.colorScheme

    Text(displayHost(tab.url), Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.titleLarge)
    val by = if (secure) tab.view?.web?.certificate?.issuedBy?.let { it.oName?.ifBlank { null } ?: it.cName } else null
    Row2(
        if (secure) "Your connection is encrypted" else "Your connection isn’t encrypted", if (secure) by?.let { "Certificate from $it" } else "Others on the network can read and change this page. Don’t type passwords here.",
        icon = { Icon(if (secure) Icons.Filled.Lock else Icons.Filled.LockOpen, null, tint = if (secure) c.onSurfaceVariant else c.error) },
    )
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    val ads = s.ads != false
    IconRow(Icons.Outlined.Shield, "Block ads on ${siteOf(hostOf(tab.url))}", if (!prefs.adblock) "Ad blocking is off everywhere" else if (ads) "${tab.blocked} blocked on this page" else "Ads are allowed here", end = { Switch(ads && prefs.adblock, null, enabled = prefs.adblock) }) { if (prefs.adblock) set(true) { it.copy(ads = if (ads) false else null) } }
    IconRow(Icons.Outlined.Code, "JavaScript", if (s.js == false) "Off: buttons and menus may not work" else "Most sites need it", end = { Switch(s.js != false, null) }) { set(true) { it.copy(js = if (s.js == false) null else false) } }
    IconRow(Icons.Outlined.DesktopWindows, "Always the desktop site", end = { Switch(s.desktop == true, null) }) { set(true) { it.copy(desktop = if (s.desktop == true) null else true) } }
    val zoom = s.textZoom ?: prefs.textZoom
    val step = { by2: Int -> val z = (zoom + by2).coerceIn(50, 200); set(false) { it.copy(textZoom = z.takeIf { z != prefs.textZoom }) } }
    Row2("Text size here", icon = { Icon(Icons.Outlined.FormatSize, null, tint = c.onSurfaceVariant) }, end = {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton({ step(-10) }, enabled = zoom > 50) { Icon(Icons.Filled.Remove, "Smaller") }
            Text("$zoom%", Modifier.widthIn(min = 44.dp))
            IconButton({ step(10) }, enabled = zoom < 200) { Icon(Icons.Filled.Add, "Bigger") }
        }
    })
    // Only what the site has already asked for and you told Bro to remember.
    val allow = { fn: (SiteSettings) -> SiteSettings -> b.setSite(tab.url, tab.private, exact = true, fn = fn); turn++; Unit }
    may.camera?.let { on -> IconRow(Icons.Outlined.PhotoCamera, "Camera", if (on) "Allowed" else "Blocked", end = { TextButton({ allow { it.copy(camera = null) } }) { Text("Ask again") } }) { allow { it.copy(camera = !on) } } }
    may.microphone?.let { on -> IconRow(Icons.Outlined.Mic, "Microphone", if (on) "Allowed" else "Blocked", end = { TextButton({ allow { it.copy(microphone = null) } }) { Text("Ask again") } }) { allow { it.copy(microphone = !on) } } }
    may.location?.let { on -> IconRow(Icons.Outlined.LocationOn, "Location", if (on) "Allowed" else "Blocked", end = { TextButton({ allow { it.copy(location = null) } }) { Text("Ask again") } }) { allow { it.copy(location = !on) } } }
    HorizontalDivider(Modifier.padding(vertical = 6.dp))
    IconRow(Icons.Outlined.Delete, "Delete this site’s cookies and data", "Signs you out of it", danger = true) { close(); b.clearSite(tab) }
    if (tab.private) Text("Changes made in a private tab are forgotten with your last private tab.", Modifier.padding(horizontal = 16.dp, vertical = 8.dp), color = c.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
}

fun siteSummary(s: SiteSettings): String = listOfNotNull(
    if (s.ads == false) "ads allowed" else null, if (s.js == false) "no JavaScript" else null, if (s.desktop == true) "desktop site" else if (s.desktop == false) "phone site" else null,
    s.textZoom?.let { "text $it%" }, s.camera?.let { if (it) "camera allowed" else "camera blocked" }, s.microphone?.let { if (it) "microphone allowed" else "microphone blocked" },
    s.location?.let { if (it) "location allowed" else "location blocked" },
).joinToString(", ").replaceFirstChar(Char::uppercase)
