import { randomUUID } from 'node:crypto';
import type { SyncRecord } from '../../shared/sync';
import { hashId } from './crypto';

/**
 * Sync without hooks all over the app: the engine keeps a journal of what every item looked
 * like (a hash) and when it changed, and compares it with the live data whenever it's asked.
 * New → added, different → edited, gone → deleted. Newest change wins; on a tie the desktop
 * does. Phones sync with the desktop, so several phones stay in step through it.
 *
 * Kinds: pf (profile) · bm (bookmark) · hi (history) · se (saved session) · sr (search engines)
 *        pn (sidebar panels) — read from the app's own stores —
 *        tb (a device's open tabs) · sd (page sent to a device) — kept in the journal itself.
 */

export interface LiveItem {
  v: unknown;
  /** When it was made; its age when it's first seen (0 = still the built-in default). */
  ts: number;
}

export interface SyncSource {
  collect(): Map<string, LiveItem>;
  /** Key prefixes whose file was missing or unreadable at startup: absent ≠ deleted there. */
  lost(): string[];
  /** Full lists drop their oldest entries: is an entry from `ts` just off the end? */
  trimmed(key: string, ts: number): boolean;
  /** Write remote changes into the app's stores (and flush them: see `merge`). */
  apply(changes: SyncRecord[]): void;
}

interface Entry {
  m: number; // changed at
  h: string; // hash of the live value
  s: number; // journal sequence number of the change
  t?: number; // the item's own date (history)
  d?: true;
  v?: unknown; // only kinds the journal stores itself
}

export interface Journal {
  epoch: string;
  seq: number;
  entries: Record<string, Entry>;
  /** Profiles removed on this device: that stays a local decision, so they're left alone. */
  ignored: string[];
}

export interface Persist<T> {
  get(): T;
  set(next: T): void;
  flush(): void;
}

export const newJournal = (): Journal => ({ epoch: randomUUID(), seq: 0, entries: {}, ignored: [] });

const TOMBSTONE_MS = 180 * 86_400_000;
const KEY = /^(pf|bm|hi|se|sr|pn|tb|sd)\/[\w./-]{1,160}$/;
const STORED = /^(tb|sd)\//;
const hashOf = (v: unknown): string => hashId(JSON.stringify(v) ?? '');

/** The profile a key belongs to, if any. */
export function profileOf(key: string): string | null {
  const m = /^(?:bm|hi)\/([^/]+)\//.exec(key) ?? /^pf\/([^/]+)$/.exec(key);
  return m ? m[1] : null;
}

export class SyncEngine {
  constructor(
    private store: Persist<Journal>,
    private source: SyncSource,
    private clock: () => number = Date.now,
  ) {
    const j = store.get();
    // A damaged journal can't tell what was deleted: start a new one (phones resend everything).
    if (!j || typeof j.epoch !== 'string' || !j.entries || !Array.isArray(j.ignored)) store.set(newJournal());
    this.recoverLost();
  }

  private get j(): Journal {
    return this.store.get();
  }

  get epoch(): string {
    return this.j.epoch;
  }
  get seq(): number {
    return this.j.seq;
  }

  /** A store that failed to load must not look like "the user deleted everything". */
  private recoverLost(): void {
    const lost = this.source.lost();
    if (!lost.length) return;
    const live = this.source.collect();
    let dropped = false;
    for (const k of Object.keys(this.j.entries)) {
      if (this.j.entries[k].d || live.has(k) || !lost.some((p) => k.startsWith(p))) continue;
      delete this.j.entries[k];
      dropped = true;
    }
    if (dropped) this.j.epoch = randomUUID(); // phones send their copies again
    this.save();
  }

  private save(): void {
    this.store.set(this.j);
  }

