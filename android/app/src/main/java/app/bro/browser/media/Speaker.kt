package app.bro.browser.media

import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.bro.browser.browser.Browser
import app.bro.browser.browser.Tab
import app.bro.browser.web.hostOf
import app.bro.browser.web.speechParts
import java.util.Locale

/** Reads a page's article out loud with the phone's own voices; nothing is sent anywhere by Bro. */
class Speaker(private val b: Browser) : Controls {
    var tab by mutableStateOf<Tab?>(null)
        private set
    var title by mutableStateOf("")
        private set
    var on by mutableStateOf(false)
        private set
    var part by mutableIntStateOf(0)
        private set
    var parts by mutableIntStateOf(0)
        private set
    var speed by mutableFloatStateOf(1f)
        private set

    private var text = emptyList<String>()
    private var language: Locale? = null
    private var tts: TextToSpeech? = null
    private var run = 0 // tells this start's callbacks from an earlier one's
    private val audio = b.app.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attributes)
        .setOnAudioFocusChangeListener { if (it <= AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) pause() }.build()

    fun start(t: Tab, name: String, paragraphs: List<String>, lang: String) {
        stop()
        text = speechParts(paragraphs)
        if (text.isEmpty()) return b.say("No article found on this page.")
        tab = t
        title = name.ifBlank { t.label }
        part = 0
        parts = text.size
        language = lang.takeIf { it.isNotBlank() }?.let(Locale::forLanguageTag)
        val mine = ++run
        tts = TextToSpeech(b.app) { status ->
            Browser.main.post {
                if (mine != run) return@post
                if (status != TextToSpeech.SUCCESS) { stop(); b.say("This phone has no voice for reading. Install one, such as Speech Services by Google."); return@post }
                val v = tts ?: return@post
                v.setAudioAttributes(attributes)
                language?.let { l -> if (v.setLanguage(l) < TextToSpeech.LANG_AVAILABLE) b.say("There’s no ${l.displayLanguage} voice on this phone, so this may sound odd.") }
                v.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String) = Unit
                    override fun onDone(id: String) { Browser.main.post { if (id == "$run/$part" && on) { if (part + 1 < parts) { part++; speak() } else stop() } } }
                    @Deprecated("Deprecated in Java") override fun onError(id: String) = failed(id)
                    override fun onError(id: String, code: Int) = failed(id)
                    private fun failed(id: String) { Browser.main.post { if (id == "$run/$part" && on) { pause(); b.say("The phone’s voice stopped working.") } } }
                })
                play()
            }
        }
    }

    override fun play() {
        if (tts == null || on) return
        if (audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return b.say("Something else is using the sound right now.")
        on = true
        speak()
    }

    override fun pause() {
        if (!on) return
        on = false
        tts?.stop()
        audio.abandonAudioFocusRequest(focus)
        tell()
    }

    override fun step(by: Int) {
        if (tab == null) return
        part = (part + by).coerceIn(0, parts - 1)
        if (on) speak() else tell()
    }

    fun changeSpeed() {
        speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.size]
        if (on) speak()
    }

    fun stop() {
        run++
        if (on) audio.abandonAudioFocusRequest(focus)
        on = false
        tab = null
        text = emptyList()
        tts?.run { stop(); shutdown() }
        tts = null
        b.stopped(this)
    }

    private fun speak() {
        val v = tts ?: return
        v.setSpeechRate(speed)
        v.speak(text[part], TextToSpeech.QUEUE_FLUSH, Bundle(), "$run/$part")
        tell()
    }

    private fun tell() {
        val t = tab ?: return
        b.playing = Playing(t.id, title, if (t.url.isEmpty()) "" else hostOf(t.url).removePrefix("www."), on, t.private, spoken = true, source = this, controls = this)
    }

    private companion object { val SPEEDS = listOf(1f, 1.25f, 1.5f, 2f, 0.75f) }
}
