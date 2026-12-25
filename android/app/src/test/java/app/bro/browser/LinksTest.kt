package app.bro.browser

import app.bro.browser.data.BroJson
import app.bro.browser.data.Prefs
import app.bro.browser.data.SiteSettings
import app.bro.browser.downloads.RateLimiter
import app.bro.browser.web.*
import org.junit.Assert.*
import org.junit.Test

class LinksTest {
    @Test fun `tracking goes, everything else stays byte for byte`() {
        assertEquals("https://a.com/p", cleanLink("https://a.com/p?utm_source=x&fbclid=1"))
        assertEquals("https://a.com/p?id=1&q=a%20b+c#top", cleanLink("https://a.com/p?id=1&utm_medium=e&q=a%20b+c&gclid=9#top"))
        assertEquals("https://youtu.be/abc?t=5", cleanLink("https://youtu.be/abc?si=XyZ&t=5"))
        for (same in listOf("https://a.com/?si=5", "https://a.com/?q=utm_source", "https://a.com/#?utm_source=x", "https://a.com/?", "https://a.com/?a&b=&c=1", "about:blank", "https://a.com/?redirect=https://b.com/?utm_source=x")) assertEquals(same, cleanLink(same))
    }
    @Test fun `secure version only where it makes sense`() {
        assertEquals("https://example.com/x?y=http://z", secureVersion("http://example.com/x?y=http://z")); assertEquals("https://a.co.uk", secureVersion("HTTP://a.co.uk"))
        for (no in listOf("https://a.com", "http://localhost/", "http://192.168.1.1/", "http://a.com:8080/", "http://router/", "http://nas.local/", "http://x.home.arpa", "http://[::1]/", "http://10.0.2.2:80/a")) assertNull(no, secureVersion(no))
    }
    @Test fun `translated pages lead back`() {
        assertTrue(translated("https://a.com/?b=c&d", "hi").endsWith("&tl=hi&u=https%3A%2F%2Fa.com%2F%3Fb%3Dc%26d"))
        assertEquals("https://de.wikipedia.org/wiki/Hund?a=1#Rassen", untranslated("https://de-wikipedia-org.translate.goog/wiki/Hund?a=1&_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en#Rassen"))
        assertEquals("https://my-site.com/", untranslated("https://my--site-com.translate.goog/?_x_tr_sl=auto")); assertEquals("http://a.com/", untranslated("https://a-com.translate.goog/?_x_tr_sch=http&_x_tr_sl=auto"))
        assertNull(untranslated("https://a.com/")); assertEquals("zh-TW", translateCode("zh-Hant-TW")); assertEquals("en", translateCode("en-IN")); assertEquals("he", translateCode("iw-IL"))
    }
    @Test fun `articles are cut at sentences`() {
        val p = listOf("Pi is 3.14 today. See example.com now! " + "This is a sentence of some length. ".repeat(20), "Short.", "यह पहला वाक्य है।यह दूसरा है।")
        val parts = speechParts(p)
        assertTrue(parts.all { it.length <= 260 }); assertEquals("Short.", parts[parts.size - 2]); assertTrue(parts[0].startsWith("Pi is 3.14 today. See example.com now! This"))
        assertEquals(p.joinToString("").filter { !it.isWhitespace() }, parts.joinToString("").filter { !it.isWhitespace() })
        assertTrue(speechParts(listOf("x".repeat(9000))).all { it.length <= 3000 }); assertTrue(speechParts(listOf("", "  ")).isEmpty())
    }
    @Test fun `connections share one speed limit`() {
        val l = RateLimiter(); val next = LongArray(8); var got = 0L
        for (now in 0L until 10_000L) for (i in 0..7) if (next[i] <= now) { got += 65_536; next[i] = now + maxOf(1, l.take(65_536, 1_000_000, now)) }
        assertTrue("$got", got in 9_500_000..10_700_000); assertEquals(0, l.take(1_000_000, 0, 1)); assertEquals(1000, l.take(1000, 1000, 2))
    }
    @Test fun `settings from the first version still load`() {
        val old = BroJson.decodeFromString(Prefs.serializer(), """{"adblock":false,"theme":"dark"}""")
        assertFalse(old.adblock); assertEquals("off", old.appLock); assertTrue(old.httpsFirst); assertTrue(SiteSettings().isDefault); assertFalse(SiteSettings(ads = false).isDefault)
    }
}