  /** Bring the journal up to date with the live data. */
  refresh(): Map<string, LiveItem> {
    const j = this.j;
    const now = this.clock();
    const live = this.source.collect();
    let changed = false;

    for (const [k, item] of live) {
      const pid = profileOf(k);
      if (pid && j.ignored.includes(pid)) j.ignored = j.ignored.filter((x) => x !== pid);
      const h = hashOf(item.v);
      const e = j.entries[k];
      if (e && !e.d && e.h === h) continue;
      const t = k.startsWith('hi/') ? { t: item.ts } : {};
      j.entries[k] = { m: e ? Math.max(now, e.m + 1) : Math.min(item.ts, now), h, s: ++j.seq, ...t };
      changed = true;
    }

    for (const [k, e] of Object.entries(j.entries)) {
      if (e.d) {
        if (now - e.m > TOMBSTONE_MS) {
          delete j.entries[k];
          changed = true;
        }
        continue;
      }
      if (STORED.test(k) || live.has(k)) continue;
      changed = true;
      const pid = profileOf(k);
      if (pid && !live.has(`pf/${pid}`)) {
        if (!j.ignored.includes(pid)) j.ignored.push(pid);
        delete j.entries[k];
      } else if (this.source.trimmed(k, e.t ?? e.m)) {
        delete j.entries[k];
      } else {
        j.entries[k] = { m: Math.max(now, e.m + 1), h: '', s: ++j.seq, d: true };
      }
    }
    if (changed) this.save();
    return live;
  }

  /** Set (or with undefined, delete) an item the journal itself stores. */
  put(k: string, v: unknown): void {
    const j = this.j;
    const e = j.entries[k];
    const now = this.clock();
    if (v === undefined) {
      if (!e || e.d) return;
      j.entries[k] = { m: Math.max(now, e.m + 1), h: '', s: ++j.seq, d: true };
    } else {
      const h = hashOf(v);
      if (e && !e.d && e.h === h) return;
      j.entries[k] = { m: e ? Math.max(now, e.m + 1) : now, h, s: ++j.seq, v };
    }
    this.save();
  }

  /** Items of a kind the journal stores (tb, sd). */
  stored<T>(prefix: string): [string, T][] {
    return Object.entries(this.j.entries)
      .filter(([k, e]) => k.startsWith(prefix) && !e.d)
      .map(([k, e]) => [k, e.v as T]);
  }

  /**
   * Merge a phone's changes, then answer with everything that changed since it last synced.
   * `visible` hides records that aren't for this phone.
   */
  exchange(incoming: SyncRecord[], since: number, visible: (k: string, v: unknown) => boolean): { recs: SyncRecord[]; seq: number } {
    this.refresh();
    const accepted = new Set<string>();
    const rejected = new Set<string>();
    const changes: SyncRecord[] = [];
    const j = this.j;
    const now = this.clock();

    // Profiles first: bookmarks and history need theirs to exist.
    const order = [...incoming].sort((a, b) => Number(String(b?.k).startsWith('pf/')) - Number(String(a?.k).startsWith('pf/')));
    for (const r of order) {
      if (!r || typeof r.k !== 'string' || !KEY.test(r.k) || !Number.isFinite(r.m)) continue;
      const pid = profileOf(r.k);
      if (pid && j.ignored.includes(pid)) continue;
      if (r.d && r.k.startsWith('pf/')) continue; // removing a profile never travels
      const m = Math.min(r.m, now + 60_000); // a wrong clock can't win forever
      const e = j.entries[r.k];
      if (e && e.m >= m) {
        rejected.add(r.k);
        continue;
      }
      if (!r.d && (r.v === undefined || r.v === null)) continue;
      j.entries[r.k] = r.d
        ? { m, h: '', s: ++j.seq, d: true }
        : { m, h: hashOf(r.v), s: ++j.seq, ...(STORED.test(r.k) ? { v: r.v } : {}) };
      accepted.add(r.k);
      if (!STORED.test(r.k)) changes.push(r);
    }

    if (changes.length) this.source.apply(changes);
    // The app may have tidied (or refused) a value: remember what it really holds now.
    const live = this.source.collect();
    for (const r of changes) {
      if (r.d) continue;
      const item = live.get(r.k);
      if (!item) delete j.entries[r.k];
      else {
        j.entries[r.k].h = hashOf(item.v);
        if (r.k.startsWith('hi/')) j.entries[r.k].t = item.ts;
      }
    }
    if (accepted.size) {
      this.save();
      // Stores were flushed by apply(); a journal that's behind them is harmless, ahead is not.
      this.store.flush();
    }

    const recs: SyncRecord[] = [];
    for (const [k, e] of Object.entries(j.entries)) {
      if (accepted.has(k) || (e.s <= since && !rejected.has(k))) continue;
      if (e.d) {
        recs.push({ k, m: e.m, d: true });
        continue;
      }
      const v = STORED.test(k) ? e.v : live.get(k)?.v;
      if (v !== undefined && visible(k, v)) recs.push({ k, m: e.m, v });
    }
    return { recs, seq: j.seq };
  }
}
