package app.broplus.scanner

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import app.broplus.scanner.ui.BroPlusTheme
import app.broplus.scanner.ui.BrowseScreen
import app.broplus.scanner.ui.ScanScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val scan = ScanState()
        val browse = BrowseState()
        // The engine runs in a headless WebView; its callbacks feed the Scan state. Both tabs share it,
        // so vulnerabilities found while browsing show up in the Scan tab's findings.
        val host = ScanEngineHost(
            context = this,
            emitFindings = scan::onFindings,
            emitProgress = scan::onProgress,
            emitResult = scan::onResult,
        )
        setContent {
            BroPlusTheme {
                Surface(Modifier.fillMaxSize()) {
                    var tab by remember { mutableIntStateOf(0) }
                    Column(Modifier.fillMaxSize()) {
                        TabRow(selectedTabIndex = tab) {
                            Tab(selected = tab == 0, onClick = { tab = 0 }, text = { Text("Scan") })
                            Tab(selected = tab == 1, onClick = { tab = 1 }, text = { Text("Browse") })
                        }
                        Column(Modifier.weight(1f)) {
                            when (tab) {
                                0 -> ScanScreen(scan, host)
                                else -> BrowseScreen(browse, host)
                            }
                        }
                    }
                }
            }
        }
    }
}
