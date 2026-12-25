package app.broplus.scanner.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val Scheme = darkColorScheme(
    primary = Color(0xFF4FD1C5),
    background = Color(0xFF0E1116),
    surface = Color(0xFF151A21),
    onPrimary = Color(0xFF07201D),
)

@Composable
fun BroPlusTheme(content: @Composable () -> Unit) {
    // Always the dark scheme — this is a tool, and the dark palette matches the icon.
    @Suppress("UNUSED_EXPRESSION") isSystemInDarkTheme()
    MaterialTheme(colorScheme = Scheme, content = content)
}
