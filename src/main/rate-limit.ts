/**
 * One speed limit shared by many connections. Every chunk books the time it is allowed to take on
 * a common clock; whoever received it waits that long before reading on, so together they stay
 * under `rate`, however many there are.
 */
export class RateLimiter {
  /** Bytes per second, 0 = no limit. */
  constructor(public rate = 0) {}
  private free = 0;

  /** `bytes` just arrived: how long (ms) to wait before reading more. */
  take(bytes: number, now = Date.now()): number {
    if (this.rate <= 0) {
      this.free = 0;
      return 0;
    }
    this.free = Math.max(this.free, now) + (bytes / this.rate) * 1000;
    return this.free - now;
  }
}

/** Settings → Downloads → speed limit. */
export const downloadLimiter = new RateLimiter();

/** The choices, in bytes per second (0 = off). */
export const SPEED_LIMITS = [0, 256_000, 512_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 20_000_000];
