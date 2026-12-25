package app.bro.browser.web

import app.bro.browser.data.DEFAULT_SEARCH
import app.bro.browser.data.SearchConfig
import java.net.URLEncoder

private val SCHEME = Regex("^(https?|file|about|view-source|data|blob|magnet|bro):", RegexOption.IGNORE_CASE)
private val KEYWORD = Regex("^!?(\\S+)\\s+(.+)$")
private val HOST_LIKE = Regex("^[^\\s]+\\.[^\\s]+$")
private val LOCAL = Regex("^(localhost|\\d{1,3}(\\.\\d{1,3}){3}|\\[[0-9a-f:]+])(:\\d+)?([/?#].*)?$", RegexOption.IGNORE_CASE)

/** What was typed → an address. "yt lofi" (or "!yt lofi") runs the "yt" search, as on the desktop. */
fun resolveInput(raw: String, search: SearchConfig): String {
    val input = raw.trim()
    if (input.isEmpty()) return ""
    if (SCHEME.containsMatchIn(input)) return input
    fun fill(tpl: String, q: String) = tpl.replace("%s", URLEncoder.encode(q, "UTF-8").replace("+", "%20"))
    KEYWORD.find(input)?.let { m ->
        search.engines.find { it.keyword.equals(m.groupValues[1], true) }?.let { return fill(it.url, m.groupValues[2]) }
    }
    if (LOCAL.matches(input)) return "http://$input"
    if (HOST_LIKE.matches(input)) return "https://$input"
    val def = search.engines.find { it.keyword == search.defaultKeyword } ?: DEFAULT_SEARCH.engines[0]
    return fill(def.url, input)
}

/** "example.com/page" for lists; the bare host for the address bar. */
fun prettyUrl(url: String): String = url.substringAfter("://").removePrefix("www.").trimEnd('/')
fun displayHost(url: String): String = hostOf(url).removePrefix("www.").ifEmpty { url }
