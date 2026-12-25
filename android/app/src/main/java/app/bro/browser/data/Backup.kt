package app.bro.browser.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import java.time.Instant

/** The desktop's backup file (src/main/data.ts), readable by both. Desktop-only parts are skipped. */
@Serializable
data class Backup(
    val app: String = "",
    val version: Int = 1,
    val exportedAt: String = "",
    val bookmarks: List<Bookmark> = emptyList(),
    val history: List<HistoryEntry> = emptyList(),
    val sessions: List<SavedSession> = emptyList(),
    val search: SearchConfig? = null,
    val shortcuts: JsonElement? = null,
    val prefs: JsonElement? = null,
)

fun exportBackup(stores: Stores, profileId: String, open: List<SessionTab>): String {
    val now = System.currentTimeMillis()
    val day = Instant.ofEpochMilli(now).toString().take(10)
    val sessions = if (open.isEmpty()) emptyList() else listOf(SavedSession("open-$now", "Open tabs (exported $day)", now, open))
    val lib = stores.library(profileId)
    return BroJson.encodeToString(
        Backup.serializer(),
        Backup("bro", 1, Instant.ofEpochMilli(now).toString(), lib.bookmarks.value, lib.history.value, sessions + stores.sessions.value, stores.search.value),
    )
}

/** Merges bookmarks, history and sessions; replaces search engines. Returns what happened, in words. */
fun importBackup(stores: Stores, profileId: String, json: String): Result<String> {
    val b = runCatching { BroJson.decodeFromString(Backup.serializer(), json) }.getOrNull()
        ?: return Result.failure(Exception("Couldn’t read that file. Is it a Bro backup (.json)?"))
    if (b.app != "bro") return Result.failure(Exception("That file isn’t a Bro backup."))
    val lib = stores.library(profileId)
    val haveB = lib.bookmarks.value.mapTo(HashSet()) { it.url }
    val newB = b.bookmarks.filter { isWeb(it.url) && haveB.add(it.url) }
    if (newB.isNotEmpty()) lib.editBookmarks { it + newB }
    val haveH = lib.history.value.mapTo(HashSet()) { it.ts to it.url }
    val newH = b.history.filter { isWeb(it.url) && haveH.add(it.ts to it.url) }
    if (newH.isNotEmpty()) lib.editHistory { it + newH }
    val haveS = stores.sessions.value.mapTo(HashSet()) { it.id }
    val newS = b.sessions.filter { haveS.add(it.id) }
    if (newS.isNotEmpty()) stores.sessions.update { l -> (l + newS).sortedByDescending { it.ts } }
    b.search?.let { stores.setSearch(it) }
    fun n(count: Int, one: String, many: String) = "$count ${if (count == 1) one else many}"
    return Result.success("Imported ${n(newB.size, "bookmark", "bookmarks")}, ${n(newH.size, "history entry", "history entries")} and ${n(newS.size, "session", "sessions")}.")
}
