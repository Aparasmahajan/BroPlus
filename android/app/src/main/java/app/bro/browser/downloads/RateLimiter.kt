package app.bro.browser.downloads

/**
 * One speed limit shared by many connections (the desktop's rate-limit.ts): every chunk books the
 * time it may take on a common clock, and whoever got it waits that long before reading on.
 */
class RateLimiter {
    private var free = 0L

    /** `bytes` arrived with a limit of `rate` bytes per second (0 = none): milliseconds to wait. */
    @Synchronized
    fun take(bytes: Int, rate: Long, now: Long = System.nanoTime() / 1_000_000): Long {
        if (rate <= 0) { free = 0; return 0 }
        free = maxOf(free, now * 1000) + bytes * 1_000_000L / rate
        return (free - now * 1000) / 1000
    }
}
