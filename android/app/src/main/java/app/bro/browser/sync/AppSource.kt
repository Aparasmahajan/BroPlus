package app.bro.browser.sync

import app.bro.browser.data.*
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement

fun bookmarkKey(profileId: String, url: String) = "bm/$profileId/${SyncCrypto.hashId(url)}"
fun historyKey(profileId: String, h: HistoryEntry) = "hi/$profileId/${SyncCrypto.hashId("${h.ts}|${h.url}")}"

fun <T> toJson(s: KSerializer<T>, v: T): JsonElement = BroJson.encodeToJsonElement(s, v)
fun <T> fromJson(s: KSerializer<T>, v: JsonElement?): T? = v?.let { runCatching { BroJson.decodeFromJsonElement(s, it) }.getOrNull() }

/** Icons stay out of sync (each device has its own). */
private fun syncTab(t: SessionTab) = t.copy(favicon = null, profileId = t.profileId?.takeIf { it != DEFAULT_PROFILE }, pinned = t.pinned?.takeIf { it })

/** Bro's stores, seen as sync records. Mirrors AppSource in src/main/sync/manager.ts. */
class AppSource(private val s: Stores) : SyncSource {
    private val panels = ListSerializer(WebPanel.serializer())

    override fun collect(): Map<String, LiveItem> = LinkedHashMap<String, LiveItem>().also { out ->
        for (p in s.profiles.value.profiles) {
            out["pf/${p.id}"] = LiveItem(toJson(Profile.serializer(), p), if (p == DEFAULT_PROFILES.profiles[0]) 0 else 1)
            val lib = s.library(p.id)
            for (b in lib.bookmarks.value) out[bookmarkKey(p.id, b.url)] = LiveItem(toJson(Bookmark.serializer(), b), b.ts)
            for (h in lib.history.value) out[historyKey(p.id, h)] = LiveItem(toJson(HistoryEntry.serializer(), h), h.ts)
        }
        for (x in s.sessions.value) out["se/${x.id}"] = LiveItem(toJson(SavedSession.serializer(), x.copy(tabs = x.tabs.map(::syncTab))), x.ts)
        out["sr/search"] = LiveItem(toJson(SearchConfig.serializer(), s.search.value), if (s.search.value == DEFAULT_SEARCH) 0 else 1)
        out["pn/panels"] = LiveItem(toJson(panels, s.panels.value), if (s.panels.value == DEFAULT_PANELS) 0 else 1)
    }

    override fun lost(): List<String> = buildList {
        if (s.profiles.fresh) add("pf/")
        if (s.sessions.fresh) add("se/")
        for (p in s.profiles.value.profiles) {
            if (s.library(p.id).bookmarks.fresh) add("bm/${p.id}/")
            if (s.library(p.id).history.fresh) add("hi/${p.id}/")
        }
    }

    override fun trimmed(key: String, ts: Long): Boolean {
        if (!key.startsWith("hi/")) return false
        val list = s.library(key.split('/')[1]).history.value
        return list.size >= HISTORY_CAP && ts <= list.last().ts
    }

    override fun apply(changes: List<SyncRecord>) {
        for (c in changes) {
            if (!c.k.startsWith("pf/") || c.d == true) continue
            val p = fromJson(Profile.serializer(), c.v) ?: continue
            if ("pf/${p.id}" == c.k && Regex("[\\w-]{1,40}").matches(p.id)) s.upsertProfile(p.id, p.name, p.color)
        }
        s.profiles.flush()

        for (p in s.profiles.value.profiles) {
            val lib = s.library(p.id)
            val bm = changes.filter { it.k.startsWith("bm/${p.id}/") }
            if (bm.isNotEmpty()) lib.editBookmarks { now ->
                val map = now.associateByTo(LinkedHashMap()) { bookmarkKey(p.id, it.url) }
                for (c in bm) {
                    if (c.d == true) { map.remove(c.k); continue }
                    fromJson(Bookmark.serializer(), c.v)?.takeIf { isWeb(it.url) && bookmarkKey(p.id, it.url) == c.k }?.let { map[c.k] = it }
                }
                map.values.toList()
            }
            val hi = changes.filter { it.k.startsWith("hi/${p.id}/") }
            if (hi.isNotEmpty()) lib.editHistory { now ->
                val map = now.associateByTo(LinkedHashMap()) { historyKey(p.id, it) }
                for (c in hi) {
                    if (c.d == true) { map.remove(c.k); continue }
                    fromJson(HistoryEntry.serializer(), c.v)?.takeIf { isWeb(it.url) && historyKey(p.id, it) == c.k }?.let { map[c.k] = it }
                }
                map.values.toList()
            }
            lib.flush()
        }

        val se = changes.filter { it.k.startsWith("se/") }
        if (se.isNotEmpty()) {
            s.sessions.update { now ->
            val map = now.associateByTo(LinkedHashMap()) { "se/${it.id}" }
            for (c in se) {
                if (c.d == true) { map.remove(c.k); continue }
                val x = fromJson(SavedSession.serializer(), c.v)?.takeIf { "se/${it.id}" == c.k } ?: continue
                val icons = map[c.k]?.tabs?.associate { it.url to it.favicon }.orEmpty()
                map[c.k] = x.copy(tabs = x.tabs.filter { isWeb(it.url) }.map { it.copy(favicon = icons[it.url]) })
            }
            map.values.sortedByDescending { it.ts }
            }
            s.sessions.flush()
        }
        for (c in changes) {
            if (c.d == true) continue
            if (c.k == "sr/search") { fromJson(SearchConfig.serializer(), c.v)?.let { s.setSearch(it) }; s.search.flush() }
            if (c.k == "pn/panels") { fromJson(panels, c.v)?.let { l -> s.panels.set(l.filter { isWeb(it.url) }) }; s.panels.flush() }
        }
    }
}
