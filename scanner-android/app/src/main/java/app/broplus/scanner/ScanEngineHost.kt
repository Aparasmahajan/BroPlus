package app.broplus.scanner

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Hosts the shared scanner engine inside a headless WebView. The engine (the same TypeScript the
 * desktop uses, bundled to assets/scanner.js) does all the detection; this class gives it HTTP via
 * OkHttp (so there are no WebView CORS limits) and relays its callbacks to the UI.
 *
 * JS → here:  AndroidScan.fetch / onFindings / onProgress / onResult
 * here → JS:  window.BroScan.* and window.__scanResolve
 */
@SuppressLint("SetJavaScriptEnabled")
class ScanEngineHost(
    context: Context,
    private val emitFindings: (String) -> Unit,
    private val emitProgress: (String) -> Unit,
    private val emitResult: (op: String, json: String) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    private val web = WebView(context)

    init {
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.addJavascriptInterface(Bridge(), "AndroidScan")
        web.loadUrl("file:///android_asset/scanner.html")
    }

    private fun eval(js: String) = main.post { web.evaluateJavascript(js, null) }
    private fun q(s: String) = JSONObject.quote(s)

    fun setScope(csv: String) = eval("window.BroScan.setScope(${q(csv)})")
    fun authorize(host: String, on: Boolean) = eval("window.BroScan.authorize(${q(host)}, $on)")
    fun clear() = eval("window.BroScan.clear()")
    fun stopCrawl() = eval("window.BroScan.stopCrawl()")
    fun scan(url: String) = run("scan", "window.BroScan.scan(${q(url)})")
    fun probe(url: String) = run("probe", "window.BroScan.probe(${q(url)})")

    /** Passively check a URL the in-app browser requested (scope-gated; findings stream via onFindings). */
    fun observe(url: String) = eval("window.BroScan.observe(${q(url)})")
    fun crawl(url: String, maxPages: Int, maxDepth: Int) = run("crawl", "window.BroScan.crawl(${q(url)}, $maxPages, $maxDepth)")

    /** Call a Promise-returning engine method and relay its resolution to onResult(op, json). */
    private fun run(op: String, call: String) = eval(
        "Promise.resolve($call).then(" +
            "r=>AndroidScan.onResult(${q(op)},JSON.stringify(r))," +
            "e=>AndroidScan.onResult(${q(op)},JSON.stringify({error:String(e&&e.message||e)})))",
    )

    private fun resolveFetch(reqId: String, payload: JSONObject) =
        eval("window.__scanResolve(${q(reqId)}, ${q(payload.toString())})")

    inner class Bridge {
        // Called from JS to make one request. Runs off the WebView thread; manual redirects so the
        // engine sees a 3xx Location (open-redirect detection needs it).
        @JavascriptInterface
        fun fetch(reqId: String, url: String) {
            io.execute {
                val payload = try {
                    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                        instanceFollowRedirects = false
                        connectTimeout = 15_000
                        readTimeout = 15_000
                        setRequestProperty("Cache-Control", "no-store")
                    }
                    val code = conn.responseCode
                    val headers = JSONArray()
                    for ((name, values) in conn.headerFields) {
                        if (name != null) for (v in values) headers.put(JSONArray().put(name).put(v))
                    }
                    val stream = if (code < 400) conn.inputStream else conn.errorStream
                    val bytes = stream?.readBytes() ?: ByteArray(0)
                    conn.disconnect()
                    JSONObject().put("status", code).put("headers", headers)
                        .put("body", String(bytes, 0, minOf(bytes.size, MAX_BODY), Charsets.UTF_8))
                } catch (e: Exception) {
                    JSONObject().put("error", e.message ?: "network error")
                }
                resolveFetch(reqId, payload)
            }
        }

        @JavascriptInterface fun onFindings(json: String) { main.post { emitFindings(json) } }
        @JavascriptInterface fun onProgress(json: String) { main.post { emitProgress(json) } }
        @JavascriptInterface fun onResult(op: String, json: String) { main.post { emitResult(op, json) } }
    }

    companion object {
        private const val MAX_BODY = 512 * 1024
    }
}
