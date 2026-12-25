package app.bro.browser.downloads

import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime

/** "Download hours": the time of day the queue may run (the desktop's shared/hours.ts). */
@Serializable data class Hours(val on: Boolean = false, val from: String = "01:00", val to: String = "07:00")

/** Files smaller than this don't wait for the download hours. */
const val SMALL_FILE = 20_000_000L

private fun at(ms: Long, zone: ZoneId) = ZonedDateTime.ofInstant(Instant.ofEpochMilli(ms), zone)

/** The same time twice means all day. */
fun withinHours(h: Hours, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Boolean {
    if (!h.on || h.from == h.to) return true
    val from = LocalTime.parse(h.from)
    val to = LocalTime.parse(h.to)
    val t = at(now, zone).toLocalTime()
    return if (from < to) t >= from && t < to else t >= from || t < to // the second kind goes past midnight
}

/** The next time the clock shows `time` (HH:MM). */
fun nextTime(time: String, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Long {
    val today = at(now, zone).toLocalDate()
    val t = LocalTime.parse(time)
    return (0L..2L).map { today.plusDays(it).atTime(t).atZone(zone).toInstant().toEpochMilli() }.first { it > now }
}
