package app.bro.browser.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

// The same shapes (and JSON) as the desktop app's src/shared/ipc-contract.ts, so a backup file
// from either one opens in the other and sync needs no translation.

val BroJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
    coerceInputValues = true
}

@Serializable data class Bookmark(val url: String, val title: String, val ts: Long)
@Serializable data class HistoryEntry(val url: String, val title: String, val ts: Long)

@Serializable data class TabGroupInfo(val id: String, val name: String = "", val color: String = "blue", val collapsed: Boolean = false)

@Serializable
data class SessionTab(
    val url: String,
    val title: String = "",
    val favicon: String? = null,
    val profileId: String? = null,
    val pinned: Boolean? = null,
    val group: TabGroupInfo? = null,
)

@Serializable data class SavedSession(val id: String, val name: String, val ts: Long, val tabs: List<SessionTab>)
@Serializable data class LastSession(val tabs: List<SessionTab> = emptyList(), val active: Int = 0)
@Serializable data class SearchEngine(val keyword: String, val name: String, val url: String)
@Serializable data class SearchConfig(val engines: List<SearchEngine>, val defaultKeyword: String)
@Serializable data class WebPanel(val id: String, val url: String, val title: String)
@Serializable data class Profile(val id: String, val name: String, val color: String)
@Serializable data class ProfilesData(val profiles: List<Profile>, val current: String = DEFAULT_PROFILE)

@Serializable data class DeviceTab(val url: String, val title: String = "")
@Serializable data class DeviceTabs(val id: String, val name: String, val platform: String, val ts: Long, val tabs: List<DeviceTab>)
@Serializable data class SentTab(val to: String, val from: String, val url: String, val title: String = "", val ts: Long = 0)

/** Settings that belong to this phone (never synced). */
@Serializable
data class Prefs(
    val restoreTabs: Boolean = true,
    val hideFromCapture: Boolean = true,
    val adblock: Boolean = true,
    val barAtBottom: Boolean = false,
    val theme: String = "system", // system | light | dark
    val darkPages: Boolean = false,
    val textZoom: Int = 100,
    val desktopSites: Boolean = false,
    val askWhereToSave: Boolean = false,
    val downloadConnections: Int = 6,
    val maxDownloads: Int = 3,
    val wifiOnly: Boolean = false,
    val videoQuality: Int = 720, // max height, 0 = best, -1 = audio only
    val videoSubtitles: Boolean = true,
    val tabSleepMinutes: Int = 60, // 0 = never
    val clearOnBossKey: Boolean = false,
    val appLock: String = "off", // off | private | all
    val lockAfterMinutes: Int = 0,
    val httpsFirst: Boolean = true,
    val cleanLinks: Boolean = true,
    val hideCookieNotices: Boolean = false,
    val backgroundPlay: Boolean = false,
    val translateTo: String = "", // "" = the phone's language
    val downloadSpeedLimit: Long = 0, // bytes per second for all downloads together, 0 = none
    val downloadHours: app.bro.browser.downloads.Hours = app.bro.browser.downloads.Hours(), // the queue only runs at this time of day
    val torrents: Boolean = true, // open magnet links and .torrent files in Bro
)

/** What you chose for one site; null = as everywhere. Never synced. */
@Serializable
data class SiteSettings(
    val ads: Boolean? = null, // false = don't block them
    val js: Boolean? = null,
    val desktop: Boolean? = null,
    val textZoom: Int? = null,
    val camera: Boolean? = null,
    val microphone: Boolean? = null,
    val location: Boolean? = null,
) {
    val isDefault: Boolean get() = this == SiteSettings()
}

const val DEFAULT_PROFILE = "default"
const val HISTORY_CAP = 2000

val PROFILE_COLORS = listOf("#4f46e5", "#16a34a", "#ea580c", "#db2777", "#0891b2", "#ca8a04", "#7c3aed", "#64748b")

val GROUP_COLORS = linkedMapOf(
    "blue" to 0xFF1A73E8, "red" to 0xFFD93025, "yellow" to 0xFFF9AB00, "green" to 0xFF188038, "pink" to 0xFFD01884,
    "purple" to 0xFF9334E6, "cyan" to 0xFF007B83, "orange" to 0xFFFA903E, "grey" to 0xFF5F6368,
)

val DEFAULT_PROFILES = ProfilesData(listOf(Profile(DEFAULT_PROFILE, "Personal", PROFILE_COLORS[0])))

val DEFAULT_PANELS = listOf(
    WebPanel("whatsapp", "https://web.whatsapp.com/", "WhatsApp"),
    WebPanel("telegram", "https://web.telegram.org/a/", "Telegram"),
    WebPanel("chatgpt", "https://chatgpt.com/", "ChatGPT"),
    WebPanel("claude", "https://claude.ai/", "Claude"),
)

val DEFAULT_SEARCH = SearchConfig(
    defaultKeyword = "g",
    engines = listOf(
        SearchEngine("g", "Google", "https://www.google.com/search?q=%s"),
        SearchEngine("ddg", "DuckDuckGo", "https://duckduckgo.com/?q=%s"),
        SearchEngine("bing", "Bing", "https://www.bing.com/search?q=%s"),
        SearchEngine("brave", "Brave Search", "https://search.brave.com/search?q=%s"),
        SearchEngine("yt", "YouTube", "https://www.youtube.com/results?search_query=%s"),
        SearchEngine("gh", "GitHub", "https://github.com/search?q=%s"),
        SearchEngine("w", "Wikipedia", "https://en.wikipedia.org/w/index.php?search=%s"),
        SearchEngine("r", "Reddit", "https://www.reddit.com/search/?q=%s"),
        SearchEngine("so", "Stack Overflow", "https://stackoverflow.com/search?q=%s"),
        SearchEngine("maps", "Google Maps", "https://www.google.com/maps/search/%s"),
        SearchEngine("npm", "npm", "https://www.npmjs.com/search?q=%s"),
        SearchEngine("mdn", "MDN", "https://developer.mozilla.org/en-US/search?q=%s"),
    ),
)

fun isWeb(url: String?): Boolean =
    url != null && url.length < 8192 && (url.startsWith("http://", true) || url.startsWith("https://", true))
