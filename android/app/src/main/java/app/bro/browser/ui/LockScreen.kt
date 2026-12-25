package app.bro.browser.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser

/** All there is to see until the right finger, face or PIN turns up. */
@Composable
fun LockScreen(b: Browser, act: MainActivity) {
    val onlyPrivate = b.stores.prefs.value.appLock == "private"
    val ask = { act.unlock(if (onlyPrivate) "Show private tabs" else "Unlock Bro") { b.lock.opened() } }
    LifecycleResumeEffect(Unit) { ask(); onPauseOrDispose { } }
    BackHandler { act.moveTaskToBack(true) }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing), Arrangement.Center, Alignment.CenterHorizontally) {
            Locked(Modifier, ask)
            if (onlyPrivate) {
                TextButton({ b.tabs.lastOrNull { !it.private }?.let(b::activate) ?: b.newTab(profileId = b.stores.profiles.value.current) }) { Text("Go to my other tabs") }
                TextButton({ b.closeAll(b.tabs.filter { it.private }) }) { Text("Close private tabs") }
            }
        }
    }
}

@Composable
fun Locked(modifier: Modifier, unlock: () -> Unit) = Column(modifier.fillMaxWidth().padding(32.dp), Arrangement.Center, Alignment.CenterHorizontally) {
    Icon(Icons.Filled.Lock, null, Modifier.size(44.dp), tint = MaterialTheme.colorScheme.primary)
    Spacer(Modifier.height(18.dp))
    Text("Locked", style = MaterialTheme.typography.headlineSmall)
    Spacer(Modifier.height(22.dp))
    Button(unlock) { Text("Unlock") }
}
