package app.bro.browser.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

// The desktop's colours (src/ui/styles.css).
private val Light = lightColorScheme(
    primary = Color(0xFF4F46E5), onPrimary = Color.White, primaryContainer = Color(0xFFE4E3FC), onPrimaryContainer = Color(0xFF1F1A78),
    secondary = Color(0xFF565A73), secondaryContainer = Color(0xFFE6E7F2), onSecondaryContainer = Color(0xFF1B1D2B),
    background = Color.White, onBackground = Color(0xFF1A1B1E), surface = Color.White, onSurface = Color(0xFF1A1B1E),
    surfaceVariant = Color(0xFFF1F3F5), onSurfaceVariant = Color(0xFF5F6672), surfaceContainerLowest = Color.White,
    surfaceContainerLow = Color(0xFFF8F9FA), surfaceContainer = Color(0xFFF1F3F5), surfaceContainerHigh = Color(0xFFE9ECEF), surfaceContainerHighest = Color(0xFFE1E5E9),
    outline = Color(0xFFB4BAC2), outlineVariant = Color(0xFFDEE2E6), error = Color(0xFFC9363B),
)
private val Dark = darkColorScheme(
    primary = Color(0xFFA3A2FA), onPrimary = Color(0xFF17145C), primaryContainer = Color(0xFF383787), onPrimaryContainer = Color(0xFFE4E3FC),
    secondary = Color(0xFFC0C3DA), secondaryContainer = Color(0xFF3A3B47), onSecondaryContainer = Color(0xFFE3E4F0),
    background = Color(0xFF1A1B1E), onBackground = Color(0xFFE8EAED), surface = Color(0xFF1A1B1E), onSurface = Color(0xFFE8EAED),
    surfaceVariant = Color(0xFF26272B), onSurfaceVariant = Color(0xFFA6ACB3), surfaceContainerLowest = Color(0xFF141517),
    surfaceContainerLow = Color(0xFF202125), surfaceContainer = Color(0xFF26272B), surfaceContainerHigh = Color(0xFF2F3035), surfaceContainerHighest = Color(0xFF3A3B40),
    outline = Color(0xFF6A6D74), outlineVariant = Color(0xFF3A3B40), error = Color(0xFFFF8A8A),
)
/** Private tabs look unmistakably different, whatever the theme. */
private val Private = Dark.copy(
    primary = Color(0xFFC9B6FF), primaryContainer = Color(0xFF46337A), background = Color(0xFF17131F), surface = Color(0xFF17131F),
    surfaceContainerLow = Color(0xFF1E1929), surfaceContainer = Color(0xFF251F33), surfaceContainerHigh = Color(0xFF30283F), surfaceContainerHighest = Color(0xFF3B324D), surfaceVariant = Color(0xFF251F33),
)

@Composable
fun isDark(theme: String) = when (theme) { "light" -> false; "dark" -> true; else -> isSystemInDarkTheme() }

@Composable
fun BroTheme(theme: String, private: Boolean = false, content: @Composable () -> Unit) =
    MaterialTheme(colorScheme = if (private) Private else if (isDark(theme)) Dark else Light, content = content)
