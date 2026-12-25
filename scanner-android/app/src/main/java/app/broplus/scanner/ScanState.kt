package app.broplus.scanner

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.Json
import org.json.JSONObject
import java.net.URI

/** Observable UI state, fed by the engine's callbacks. All mutations happen on the main thread. */
class ScanState {
    val findings = mutableStateListOf<Finding>()
    var status by mutableStateOf("Point at a host you are authorized to test.")
    var running by mutableStateOf(false)

    private val json = Json { ignoreUnknownKeys = true }

    fun onFindings(raw: String) {
        findings.clear()
        findings.addAll(runCatching { json.decodeFromString<List<Finding>>(raw) }.getOrDefault(emptyList())
            .sortedBy { SEVERITY_ORDER.indexOf(it.severity) })
    }

    fun onProgress(raw: String) {
        val o = runCatching { JSONObject(raw) }.getOrNull() ?: return
        running = o.optBoolean("running")
        if (running) status = "Crawling: ${o.optInt("done")} done, ${o.optInt("queued")} queued — ${o.optString("current")}"
    }

    fun onResult(op: String, raw: String) {
        running = false
        val o = runCatching { JSONObject(raw) }.getOrNull() ?: return
        status = when {
            o.has("error") -> o.getString("error")
            op == "scan" -> "Scan added ${o.optInt("added")} finding(s)."
            op == "probe" -> "Active probe sent ${o.optInt("tests")} test(s); ${o.optInt("added")} new finding(s)."
            op == "crawl" -> "Crawled ${o.optInt("pages")} page(s); added ${o.optInt("added")} finding(s)."
            else -> "Done."
        }
    }

    companion object {
        private val SEVERITY_ORDER = listOf("high", "medium", "low", "info")

        /** host:port of a URL, matching the engine's own host keying (so authorization lines up). */
        fun hostOf(url: String): String = runCatching {
            val u = URI(url.trim())
            val h = u.host ?: return ""
            if (u.port >= 0) "$h:${u.port}" else h
        }.getOrDefault("")
    }
}
