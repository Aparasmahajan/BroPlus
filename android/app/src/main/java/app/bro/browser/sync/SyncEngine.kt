package app.bro.browser.sync

import app.bro.browser.data.BroJson
import app.bro.browser.data.JsonStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable data class SyncRecord(val k: String, val m: Long, val d: Boolean? = null, val v: JsonElement? = null)

@Serializable
data class JournalEntry(
    val m: Long, // changed at (desktop clock)
    val h: String, // hash of the live value
    val p: Boolean = false, // not yet accepted by the desktop
    val t: Long? = null, // the item's own date (history)
    val d: Boolean = false,
    val v: JsonElement? = null, // only kinds the journal stores itself (tb, sd)
)

@Serializable
data class Journal(
    val epoch: String = "",
    val since: Long = 0,
    /** Desktop clock minus phone clock. */
    val offset: Long = 0,
    val entries: Map<String, JournalEntry> = emptyMap(),
    /** Profiles removed on this phone: a local decision, so they're left alone. */
    val ignored: Set<String> = emptySet(),
)

class LiveItem(val v: JsonElement, val ts: Long)

interface SyncSource {
    fun collect(): Map<String, LiveItem>
    /** Key prefixes whose file was missing or unreadable at startup: absent ≠ deleted there. */
    fun lost(): List<String>
    fun trimmed(key: String, ts: Long): Boolean
    /** Write remote changes into the app's stores, and flush them. */
    fun apply(changes: List<SyncRecord>)
}

private val STORED = Regex("^(tb|sd)/")

/**
 * The phone's half of sync (the desktop's is src/main/sync/engine.ts): a journal of what every
 * item looked like, compared with the live data to find what was added, edited or deleted here.
 * Changes stay `p`ending until the desktop has them, however long that takes.
 */
class SyncEngine(
    private val store: JsonStore<Journal>,
    private val source: SyncSource,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    init { recoverLost() }

    private fun hash(v: JsonElement) = SyncCrypto.hashId(BroJson.encodeToString(JsonElement.serializer(), v))
    private fun profileOf(k: String): String? {
        val parts = k.split('/')
        return if (parts[0] == "bm" || parts[0] == "hi" || parts[0] == "pf") parts.getOrNull(1) else null
    }

    val epoch get() = store.value.epoch
    val since get() = store.value.since
    private val now get() = clock() + store.value.offset

    /** A store that failed to load must not look like "the user deleted everything". */
    private fun recoverLost() {
        val lost = source.lost()
        if (lost.isEmpty()) return
        val live = source.collect()
        val j = store.value
        val kept = j.entries.filter { (k, e) -> e.d || k in live || lost.none { k.startsWith(it) } }
        // since = 0: the desktop sends everything it has again.
        if (kept.size != j.entries.size) store.set(j.copy(entries = kept, since = 0))
    }

    /** Bring the journal up to date with the live data. */
    @Synchronized
    fun refresh(): Map<String, LiveItem> {
        val j = store.value
        val live = source.collect()
        val entries = HashMap(j.entries)
        var ignored = j.ignored
        val now = this.now
        for ((k, item) in live) {
            profileOf(k)?.let { if (it in ignored) ignored = ignored - it }
            val h = hash(item.v)
            val e = entries[k]
            if (e != null && !e.d && e.h == h) continue
            entries[k] = JournalEntry(if (e != null) maxOf(now, e.m + 1) else minOf(item.ts, now), h, true, if (k.startsWith("hi/")) item.ts else null)
        }
        for ((k, e) in j.entries) {
            if (e.d) {
                if (!e.p && now - e.m > TOMBSTONE_MS) entries.remove(k)
                continue
            }
            if (STORED.containsMatchIn(k) || k in live) continue
            val pid = profileOf(k)
            when {
                pid != null && "pf/$pid" !in live -> { ignored = ignored + pid; entries.remove(k) }
                source.trimmed(k, e.t ?: e.m) -> entries.remove(k)
                else -> entries[k] = JournalEntry(maxOf(now, e.m + 1), "", true, d = true)
            }
        }
        if (entries != j.entries || ignored != j.ignored) store.set(j.copy(entries = entries, ignored = ignored))
        return live
    }

    /** Set (or with null, delete) an item the journal itself stores. */
    @Synchronized
    fun put(k: String, v: JsonElement?) {
        val j = store.value
        val e = j.entries[k]
        val m = if (e != null) maxOf(now, e.m + 1) else now
        val next = if (v == null) {
            if (e == null || e.d) return
            JournalEntry(m, "", true, d = true)
        } else {
            val h = hash(v)
            if (e != null && !e.d && e.h == h) return
            JournalEntry(m, h, true, v = v)
        }
        store.set(j.copy(entries = j.entries + (k to next)))
    }

    @Synchronized
    fun stored(prefix: String): Map<String, JsonElement> =
        store.value.entries.filter { (k, e) -> k.startsWith(prefix) && !e.d && e.v != null }.mapValues { it.value.v!! }

    /** What the desktop hasn't got yet. */
    @Synchronized
    fun outgoing(): List<SyncRecord> {
        val live = refresh()
        return store.value.entries.mapNotNull { (k, e) ->
            if (!e.p) return@mapNotNull null
            if (e.d) return@mapNotNull SyncRecord(k, e.m, d = true)
            (if (STORED.containsMatchIn(k)) e.v else live[k]?.v)?.let { SyncRecord(k, e.m, v = it) }
        }
    }

    /** A desktop we haven't synced with (or that lost its journal): send everything, take everything. */
    @Synchronized
    fun reset(epoch: String, offset: Long) {
        val j = store.value
        store.set(j.copy(epoch = epoch, since = 0, offset = offset, entries = j.entries.mapValues { it.value.copy(p = true) }))
    }

    /** The desktop took `sent` and answered with `recs`. */
    @Synchronized
    fun accept(sent: List<SyncRecord>, recs: List<SyncRecord>, seq: Long, offset: Long) {
        refresh() // anything changed while the request was on its way
        val j = store.value
        val entries = HashMap(j.entries)
        for (r in sent) entries[r.k]?.let { if (it.m == r.m) entries[r.k] = it.copy(p = false) }

        val changes = ArrayList<SyncRecord>()
        for (r in recs.sortedByDescending { it.k.startsWith("pf/") }) {
            val pid = profileOf(r.k)
            if (pid != null && pid in j.ignored) continue
            val e = entries[r.k]
            if (e != null && e.p && e.m > r.m) continue // changed here since: ours is newer
            val gone = r.d == true
            if (!gone && r.v == null) continue
            entries[r.k] = if (gone) JournalEntry(r.m, "", d = true)
            else JournalEntry(r.m, hash(r.v!!), v = if (STORED.containsMatchIn(r.k)) r.v else null)
            if (!STORED.containsMatchIn(r.k)) changes += r
        }
        if (changes.isNotEmpty()) {
            source.apply(changes)
            // The app may have tidied (or refused) a value: remember what it really holds now.
            val live = source.collect()
            for (r in changes) {
                if (r.d == true) continue
                val item = live[r.k]
                if (item == null) entries.remove(r.k)
                else entries[r.k] = entries[r.k]!!.copy(h = hash(item.v), t = if (r.k.startsWith("hi/")) item.ts else null)
            }
        }
        store.set(j.copy(since = seq, offset = offset, entries = entries))
        store.flush()
    }

    private companion object { const val TOMBSTONE_MS = 180L * 86_400_000 }
}
