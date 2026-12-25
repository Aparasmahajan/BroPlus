package app.bro.browser.ui

import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.bro.browser.MainActivity
import app.bro.browser.browser.Browser
import app.bro.browser.browser.Screen

/** Everything on screen: the page, with tabs / library / settings sliding over it. */
@Composable
fun BroUi(b: Browser, act: MainActivity) {
    val prefs by b.stores.prefs.flow.collectAsState()
    val private = b.active?.private == true
    val dark = private || isDark(prefs.theme)
    if (b.screen != Screen.Tabs) SystemBars(dark) // the tab grid has its own look, private or not
    LaunchedEffect(prefs.hideFromCapture, prefs.appLock) { act.applySecure() }

    BroTheme(prefs.theme, private) {
        // Instead of everything else, not over it: menus and dialogs are windows of their own.
        if (b.lock.covers && !b.pip) return@BroTheme LockScreen(b, act)
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) { Box {
            BrowseScreen(b, act, prefs)
            Over(b.screen == Screen.Tabs) { TabsScreen(b, act) }
            Over(b.screen == Screen.Library) { LibraryScreen(b, act) }
            Over(b.screen == Screen.Settings) { SettingsScreen(b, act) }

            val snack = remember { SnackbarHostState() }
            // Not keyed on the notice: clearing it would cancel the message it just showed.
            LaunchedEffect(Unit) {
                snapshotFlow { b.notice }.filterNotNull().collectLatest { n ->
                    b.notice = null
                    if (snack.showSnackbar(n.text, n.button, duration = if (n.button == null) SnackbarDuration.Short else SnackbarDuration.Long) == SnackbarResult.ActionPerformed) n.action()
                }
            }
            if (!b.pip) SnackbarHost(snack, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 56.dp))
            b.fullscreen?.let { Fullscreen(b, act, it) }
        } }
        if (!b.pip) Dialogs(b, act)
    }
}

/** Clock and battery icons that show up against what is behind them. */
@Composable
fun SystemBars(dark: Boolean) {
    val view = LocalView.current
    val window = (LocalActivity.current ?: return).window
    LaunchedEffect(dark) { WindowCompat.getInsetsController(window, view).run { isAppearanceLightStatusBars = !dark; isAppearanceLightNavigationBars = !dark } }
}

/** A page that covers the browser (which stays put underneath, so web pages aren't torn down). */
@Composable
private fun Over(show: Boolean, content: @Composable () -> Unit) = AnimatedVisibility(show, enter = fadeIn() + slideInVertically { it / 12 }, exit = fadeOut() + slideOutVertically { it / 12 }) {
    Surface(Modifier.fillMaxSize().pointerInput(Unit) { detectTapGestures { } }, color = MaterialTheme.colorScheme.surface, content = content)
}

/** A page's video, full screen. */
@Composable
private fun Fullscreen(b: Browser, act: MainActivity, video: View) {
    DisposableEffect(video) {
        val bars = WindowCompat.getInsetsController(act.window, act.window.decorView)
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
        act.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose {
            bars.show(WindowInsetsCompat.Type.systemBars())
            act.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }
    Box(Modifier.fillMaxSize().background(Color.Black)) { Host(video, Modifier.fillMaxSize()) }
    BackHandler { b.exitFullscreen?.invoke() }
}

/** Show an existing view, moving it out of wherever it was. */
@Composable
fun Host(view: View, modifier: Modifier = Modifier) = key(view) {
    AndroidView(
        factory = { c ->
            (view.parent as? ViewGroup)?.removeView(view)
            FrameLayout(c).apply { addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)) }
        },
        modifier = modifier,
        onRelease = { it.removeAllViews() },
    )
}
