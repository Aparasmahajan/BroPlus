package app.bro.browser.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.KSerializer
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * One JSON file per collection, like the desktop's store.ts: kept in memory, observable, written
 * shortly after the last change. Files are written beside the old one and swapped in, so a crash
 * can't leave half a file.
 */
class JsonStore<T>(private val file: File, private val serializer: KSerializer<T>, fallback: T) {
    /** Nothing readable was on disk at startup (first run, or a lost / damaged file). */
    val fresh: Boolean
    private val state: MutableStateFlow<T>
    val flow: StateFlow<T> get() = state
    private var pending: ScheduledFuture<*>? = null
    private var written: T? = null

    init {
        file.parentFile?.mkdirs()
        val loaded = runCatching { BroJson.decodeFromString(serializer, file.readText()) }.getOrNull()
        fresh = loaded == null
        state = MutableStateFlow(loaded ?: fallback)
        written = loaded
    }

    val value: T get() = state.value

    fun set(next: T) {
        state.value = next
        synchronized(this) {
            pending?.cancel(false)
            pending = io.schedule({ flush() }, 400, TimeUnit.MILLISECONDS)
        }
    }

    /** Read-modify-write; safe from any thread (sync works in the background). */
    @Synchronized
    fun update(fn: (T) -> T) = set(fn(value))

    /** Write now, if anything changed since the last write. */
    @Synchronized
    fun flush() {
        pending?.cancel(false)
        pending = null
        val v = state.value
        if (v === written) return
        runCatching {
            val tmp = File(file.path + ".tmp")
            tmp.outputStream().use {
                it.write(BroJson.encodeToString(serializer, v).toByteArray())
                it.fd.sync()
            }
            if (!tmp.renameTo(file)) error("rename failed")
            written = v
        }.onFailure { System.err.println("[store] ${file.name}: $it") }
    }

    private companion object {
        val io = Executors.newSingleThreadScheduledExecutor { Thread(it, "bro-store").apply { isDaemon = true } }
    }
}
