package app.bro.browser.sync

import android.os.Build
import android.provider.Settings
import app.bro.browser.browser.Browser
import app.bro.browser.browser.Screen
import app.bro.browser.data.DeviceTab
import app.bro.browser.data.DeviceTabs
import app.bro.browser.data.JsonStore
import app.bro.browser.data.SentTab
import app.bro.browser.data.isWeb
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.io.File
import java.util.UUID

@Serializable data class SyncConfig(val id: String, val paired: Paired? = null)

data class SyncStatus(val busy: Boolean = false, val error: String? = null, val removed: Boolean = false)

/** Keeps this phone and the paired computer the same, whenever Bro is open and both can meet. */
class SyncManager(private val b: Browser) {
    private val dir = b.stores.dir
    val config = JsonStore(File(dir, "sync.json"), SyncConfig.serializer(), SyncConfig(UUID.randomUUID().toString()))
    private val journal = JsonStore(File(dir, "sync-journal.json"), Journal.serializer(), Journal())
    val status = MutableStateFlow(SyncStatus())
    val remoteTabs = MutableStateFlow<List<DeviceTabs>>(emptyList())
    private var engine: SyncEngine? = null
    private var client: SyncClient? = null
    private val lock = Mutex()
    private var loop: Job? = null
    private var soonJob: Job? = null
    private var tabsSeen: List<DeviceTab>? = null

    val paired: Paired? get() = config.value.paired

    val deviceName: String by lazy {
        Settings.Global.getString(b.app.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL ?: "Phone"
    }
    private fun me() = DeviceInfo(config.value.id, deviceName.take(60), "android")

    fun init() {
        config.set(config.value) // keep the id made on first run
        if (paired == null) return
        b.scope.launch { withContext(Dispatchers.IO) { ready() }; showRemote() }
        watch()
    }

    private fun ready(): SyncClient = client ?: run {
        val e = SyncEngine(journal, AppSource(b.stores))
        engine = e
        SyncClient(e, ::me).also { client = it }
    }

    /** Local edits go out a moment after they're made. */
    private var watching = false
    private fun watch() {
        if (watching) return
        watching = true
        b.scope.launch {
            combine(b.stores.sessions.flow, b.stores.search.flow, b.stores.panels.flow, b.stores.profiles.flow, b.stores.last.flow) { _ -> }.drop(1).collect { soon() }
        }
    }

    fun onForeground() {
        if (paired == null || loop?.isActive == true) return
        loop = b.scope.launch {
            while (isActive) {
                syncNow()
                delay(if (status.value.error == null) 20_000 else 60_000)
            }
        }
    }

    fun onBackground() {
        loop?.cancel()
        loop = null
        if (paired != null) b.scope.launch { syncNow() } // last changes, while we still may
    }

    fun soon() {
        if (paired == null || !b.foreground) return
        soonJob?.cancel()
        soonJob = b.scope.launch {
            delay(2500)
            syncNow()
        }
    }

    /** Returns null when it worked, else what went wrong. */
    suspend fun syncNow(): String? = lock.withLock {
        val p = paired ?: return "Not paired"
        val tabs = b.openTabs().map { DeviceTab(it.url, it.title) }.take(200)
        val known = b.stores.profiles.value.profiles.map { it.id }.toSet()
        status.value = status.value.copy(busy = true)
        val result = withContext(Dispatchers.IO) {
            runCatching {
                val c = ready()
                if (tabs != tabsSeen) {
                    engine!!.put("tb/${config.value.id}", toJson(DeviceTabs.serializer(), DeviceTabs(config.value.id, deviceName.take(60), "android", System.currentTimeMillis(), tabs)))
                    tabsSeen = tabs
                }
                c.sync(p)
            }
        }
        val e = result.exceptionOrNull()
        val error = when (e) {
            null -> null
            is NotPairedException -> "Removed on the computer. Pair again to keep syncing."
            else -> "Can’t reach ${p.name}. It syncs when both are on the same network and Bro is open there."
        }
        if (config.value.paired?.key == p.key) result.getOrNull()?.let { config.set(config.value.copy(paired = it)) }
        status.value = SyncStatus(error = error, removed = e is NotPairedException)
        if (e == null) {
            receive()
            showRemote()
            if (b.stores.profiles.value.profiles.any { it.id !in known }) b.say("Profiles from ${p.name} added")
        }
        return error
    }

    suspend fun pair(p: Paired): String? {
        val unreachable = "Couldn’t reach ${p.name}. Check that both are on the same Wi-Fi, that the code is still on its screen, and that its firewall lets port ${p.port} in."
        if (config.value.paired != null) {
            // Don't give up a working pairing for one that can't be reached.
            val there = withContext(Dispatchers.IO) { p.hosts.any { h -> runCatching { java.net.Socket().use { it.connect(java.net.InetSocketAddress(h, p.port), 3000) } }.isSuccess } }
            if (!there) return unreachable
            unpair()
        }
        config.set(config.value.copy(paired = p))
        val error = syncNow()
        if (error != null) {
            config.set(config.value.copy(paired = null))
            forget()
            return unreachable
        }
        config.flush()
        watch()
        onForeground()
        return null
    }

    suspend fun unpair() {
        loop?.cancel()
        loop = null
        val p = paired ?: return
        lock.withLock {
            withContext(Dispatchers.IO) { runCatching { ready().leave(p) } } // fine if it's not around
            config.set(config.value.copy(paired = null))
            config.flush()
            forget()
        }
    }

    private fun forget() {
        journal.set(Journal())
        journal.flush()
        engine = null
        client = null
        tabsSeen = null
        remoteTabs.value = emptyList()
        status.value = SyncStatus()
    }

    fun send(url: String, title: String): Boolean {
        val p = paired ?: return false
        val e = engine ?: return false
        if (!isWeb(url)) return false
        val v = SentTab(p.serverId, config.value.id, url, title.take(500), System.currentTimeMillis())
        e.put("sd/${SyncCrypto.hex(SyncCrypto.randomBytes(12))}", toJson(SentTab.serializer(), v))
        b.scope.launch { b.say(if (syncNow() == null) "Sent to ${p.name}" else "${p.name} gets it the next time you sync") }
        return true
    }

    private fun receive() {
        val e = engine ?: return
        val mine = e.stored("sd/").mapNotNull { (k, v) -> fromJson(SentTab.serializer(), v)?.takeIf { it.to == config.value.id }?.let { k to it } }
        if (mine.isEmpty()) return
        for ((k, _) in mine) e.put(k, null)
        val pages = mine.map { it.second }.filter { isWeb(it.url) }
        val opened = pages.map { b.newTab(it.url, background = true) }
        opened.lastOrNull()?.let { t ->
            b.say(if (opened.size == 1) "Page from ${paired?.name} opened in a new tab" else "${opened.size} pages from ${paired?.name} opened", "Show") {
                if (t in b.tabs) { b.activate(t); b.screen = Screen.Browse }
            }
        }
    }

    private fun showRemote() {
        remoteTabs.value = engine?.stored("tb/").orEmpty()
            .mapNotNull { fromJson(DeviceTabs.serializer(), it.value) }
            .filter { it.id != config.value.id && it.tabs.isNotEmpty() }
            .sortedByDescending { it.ts }
    }

    fun flush() { config.flush(); journal.flush() }
}
