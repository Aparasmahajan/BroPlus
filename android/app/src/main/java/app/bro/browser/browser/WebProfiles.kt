package app.bro.browser.browser

import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.bro.browser.data.DEFAULT_PROFILE

/**
 * Separate browsers inside Bro, with WebView's own profiles: each has its own cookies, storage
 * and cache. All private tabs share one throw-away profile with a new name each time, deleted
 * (WebView can't unload one while it runs) at the next start and emptied straight away.
 */
object WebProfiles {
    val supported: Boolean by lazy { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }
    private const val PRIVATE = "bro-private-"
    private const val NAMED = "bro-profile-"
    private var privateName: String? = null

    /** Before any page loads: drop private profiles of earlier runs and removed profiles. */
    fun cleanUp(known: Set<String>) {
        if (!supported) return
        val store = ProfileStore.getInstance()
        for (n in store.allProfileNames) {
            if (n.startsWith(PRIVATE) || n.startsWith(NAMED) && n.removePrefix(NAMED) !in known) runCatching { store.deleteProfile(n) }
        }
    }

    private fun nameFor(private: Boolean, profileId: String): String = when {
        private -> privateName ?: "$PRIVATE${System.currentTimeMillis()}".also { privateName = it }
        profileId == DEFAULT_PROFILE -> Profile.DEFAULT_PROFILE_NAME
        else -> NAMED + profileId
    }

    fun of(private: Boolean, profileId: String): Profile? =
        if (supported) ProfileStore.getInstance().getOrCreateProfile(nameFor(private, profileId)) else null

    /** Must be the first thing done with a new WebView. */
    fun attach(web: WebView, private: Boolean, profileId: String) {
        if (supported) {
            of(private, profileId)
            WebViewCompat.setProfile(web, nameFor(private, profileId))
        }
    }

    fun cookies(private: Boolean, profileId: String): CookieManager = of(private, profileId)?.cookieManager ?: CookieManager.getInstance()

    fun clear(private: Boolean, profileId: String) {
        clearCookies(private, profileId)
        val p = of(private, profileId)
        (p?.webStorage ?: WebStorage.getInstance()).deleteAllData()
        p?.geolocationPermissions?.clearAll()
    }

    /** One site's cookies and storage; false if this WebView can't. */
    fun clearSite(private: Boolean, profileId: String, site: String, done: () -> Unit): Boolean {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) return false
        return runCatching { WebStorageCompat.deleteBrowsingDataForSite(of(private, profileId)?.webStorage ?: WebStorage.getInstance(), site, done) }.isSuccess
    }

    fun clearCookies(private: Boolean, profileId: String) = cookies(private, profileId).run {
        removeAllCookies(null)
        flush()
    }

    /** The last private tab closed: empty its profile; the next private tab starts a new one. */
    fun endPrivate() {
        if (privateName == null) return
        if (supported) clear(true, DEFAULT_PROFILE)
        privateName = null
    }
}
