package app.bro.browser.browser

import android.graphics.Bitmap
import android.os.Bundle
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

class PageError(
    val url: String, val title: String, val detail: String, val warning: String = "Only continue if you know why this site’s certificate is wrong.",
    val canProceed: (() -> Unit)? = null,
)

/** One browser tab. Its page lives in `view`; without one it's asleep and loads when opened. */
@Stable
class Tab(val id: Int, val private: Boolean, val profileId: String) {
    /** "" = Bro's start page. */
    var url by mutableStateOf("")
    var title by mutableStateOf("")
    var icon by mutableStateOf<Bitmap?>(null)
    var thumb by mutableStateOf<Bitmap?>(null)
    var progress by mutableIntStateOf(100)
    var loading by mutableStateOf(false)
    var canBack by mutableStateOf(false)
    var canForward by mutableStateOf(false)
    var pinned by mutableStateOf(false)
    var groupId by mutableStateOf<String?>(null)
    var muted by mutableStateOf(false)
    var desktop by mutableStateOf(false)
    var error by mutableStateOf<PageError?>(null)
    var view by mutableStateOf<TabView?>(null)
    var blocked by mutableIntStateOf(0)
    /** The article, while reader view is showing. */
    var reader by mutableStateOf<String?>(null)
    /** Video / stream addresses the page asked for ("Save for offline" uses them). */
    val media = mutableStateListOf<String>()
    var findActive by mutableIntStateOf(0)
    var findCount by mutableIntStateOf(0)

    /** Back/forward history of a sleeping tab. */
    var saved: Bundle? = null
    var lastUsed = System.currentTimeMillis()
    /** Opened by another tab: closing it goes back there. */
    var opener: Int? = null
    /** The host whose http:// address was just turned into https://, until its page shows up. */
    var upgraded: String? = null

    val label: String get() = title.ifBlank { if (url.isEmpty()) "New tab" else app.bro.browser.web.prettyUrl(url) }
}
