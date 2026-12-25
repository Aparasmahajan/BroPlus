package app.bro.browser

import android.app.PictureInPictureParams
import android.app.SearchManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.Icon
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.speech.RecognizerIntent
import android.util.Rational
import android.view.KeyEvent
import android.view.WindowManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import app.bro.browser.browser.Browser
import app.bro.browser.browser.FileChooserHost
import app.bro.browser.browser.LibraryView
import app.bro.browser.browser.Prompt
import app.bro.browser.browser.Screen
import app.bro.browser.browser.Tab
import app.bro.browser.data.isWeb
import app.bro.browser.sync.parsePairingLink
import app.bro.browser.web.hostOf
import app.bro.browser.ui.BroUi
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

class MainActivity : ComponentActivity(), FileChooserHost {
    private lateinit var b: Browser
    private var files: ValueCallback<Array<Uri>>? = null
    private var permission: ((Boolean) -> Unit)? = null
    private var created: ((Uri?) -> Unit)? = null
    private var opened: ((Uri?) -> Unit)? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val clip = r.data?.clipData
        files?.onReceiveValue(
            if (r.resultCode == RESULT_OK && clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri }
            else WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data),
        )
        files = null
    }
    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { r ->
        permission?.invoke(r.values.any { it })
        permission = null
    }
    private val createFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { created?.invoke(it.data?.data); created = null }
    private val openFile = registerForActivityResult(ActivityResultContracts.OpenDocument()) { opened?.invoke(it); opened = null }
    private val scan = registerForActivityResult(ScanContract()) { r -> r.contents?.let(::onCode) }
    private val scanAny = registerForActivityResult(ScanContract()) { r -> r.contents?.let { if (parsePairingLink(it) != null) onCode(it) else openText(it) } }
    private val hear = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r -> r.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let(::openText) }

    /** Spoken or scanned: into the start page on screen, else a new tab. */
    private fun openText(text: String) = b.submit(text, b.active?.takeIf { it.url.isEmpty() || b.editingAddress } ?: b.newTab())

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        b = Browser.get(application)
        b.attach(this)
        applySecure()
        setContent { BroUi(b, this) }
        if (savedInstanceState == null) handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
    }

    private fun handle(i: Intent?) {
        when (i?.action) {
            Intent.ACTION_VIEW -> i.dataString?.let { if (isWeb(it)) b.newTab(it) else if (it.startsWith("content:")) b.openTorrentFile(i.data!!) else b.open(it) }
            Intent.ACTION_WEB_SEARCH -> i.getStringExtra(SearchManager.QUERY)?.let { b.submit(it, b.newTab()) }
            Intent.ACTION_SEND -> i.getStringExtra(Intent.EXTRA_TEXT)?.let { t -> b.submit(Regex("https?://\\S+").find(t)?.value ?: t, b.newTab()) }
            NEW_TAB -> b.newTab(editAddress = true)
            NEW_PRIVATE_TAB -> b.newTab(private = true, editAddress = true)
            SHOW_DOWNLOADS -> b.showLibrary(LibraryView.Downloads)
            SHOW_PLAYING -> b.showPlaying()
            VOICE -> { b.newTab(); voice() }
            SCAN -> { b.newTab(); scanAnything() }
        }
    }

    /** Hidden from screenshots, screen recording, casting and the recent-apps picture. */
    fun applySecure() {
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(b.prefs.appLock == "off")
        if (b.prefs.hideFromCapture) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }

    override fun onStart() { super.onStart(); if (!authenticating) b.lock.returned() }
    override fun onStop() { super.onStop(); b.onStop(); if (!authenticating) b.lock.left() }
    override fun onResume() { super.onResume(); b.onResume() }
    override fun onPause() { super.onPause(); b.onPause() }
    override fun onDestroy() { b.detach(this); super.onDestroy() }

    // --- Picture-in-picture -----------------------------------------------------------------

    /** Leaving Bro while a video plays full screen keeps it floating. */
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (b.fullscreen != null) enterPip()
    }

    fun enterPip(ratio: Rational = Rational(16, 9)): Boolean {
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
        return runCatching { enterPictureInPictureMode(PictureInPictureParams.Builder().setAspectRatio(ratio).build()) }.getOrDefault(false)
    }

    /** Float the page's main video: it fills the page, and the page fills the small window. */
    fun floatVideo() {
        val web = b.active?.view?.web ?: return
        if (b.fullscreen != null) { enterPip(); return }
        web.evaluateJavascript(PIP_ON) { r ->
            val size = r.trim('"').split('x').mapNotNull { it.toIntOrNull() }
            if (size.size != 2 || size[1] <= 0) return@evaluateJavascript b.say("No video on this page to float. If it’s an embedded player, make it full screen, then go home.")
            val shape = (size[0].toFloat() / size[1]).coerceIn(0.42f, 2.38f)
            b.pip = true // the bars go first, so they're not in the picture
            if (!enterPip(Rational((shape * 1000).toInt(), 1000))) { b.pip = false; web.evaluateJavascript(PIP_OFF, null) }
        }
    }

    override fun onPictureInPictureModeChanged(on: Boolean, newConfig: android.content.res.Configuration) {
        super.onPictureInPictureModeChanged(on, newConfig)
        b.pip = on
        if (!on) b.active?.view?.web?.evaluateJavascript(PIP_OFF, null)
    }

    // --- Lock -----------------------------------------------------------------------------------

    private var authenticating = false

    /** Fingerprint, face or the phone's PIN. */
    fun unlock(why: String, then: () -> Unit) {
        if (authenticating) return
        if (!b.lock.canLock()) return then()
        val prompt = BiometricPrompt.Builder(this).setTitle(why)
        if (Build.VERSION.SDK_INT >= 30) prompt.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL)
        else @Suppress("DEPRECATION") prompt.setDeviceCredentialAllowed(true)
        authenticating = true
        prompt.build().authenticate(CancellationSignal(), mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { authenticating = false; then() }
            override fun onAuthenticationError(code: Int, text: CharSequence) {
                authenticating = false
                if (code == BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT || code == BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT) b.say(text.toString())
            }
        })
    }

    // --- Asking for things --------------------------------------------------------------------

    override fun chooseFiles(intent: Intent, callback: ValueCallback<Array<Uri>>): Boolean {
        files?.onReceiveValue(null)
        files = callback
        b.lock.expectReturn()
        return runCatching { pickFiles.launch(intent); true }.getOrElse { files = null; false }
    }

    private var asked = false

    fun withPermissions(names: List<String>, then: (Boolean) -> Unit) {
        if (names.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) return then(true)
        permission = then
        b.lock.expectReturn()
        askPermissions.launch(names.toTypedArray())
    }

    /** For progress and "Pause" in the shade. Asked once per run at most. */
    fun askNotifications() {
        if (asked) return
        asked = true
        if (Build.VERSION.SDK_INT >= 33) withPermissions(listOf(android.Manifest.permission.POST_NOTIFICATIONS)) {}
    }

    fun createDocument(name: String, mime: String, then: (Uri?) -> Unit) {
        created = then
        b.lock.expectReturn()
        runCatching { createFile.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name)) }
            .onFailure { created = null; then(null) }
    }

    fun openDocument(mimes: Array<String>, then: (Uri?) -> Unit) { opened = then; b.lock.expectReturn(); openFile.launch(mimes) }

    private fun scanner(hint: String) = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("$hint\n\n\n").setBeepEnabled(false).setOrientationLocked(false)
    fun scanCode() { b.lock.expectReturn(); scan.launch(scanner("Scan the code on your computer")) }
    fun scanAnything() { b.lock.expectReturn(); scanAny.launch(scanner("Scan a QR code")) }

    fun voice() {
        b.lock.expectReturn()
        val ask = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_WEB_SEARCH).putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        runCatching { hear.launch(ask) }.onFailure { b.say("This phone has no voice input. The Google app adds it.") }
    }

    /** The site as an icon on the home screen. */
    fun pinToHome(tab: Tab) {
        val m = getSystemService(ShortcutManager::class.java)
        if (!m.isRequestPinShortcutSupported) return b.say("Your home screen doesn’t take shortcuts.")
        val name = tab.label.take(40)
        val size = 216
        val pic = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(pic).apply { drawColor(Color.WHITE) }
        val icon = tab.icon
        if (icon != null && !icon.isRecycled) canvas.drawBitmap(icon, null, RectF(66f, 66f, 150f, 150f), Paint(Paint.FILTER_BITMAP_FLAG))
        else canvas.drawText(hostOf(tab.url).removePrefix("www.").take(1).uppercase(), size / 2f, size / 2f + 32f, Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 92f; textAlign = Paint.Align.CENTER; isFakeBoldText = true; color = 0xFF4F46E5.toInt() })
        val open = Intent(Intent.ACTION_VIEW, Uri.parse(tab.url), this, MainActivity::class.java)
        m.requestPinShortcut(ShortcutInfo.Builder(this, "site-" + tab.url.hashCode()).setShortLabel(name).setIcon(Icon.createWithAdaptiveBitmap(pic)).setIntent(open).build(), null)
    }

    fun onCode(text: String) {
        val p = parsePairingLink(text)
        if (p == null) b.say("That isn’t a Bro pairing code.") else b.prompts += Prompt.Pair_(p)
    }

    // --- Hardware keyboards: the desktop's shortcuts ---------------------------------------------

    @android.annotation.SuppressLint("RestrictedApi") // Activity's own public method; androidx marks its override
    override fun dispatchKeyEvent(e: KeyEvent): Boolean {
        if (e.action == KeyEvent.ACTION_DOWN && !b.lock.covers && shortcut(e)) return true
        return super.dispatchKeyEvent(e)
    }

    private fun shortcut(e: KeyEvent): Boolean {
        val tab = b.active
        if (e.keyCode == KeyEvent.KEYCODE_F5) { b.reload(); return true }
        if (e.isAltPressed && !e.isCtrlPressed) return when (e.keyCode) {
            KeyEvent.KEYCODE_DPAD_LEFT -> { b.back(); true }
            KeyEvent.KEYCODE_DPAD_RIGHT -> { b.forward(); true }
            else -> false
        }
        if (!e.isCtrlPressed) return false
        when (e.keyCode) {
            KeyEvent.KEYCODE_T -> if (e.isShiftPressed) b.reopen() else b.newTab(editAddress = true)
            KeyEvent.KEYCODE_N -> if (e.isShiftPressed) b.newTab(private = true, editAddress = true) else return false
            KeyEvent.KEYCODE_W -> tab?.let(b::close)
            KeyEvent.KEYCODE_TAB -> b.activateOffset(if (e.isShiftPressed) -1 else 1)
            KeyEvent.KEYCODE_L -> { b.screen = Screen.Browse; b.editingAddress = true }
            KeyEvent.KEYCODE_R -> b.reload()
            KeyEvent.KEYCODE_F -> { b.screen = Screen.Browse; b.finding = true }
            KeyEvent.KEYCODE_D -> b.toggleBookmark()
            KeyEvent.KEYCODE_H -> b.showLibrary(LibraryView.History)
            KeyEvent.KEYCODE_J -> b.showLibrary(LibraryView.Downloads)
            KeyEvent.KEYCODE_P -> if (e.isShiftPressed) b.palette = true else return false
            KeyEvent.KEYCODE_COMMA -> b.screen = Screen.Settings
            in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {
                val n = e.keyCode - KeyEvent.KEYCODE_1
                (if (n == 8) b.tabs.lastOrNull() else b.tabs.getOrNull(n))?.let(b::activate)
            }
            else -> return false
        }
        return true
    }

    companion object {
        const val NEW_TAB = "app.bro.browser.NEW_TAB"
        const val NEW_PRIVATE_TAB = "app.bro.browser.NEW_PRIVATE_TAB"
        const val SHOW_DOWNLOADS = "app.bro.browser.SHOW_DOWNLOADS"
        const val SHOW_PLAYING = "app.bro.browser.SHOW_PLAYING"
        const val VOICE = "app.bro.browser.VOICE"
        const val SCAN = "app.bro.browser.SCAN"

        private const val PIP_ON = """(() => {
            let pick = null, best = 0;
            for (const v of document.querySelectorAll('video')) {
              const r = v.getBoundingClientRect();
              if (!v.videoWidth || r.width < 2) continue;
              const s = r.width * r.height * (v.paused ? 1 : 10);
              if (s > best) { best = s; pick = v; }
            }
            if (!pick) return '';
            const css = document.createElement('style');
            css.id = '__broPip';
            css.textContent = '.__broPip{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;margin:0!important;transform:none!important;z-index:2147483647!important;background:#000!important;object-fit:contain!important}.__broPipUp{transform:none!important;filter:none!important;contain:none!important;overflow:visible!important;z-index:2147483647!important;perspective:none!important;will-change:auto!important;clip-path:none!important}body{overflow:hidden!important}';
            document.head.append(css);
            pick.classList.add('__broPip');
            for (let p = pick.parentElement; p && p !== document.body; p = p.parentElement) p.classList.add('__broPipUp');
            return pick.videoWidth + 'x' + pick.videoHeight;
        })()"""
        private const val PIP_OFF = """(() => {
            document.getElementById('__broPip')?.remove();
            document.querySelectorAll('.__broPip,.__broPipUp').forEach(e => e.classList.remove('__broPip', '__broPipUp'));
        })()"""
    }
}
