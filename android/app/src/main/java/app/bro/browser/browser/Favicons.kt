package app.bro.browser.browser

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import app.bro.browser.sync.SyncCrypto
import app.bro.browser.web.hostOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/** Site icons by host, for bookmark / history / tab lists. Private tabs never add to it. */
class Favicons(private val dir: File) {
    private val memory = LruCache<String, Bitmap>(200)
    private fun file(host: String) = File(dir, SyncCrypto.hashId(host) + ".png")

    fun cached(url: String): Bitmap? = memory.get(hostOf(url))

    suspend fun load(url: String): Bitmap? {
        val host = hostOf(url)
        if (host.isEmpty()) return null
        return memory.get(host) ?: withContext(Dispatchers.IO) {
            file(host).takeIf { it.exists() }?.let { BitmapFactory.decodeFile(it.path) }?.also { memory.put(host, it) }
        }
    }

    suspend fun save(url: String, icon: Bitmap) {
        val host = hostOf(url)
        if (host.isEmpty() || memory.get(host) === icon) return
        memory.put(host, icon)
        withContext(Dispatchers.IO) {
            dir.mkdirs()
            runCatching {
                val small = if (icon.width > 96) Bitmap.createScaledBitmap(icon, 96, 96, true) else icon
                file(host).outputStream().use { small.compress(Bitmap.CompressFormat.PNG, 100, it) }
            }
        }
    }

    fun clear() {
        memory.evictAll()
        dir.listFiles()?.forEach { it.delete() }
    }
}
