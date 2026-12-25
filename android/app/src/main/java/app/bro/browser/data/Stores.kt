package app.bro.browser.data

import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import java.io.File
import java.util.UUID

/** Bookmarks + history of one profile. */
class Library(dir: File, profileId: String) {
    private val suffix = if (profileId == DEFAULT_PROFILE) "" else "-$profileId"
    val bookmarks = JsonStore(File(dir, "bookmarks$suffix.json"), ListSerializer(Bookmark.serializer()), emptyList())
    val history = JsonStore(File(dir, "history$suffix.json"), ListSerializer(HistoryEntry.serializer()), emptyList())

    fun addVisit(url: String, title: String) {
        if (!isWeb(url)) return
        if (history.value.firstOrNull()?.url == url) return refineTitle(url, title)
        history.update { (listOf(HistoryEntry(url, title.ifBlank { url }, System.currentTimeMillis())) + it).take(HISTORY_CAP) }
    }

    /** The title came in after the visit was noted (pages set it late, or change it). */
    fun refineTitle(url: String, title: String) {
        if (title.isBlank()) return
        history.update { l ->
            val i = l.take(30).indexOfFirst { it.url == url }
            if (i < 0 || l[i].title == title) l else l.toMutableList().also { it[i] = it[i].copy(title = title) }
        }
    }

    fun isBookmarked(url: String) = bookmarks.value.any { it.url == url }

    /** Returns whether the page is bookmarked afterwards. */
    fun toggleBookmark(url: String, title: String): Boolean {
        if (!isWeb(url)) return false
        if (isBookmarked(url)) {
            removeBookmark(url)
            return false
        }
        bookmarks.update { listOf(Bookmark(url, title.ifBlank { url }, System.currentTimeMillis())) + it }
        return true
    }

    fun removeBookmark(url: String) = bookmarks.update { l -> l.filter { it.url != url } }
    fun renameBookmark(url: String, title: String) =
        bookmarks.update { l -> l.map { if (it.url == url && title.isNotBlank()) it.copy(title = title.trim()) else it } }

    fun removeHistory(e: HistoryEntry) = history.update { l -> l.filter { it != e } }
    fun clearHistory(since: Long = 0) = history.update { l -> l.filter { it.ts < since } }

    fun editBookmarks(fn: (List<Bookmark>) -> List<Bookmark>) = bookmarks.update { fn(it).sortedByDescending { b -> b.ts } }
    fun editHistory(fn: (List<HistoryEntry>) -> List<HistoryEntry>) = history.update { fn(it).sortedByDescending { h -> h.ts }.take(HISTORY_CAP) }

    fun flush() { bookmarks.flush(); history.flush() }
}

/** Everything Bro stores itself, one JSON file each in files/data. */
class Stores(val dir: File) {
    val prefs = JsonStore(File(dir, "prefs.json"), Prefs.serializer(), Prefs())
    val profiles = JsonStore(File(dir, "profiles.json"), ProfilesData.serializer(), DEFAULT_PROFILES)
    val sessions = JsonStore(File(dir, "sessions.json"), ListSerializer(SavedSession.serializer()), emptyList())
    val last = JsonStore(File(dir, "session-last.json"), LastSession.serializer(), LastSession())
    val search = JsonStore(File(dir, "search.json"), SearchConfig.serializer(), DEFAULT_SEARCH)
    val panels = JsonStore(File(dir, "panels.json"), ListSerializer(WebPanel.serializer()), DEFAULT_PANELS)
    /** Per-site settings: by site ("example.com"), and by exact host for what a site may use. */
    val sites = JsonStore(File(dir, "sites.json"), MapSerializer(String.serializer(), SiteSettings.serializer()), emptyMap())
    private val libraries = HashMap<String, Library>()

    @Synchronized
    fun library(profileId: String): Library = libraries.getOrPut(profileId) { Library(dir, profileId) }

    fun profile(id: String?): Profile = profiles.value.profiles.let { l -> l.find { it.id == id } ?: l.first { it.id == DEFAULT_PROFILE } }

    fun createProfile(name: String, color: String): Profile {
        val p = Profile(UUID.randomUUID().toString().take(8), name.trim().take(40).ifBlank { "Profile" }, color)
        profiles.update { it.copy(profiles = it.profiles + p) }
        return p
    }

    fun upsertProfile(id: String, name: String, color: String) = profiles.update { d ->
        val p = Profile(id, name.trim().take(40).ifBlank { "Profile" }, if (color in PROFILE_COLORS) color else PROFILE_COLORS[0])
        d.copy(profiles = if (d.profiles.any { it.id == id }) d.profiles.map { if (it.id == id) p else it } else d.profiles + p)
    }

    /** Forget a profile and its bookmarks / history (the caller clears its web data). */
    @Synchronized
    fun removeProfile(id: String) {
        if (id == DEFAULT_PROFILE) return
        profiles.update { d -> ProfilesData(d.profiles.filter { it.id != id }, if (d.current == id) DEFAULT_PROFILE else d.current) }
        profiles.flush()
        libraries.remove(id)?.run { editBookmarks { emptyList() }; editHistory { emptyList() }; flush() }
        File(dir, "bookmarks-$id.json").delete()
        File(dir, "history-$id.json").delete()
    }

    fun saveSession(name: String, tabs: List<SessionTab>) {
        if (tabs.isEmpty()) return
        sessions.update { listOf(SavedSession(UUID.randomUUID().toString(), name.trim().ifBlank { "Untitled session" }, System.currentTimeMillis(), tabs)) + it }
    }

    /** Same rules as the desktop's search.ts. */
    fun setSearch(cfg: SearchConfig) {
        val seen = HashSet<String>()
        val engines = cfg.engines
            .map { SearchEngine(it.keyword.trim().removePrefix("!"), it.name.trim().ifBlank { it.keyword.trim() }, it.url.trim()) }
            .filter { engineProblem(it.keyword, it.url) == null && seen.add(it.keyword.lowercase()) }
            .ifEmpty { DEFAULT_SEARCH.engines }
        search.set(SearchConfig(engines, if (engines.any { it.keyword == cfg.defaultKeyword }) cfg.defaultKeyword else engines[0].keyword))
    }

    @Synchronized
    fun flush() {
        listOf(prefs, profiles, sessions, last, search, panels, sites).forEach { it.flush() }
        libraries.values.forEach { it.flush() }
    }
}

fun engineProblem(keyword: String, url: String): String? = when {
    keyword.isBlank() -> "Keyword is required"
    keyword.trim().any { it.isWhitespace() } -> "Keyword can’t contain spaces"
    !isWeb(url.trim()) -> "URL must start with https://"
    !url.contains("%s") -> "URL needs %s where the search terms go"
    else -> null
}
