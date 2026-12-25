package app.broplus.scanner

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.net.URI

/** One request the in-app browser made (shown in the Requests list). */
data class ApiHit(val method: String, val url: String)

/** State for the Browse tab: the address bar, and the requests the page has made. */
class BrowseState {
    var address by mutableStateOf("https://")
    var loading by mutableStateOf(false)
    var pageHost by mutableStateOf("")
    val hits = mutableStateListOf<ApiHit>()

    /** Record a request; keep the list bounded and skip exact duplicates in a row. */
    fun record(method: String, url: String) {
        if (hits.firstOrNull()?.url == url) return
        hits.add(0, ApiHit(method, url))
        while (hits.size > MAX_HITS) hits.removeAt(hits.size - 1)
    }

    fun clearHits() = hits.clear()

    companion object {
        private const val MAX_HITS = 200
        fun hostOf(url: String): String = runCatching { URI(url).host ?: "" }.getOrDefault("")
    }
}
