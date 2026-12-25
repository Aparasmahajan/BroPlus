package app.bro.browser.web

import app.bro.browser.data.isWeb
import java.net.URLEncoder

// What Bro does to an address before opening it.

private val TRACKING = Regex("^(utm_[a-z_]+|fbclid|gclid|gclsrc|dclid|wbraid|gbraid|msclkid|yclid|twclid|ttclid|igshid|igsh|mc_cid|mc_eid|_hsenc|_hsmi|vero_id|oly_enc_id|oly_anon_id|mkt_tok)$", RegexOption.IGNORE_CASE)

/** Without the parts that only tell a site where you came from. Everything else stays exactly as it was. */
fun cleanLink(url: String): String {
    if (!isWeb(url)) return url
    val hash = url.indexOf('#').let { if (it < 0) url.length else it }
    val q = url.indexOf('?')
    if (q < 0 || q > hash) return url
    val host = hostOf(url)
    val share = host == "youtu.be" || siteOf(host) == "youtube.com" || host == "open.spotify.com" // ?si= says who shared it
    val parts = url.substring(q + 1, hash).split('&')
    val keep = parts.filter { val k = it.substringBefore('='); !TRACKING.matches(k) && !(share && k == "si") }
    if (keep.size == parts.size) return url
    return url.take(q) + (if (keep.isEmpty()) "" else "?" + keep.joinToString("&")) + url.substring(hash)
}

private val LOCAL_NAME = Regex("(^|\\.)(localhost|local|lan|home|internal|intranet|test|arpa)$")

/** http:// → https://, or null where that makes no sense (already secure, your own network, a special port). */
fun secureVersion(url: String): String? {
    if (!url.startsWith("http://", true)) return null
    val authority = url.substring(7).takeWhile { it !in "/?#" }
    val host = hostOf(url)
    if (authority.substringAfterLast(']').contains(':') || !host.contains('.') || host.startsWith("[") || LOCAL_NAME.containsMatchIn(host) || host.last().isDigit()) return null
    return "https://" + url.substring(7)
}

/** The page through Google Translate. */
fun translated(url: String, to: String): String = "https://translate.google.com/translate?sl=auto&tl=${URLEncoder.encode(to, "UTF-8")}&u=${URLEncoder.encode(url, "UTF-8")}"

/** The page a translated one was made from, or null if this isn't one. */
fun untranslated(url: String): String? {
    val host = hostOf(url)
    if (!host.endsWith(".translate.goog")) return null
    val name = host.removeSuffix(".translate.goog").replace("--", "\u0000").replace('-', '.').replace('\u0000', '-')
    val rest = url.substringAfter("://").dropWhile { it !in "/?#" }
    val http = Regex("[?&]_x_tr_sch=http(&|#|$)").containsMatchIn(rest)
    val hash = rest.substringAfter('#', "")
    val path = rest.substringBefore('#').substringBefore('?')
    val keep = rest.substringBefore('#').substringAfter('?', "").split('&').filter { it.isNotEmpty() && !it.startsWith("_x_tr_") }
    return (if (http) "http://" else "https://") + name + path + (if (keep.isEmpty()) "" else "?" + keep.joinToString("&")) + (if (hash.isEmpty()) "" else "#$hash")
}

/** Google Translate's name for a language of the phone's. */
fun translateCode(tag: String): String = when {
    tag.startsWith("zh") -> if (tag.contains("TW") || tag.contains("HK") || tag.contains("Hant")) "zh-TW" else "zh-CN"
    tag.startsWith("iw") -> "he"
    tag.startsWith("in") -> "id"
    else -> tag.substringBefore('-')
}

/** An article cut into pieces short enough to pause and skip between: whole sentences, about 250 letters. */
fun speechParts(paragraphs: List<String>, max: Int = 250): List<String> = paragraphs.flatMap { p ->
    val out = ArrayList<String>()
    var now = StringBuilder()
    for (s in p.trim().split(Regex("(?<=[.!?…])\\s+|(?<=[।。！？])\\s*")).flatMap { if (it.length > 3000) it.chunked(3000) else listOf(it) }) {
        if (now.isNotEmpty() && now.length + s.length > max) { out += now.toString().trim(); now = StringBuilder() }
        if (now.isNotEmpty()) now.append(' ')
        now.append(s.trim())
    }
    if (now.isNotBlank()) out += now.toString().trim()
    out
}
