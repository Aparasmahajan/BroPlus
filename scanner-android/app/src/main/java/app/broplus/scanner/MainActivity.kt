package app.broplus.scanner

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import app.broplus.scanner.ui.BroPlusTheme
import app.broplus.scanner.ui.ScanScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val state = ScanState()
        // The engine runs in a headless WebView; its callbacks feed the Compose state.
        val host = ScanEngineHost(
            context = this,
            emitFindings = state::onFindings,
            emitProgress = state::onProgress,
            emitResult = state::onResult,
        )
        setContent {
            BroPlusTheme {
                Surface(Modifier.fillMaxSize()) {
                    ScanScreen(state, host)
                }
            }
        }
    }
}
