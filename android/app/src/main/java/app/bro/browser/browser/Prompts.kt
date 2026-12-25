package app.bro.browser.browser

import android.content.Intent
import app.bro.browser.sync.Paired

/** Questions a page (or Bro) needs answered; the UI shows them one at a time. */
sealed interface Prompt {
    /** Called if the dialog is dismissed. */
    fun cancel()

    /** `remember`: null where the answer can't be kept (private tabs). */
    class Permission(val host: String, val what: String, val android: List<String>, val remember: ((Boolean) -> Unit)?, val answer: (Boolean) -> Unit) : Prompt { override fun cancel() = answer(false) }
    class OpenApp(val label: String, val intent: Intent, val fallback: (() -> Unit)?) : Prompt { override fun cancel() { fallback?.invoke() } }
    class HttpAuth(val host: String, val realm: String, val answer: (Pair<String, String>?) -> Unit) : Prompt { override fun cancel() = answer(null) }
    class Pair_(val pairing: Paired) : Prompt { override fun cancel() = Unit }
    /** `other`: what else can be done with it. */
    class Torrent(val name: String, val otherLabel: String?, val other: () -> Unit, val start: () -> Unit) : Prompt { override fun cancel() = Unit }
    class Download(val request: app.bro.browser.downloads.DownloadRequest) : Prompt { override fun cancel() = Unit }
}

/** What was long-pressed. */
class LinkTarget(val tab: Tab, val link: String?, val text: String?, val image: String?)
