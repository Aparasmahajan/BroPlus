package app.bro.browser.browser

import android.app.KeyguardManager
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Fingerprint, face or the phone's PIN before Bro (or only its private tabs) can be seen again. */
class AppLock(private val b: Browser) {
    private var closed by mutableStateOf(b.prefs.appLock != "off")
    private var leftAt = 0L
    /** Bro itself opened another screen (file picker, scanner, the PIN screen): coming back from it isn't coming back. */
    private var awaySince = 0L

    private val secure get() = b.app.getSystemService(KeyguardManager::class.java).isDeviceSecure
    private val mode get() = b.stores.prefs.value.appLock

    /** Private tabs can't be listed or opened. */
    val privateLocked: Boolean get() = closed && mode != "off" && b.tabs.any { it.private }
    /** Nothing but the lock may be on screen. */
    val covers: Boolean get() = closed && (mode == "all" || mode == "private" && b.active?.private == true)

    fun canLock() = secure
    fun now() { closed = mode != "off" }
    fun opened() { closed = false; leftAt = 0 }
    fun expectReturn() { awaySince = SystemClock.elapsedRealtime() }

    /** A first private tab: there's nothing behind the lock yet. */
    fun privateTabOpens() { if (mode == "private" && b.tabs.none { it.private }) closed = false }

    fun left() { leftAt = SystemClock.elapsedRealtime() }

    fun returned() {
        val now = SystemClock.elapsedRealtime()
        val ours = awaySince > 0 && now - awaySince < 5 * 60_000
        awaySince = 0
        if (leftAt == 0L || mode == "off" || ours) return
        if (now - leftAt >= b.prefs.lockAfterMinutes * 60_000L) closed = true
        // The phone's own lock was removed since: there's nothing left to ask for.
        if (closed && !secure) { closed = false; b.stores.prefs.update { it.copy(appLock = "off") }; b.say("Bro’s lock is off, because this phone no longer has a screen lock.") }
    }
}
