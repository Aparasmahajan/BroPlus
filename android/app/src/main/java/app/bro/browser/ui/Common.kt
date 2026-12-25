package app.bro.browser.ui

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.text.format.DateUtils
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bro.browser.browser.Browser
import app.bro.browser.web.hostOf
import android.graphics.Bitmap

fun hexColor(s: String): Color = runCatching { Color(android.graphics.Color.parseColor(s)) }.getOrDefault(Color.Gray)

/** The site's icon, or its first letter. */
@Composable
fun SiteIcon(b: Browser, url: String, size: Dp = 24.dp, known: Bitmap? = null) {
    val icon by produceState(known ?: b.icons.cached(url), url, known) { value = known ?: b.icons.load(url) }
    val i = icon
    if (i != null && !i.isRecycled) Image(i.asImageBitmap(), null, Modifier.size(size).clip(RoundedCornerShape(size / 5)))
    else Box(Modifier.size(size).clip(RoundedCornerShape(size / 5)).background(MaterialTheme.colorScheme.surfaceContainerHighest), Alignment.Center) {
        Text(hostOf(url).removePrefix("www.").take(1).uppercase().ifEmpty { "•" }, fontSize = (size.value * 0.5f).sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** One line of a list: icon, title, detail, something at the end. */
@Composable
fun Row2(
    title: String, detail: String? = null, modifier: Modifier = Modifier, icon: (@Composable () -> Unit)? = null, end: (@Composable () -> Unit)? = null,
    danger: Boolean = false, onLong: (() -> Unit)? = null, onClick: (() -> Unit)? = null,
) {
    Row(
        modifier.fillMaxWidth().then(if (onClick != null || onLong != null) Modifier.combinedClickable(onClick = { onClick?.invoke() }, onLongClick = onLong) else Modifier).heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) { Box(Modifier.width(24.dp), Alignment.Center) { icon() }; Spacer(Modifier.width(16.dp)) }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis, color = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
            if (!detail.isNullOrBlank()) Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 4, overflow = TextOverflow.Ellipsis)
        }
        if (end != null) { Spacer(Modifier.width(12.dp)); end() }
    }
}

@Composable
fun IconRow(icon: ImageVector, title: String, detail: String? = null, danger: Boolean = false, end: (@Composable () -> Unit)? = null, onClick: () -> Unit) =
    Row2(title, detail, icon = { Icon(icon, null, tint = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant) }, danger = danger, end = end, onClick = onClick)

@Composable
fun SwitchRow(title: String, detail: String? = null, on: Boolean, enabled: Boolean = true, set: (Boolean) -> Unit) =
    Row2(title, detail, end = { Switch(on, null, enabled = enabled) }, onClick = { if (enabled) set(!on) })

@Composable
fun SectionTitle(text: String) = Text(text, Modifier.padding(start = 16.dp, end = 16.dp, top = 22.dp, bottom = 6.dp), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)

@Composable
fun EmptyState(icon: ImageVector, text: String, modifier: Modifier = Modifier) = Column(modifier.fillMaxWidth().padding(horizontal = 40.dp, vertical = 72.dp), horizontalAlignment = Alignment.CenterHorizontally) {
    Icon(icon, null, Modifier.size(44.dp), tint = MaterialTheme.colorScheme.outline)
    Spacer(Modifier.height(14.dp))
    Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Bar(title: String, back: () -> Unit, actions: @Composable RowScope.() -> Unit = {}) = TopAppBar(
    title = { Text(title) },
    navigationIcon = { IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
    actions = actions,
    colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.surface),
)

@Composable
fun AskText(title: String, initial: String = "", label: String? = null, ok: String = "Save", onDismiss: () -> Unit, onOk: (String) -> Unit) {
    val text = remember { TextFieldState(initial, TextRange(0, initial.length)) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val done = { onOk(text.text.toString()); onDismiss() }
    AlertDialog(
        onDismissRequest = onDismiss, title = { Text(title) },
        text = { OutlinedTextField(text, Modifier.fillMaxWidth().focusRequester(focus), label = label?.let { { Text(it) } }, lineLimits = TextFieldLineLimits.SingleLine, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done), onKeyboardAction = { done() }) },
        confirmButton = { TextButton(done) { Text(ok) } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun Confirm(title: String, text: String, ok: String, onDismiss: () -> Unit, onOk: () -> Unit) = AlertDialog(
    onDismissRequest = onDismiss, title = { Text(title) }, text = { Text(text) },
    confirmButton = { TextButton({ onDismiss(); onOk() }) { Text(ok) } }, dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
)

fun copyText(c: Context, text: String, secret: Boolean = false) {
    val clip = ClipData.newPlainText("Bro", text)
    if (secret && Build.VERSION.SDK_INT >= 33) clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
    c.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}

fun shareText(c: Context, text: String, title: String? = null) = runCatching {
    c.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text).putExtra(Intent.EXTRA_SUBJECT, title), null))
}

fun ago(ts: Long): String = if (System.currentTimeMillis() - ts < 60_000) "just now" else DateUtils.getRelativeTimeSpanString(ts, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString()
fun bytes(n: Long): String { if (n < 0) return "?"; var x = n.toDouble(); var i = 0; val u = listOf("B", "KB", "MB", "GB"); while (x >= 1000 && i < 3) { x /= 1000; i++ }; return if (i == 0 || x >= 100) "%.0f %s".format(x, u[i]) else "%.1f %s".format(x, u[i]) }
fun plural(n: Int, one: String, many: String = one + "s") = "$n ${if (n == 1) one else many}"

/** Asks for a time of day, "HH:MM". */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AskTime(title: String, initial: String, ok: String = "Save", onDismiss: () -> Unit, onOk: (String) -> Unit) {
    val c = androidx.compose.ui.platform.LocalContext.current
    val s = rememberTimePickerState(initial.substringBefore(':').toInt(), initial.substringAfter(':').toInt(), android.text.format.DateFormat.is24HourFormat(c))
    AlertDialog(onDismiss, title = { Text(title) }, text = { TimeInput(s) },
        confirmButton = { TextButton({ onDismiss(); onOk("%02d:%02d".format(java.util.Locale.ROOT, s.hour, s.minute)) }) { Text(ok) } }, dismissButton = { TextButton(onDismiss) { Text("Cancel") } })
}
