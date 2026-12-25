package app.broplus.scanner.ui

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import app.broplus.scanner.BrowseState
import app.broplus.scanner.ScanEngineHost

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun BrowseScreen(state: BrowseState, host: ScanEngineHost) {
    val context = androidx.compose.ui.platform.LocalContext.current
    var showRequests by remember { mutableStateOf(false) }

    // One WebView for the visible browser (separate from the engine's headless one).
    val web = remember {
        WebView(context).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    state.loading = true
                    state.address = url
                    state.pageHost = BrowseState.hostOf(url)
                }
                override fun onPageFinished(view: WebView, url: String) { state.loading = false }

                // Every resource the page requests passes here: log it, and passively scan the
                // page's own requests (same host) through the engine. Returning null lets the
                // WebView load normally — we never alter the page.
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): android.webkit.WebResourceResponse? {
                    val url = request.url.toString()
                    val method = request.method ?: "GET"
                    view.post { state.record(method, url) }
                    if (method.equals("GET", true) && BrowseState.hostOf(url) == state.pageHost) host.observe(url)
                    return null
                }
            }
        }
    }

    Column(Modifier.fillMaxSize().padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedTextField(
                value = state.address, onValueChange = { state.address = it },
                label = { Text(if (state.loading) "Loading…" else "Address") },
                singleLine = true, modifier = Modifier.weight(1f),
            )
            Button(onClick = { web.loadUrl(normalize(state.address)) }) { Text("Go") }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedButton(onClick = { if (web.canGoBack()) web.goBack() }) { Text("Back") }
            OutlinedButton(onClick = { web.reload() }) { Text("Reload") }
            OutlinedButton(onClick = { showRequests = !showRequests }) { Text("Requests (${state.hits.size})") }
            if (showRequests) OutlinedButton(onClick = { state.clearHits() }) { Text("Clear") }
        }
        Text(
            "Requests to ${state.pageHost.ifEmpty { "this site" }} are scanned passively; set a scope on the Scan tab to widen or narrow it.",
            fontSize = 11.sp, color = Color(0xFF8A94A2),
        )

        if (showRequests) {
            LazyColumn(Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                items(state.hits) { hit ->
                    Text("${hit.method}  ${hit.url}", fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                        color = Color(0xFFB9C2CF), maxLines = 1)
                }
            }
        } else {
            AndroidView(factory = { web }, modifier = Modifier.fillMaxSize())
        }
    }
}

private fun normalize(input: String): String {
    val s = input.trim()
    return if (s.startsWith("http://") || s.startsWith("https://")) s else "https://$s"
}
