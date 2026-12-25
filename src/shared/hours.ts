/** "Download hours" (Settings → Downloads): the time of day the queue may run, from "01:00" to "07:00". */
export interface Hours {
  on: boolean;
  from: string; // HH:MM
  to: string;
}

export const isTime = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** May the queue run now? The same time twice means all day. */
export function withinHours(h: Hours, now = new Date()): boolean {
  if (!h.on) return true;
  const from = minutes(h.from);
  const to = minutes(h.to);
  const at = now.getHours() * 60 + now.getMinutes();
  if (from === to) return true;
  return from < to ? at >= from && at < to : at >= from || at < to; // the second kind goes past midnight
}

/** The next time the clock shows `from`. */
export function nextOpening(h: Hours, now = new Date()): number {
  const m = minutes(h.from);
  const at = new Date(now);
  at.setHours(Math.floor(m / 60), m % 60, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** Files smaller than this don't wait for the download hours. */
export const SMALL_FILE = 20_000_000;
