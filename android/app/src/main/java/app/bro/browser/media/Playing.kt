package app.bro.browser.media

import kotlinx.serialization.Serializable

/** What a page's media.js reports. */
@Serializable
data class PageMedia(val playing: Boolean = false, val title: String = "", val artist: String = "", val pos: Long = 0, val dur: Long = 0)

/** What makes sound right now: a page's video or music, or an article being read out. */
data class Playing(
    val tabId: Int, val title: String, val by: String, val on: Boolean, val private: Boolean,
    val pos: Long = 0, val dur: Long = 0, val at: Long = android.os.SystemClock.elapsedRealtime(),
    /** An article: steps go from part to part instead of ±10 seconds. */
    val spoken: Boolean = false,
    val source: Any, val controls: Controls,
)

interface Controls {
    fun play()
    fun pause()
    /** -1 or +1. */
    fun step(by: Int)
    fun seek(ms: Long) = Unit
}
