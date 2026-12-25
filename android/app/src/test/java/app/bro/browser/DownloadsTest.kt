package app.bro.browser

import app.bro.browser.downloads.*
import org.junit.Assert.*
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime

class DownloadsTest {
    private val zone = ZoneId.of("Europe/Berlin")
    private fun at(h: Int, m: Int = 0, day: Int = 24) = ZonedDateTime.of(2026, 12, day, h, m, 0, 0, zone).toInstant().toEpochMilli()

    @Test fun hours() {
        val night = Hours(true)
        assertEquals(listOf(false, true, true, false, false), listOf(0, 1, 6, 7, 13).map { withinHours(night, at(it), zone) })
        val late = Hours(true, "22:30", "06:00")
        assertEquals(listOf(false, true, true, false), listOf(at(22, 29), at(22, 30), at(0), at(6)).map { withinHours(late, it, zone) })
        assertTrue(withinHours(Hours(true, "05:00", "05:00"), at(12), zone))
        assertTrue(withinHours(night.copy(on = false), at(12), zone))
    }

    @Test fun nextTimeIsAhead() {
        assertEquals(at(1), nextTime("01:00", at(0, 30), zone))
        assertEquals(at(1, day = 25), nextTime("01:00", at(1), zone))
        // The night the clocks go forward has no 02:30: the first moment after it.
        val spring = ZonedDateTime.of(2027, 3, 28, 0, 0, 0, 0, zone).toInstant().toEpochMilli()
        assertTrue(nextTime("02:30", spring, zone) in spring..spring + 4 * 3600_000)
    }

    @Test fun torrentPathsStayInside() {
        assertEquals(listOf("Pack/a_b_.mkv", "Pack/_/x", "Pack/a_b_ (1).mkv"), layout(listOf("r/a:b?.mkv", "r/../x", "r/a*b|.mkv"), "Pack"))
        assertEquals(listOf("film.mkv"), layout(listOf("film.mkv"), "film.mkv"))
        assertEquals("_", cleanName(".."))
        val long = cleanName("é".repeat(300) + ".mp4")
        assertTrue(long.endsWith(".mp4") && long.toByteArray().size <= 180)
        assertEquals("a.b/film (1).mkv", numbered("a.b/film.mkv", 1))
        assertEquals("a.b/film (2)", numbered("a.b/film", 2))
    }

    @Test fun sameFileAgain() {
        val old = Download("1", "https://a/x?t=1", "movie.bin", "", "", total = 100, received = 40, status = DownloadStatus.Failed, resumable = true)
        val new = Download("2", "https://a/x?t=2", "movie (1).bin", "", "", total = 100)
        assertTrue(isSameFile(old, new))
        assertFalse(isSameFile(old, new.copy(total = 101)))
        assertFalse(isSameFile(old, new.copy(name = "other.bin")))
        assertFalse(isSameFile(old, new.copy(private = true)))
        assertFalse(isSameFile(old.copy(status = DownloadStatus.Downloading), new))
        assertFalse(isSameFile(old.copy(resumable = false), new))
        assertTrue(isSameFile(old, new.copy(url = old.url, total = -1)))
    }
}
