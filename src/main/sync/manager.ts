import { hostname } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { JsonStore } from '../store';
import type { Library } from '../library';
import type { Sessions } from '../sessions';
import type { SearchSettings } from '../search';
import type { Profiles } from '../profiles';
import type { WebPanels } from '../panels';
import { DEFAULT_SEARCH } from '../search';
import { HISTORY_CAP } from '../library';
import { DEFAULT_PANELS } from '../panels';
import { DEFAULT_PROFILE, PROFILE_COLORS } from '../profiles';
import { Event, type Bookmark, type HistoryEntry, type Profile, type SavedSession, type SearchConfig, type SessionTab, type WebPanel } from '../../shared/ipc-contract';
import { PAIRING_MS, SYNC_PORT, type DeviceTabs, type SentTab, type SyncDeviceInfo, type SyncRecord, type SyncRequest, type SyncResponse, type SyncState } from '../../shared/sync';
import { hashId, keyId, newKey } from './crypto';
import { SyncEngine, newJournal, type Journal, type LiveItem, type SyncSource } from './engine';
import { SyncServer, lanAddresses } from './server';

interface PairedDevice extends SyncDeviceInfo {
  key: string; // base64
  lastSync: number;
}

interface SyncConfig {
  enabled: boolean;
  id: string;
  port: number;
  devices: PairedDevice[];
}

export interface SyncDeps {
  emit(channel: string, payload: unknown): void;
  profiles: Profiles;
  sessions: Sessions;
  search: SearchSettings;
  panels: WebPanels;
  library(profileId: string): Library;
  /** Normal (never private) tabs open now, every window. */
  openTabs(): SessionTab[];
  /** The profile list changed because of a phone. */
  profilesChanged(): void;
  /** Pages a phone sent here. */
  openSent(tabs: SentTab[], from: string): void;
}

const REFRESH_MS = 30_000;
const web = (url: unknown): url is string => typeof url === 'string' && url.length < 8192 && /^https?:\/\//i.test(url);
const text = (s: unknown, max = 500): string => (typeof s === 'string' ? s.slice(0, max) : '');
const time = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : Date.now());

export const bookmarkKey = (profileId: string, url: string): string => `bm/${profileId}/${hashId(url)}`;
export const historyKey = (profileId: string, h: { ts: number; url: string }): string => `hi/${profileId}/${hashId(`${h.ts}|${h.url}`)}`;

/** Icons can be 64 KB each and every device fetches its own: they stay out of sync. */
const syncTab = (t: SessionTab): SessionTab => ({
  url: t.url,
  title: t.title,
  ...(t.profileId && t.profileId !== DEFAULT_PROFILE ? { profileId: t.profileId } : {}),
  ...(t.pinned ? { pinned: true } : {}),
  ...(t.group ? { group: { id: t.group.id, name: t.group.name, color: t.group.color, collapsed: t.group.collapsed } } : {}),
});

/** Bro's stores, seen as sync records. */
class AppSource implements SyncSource {
  constructor(private d: SyncDeps) {}

  collect(): Map<string, LiveItem> {
    const out = new Map<string, LiveItem>();
    for (const p of this.d.profiles.list()) {
      const builtIn = p.id === DEFAULT_PROFILE && p.name === 'Personal' && p.color === PROFILE_COLORS[0];
      out.set(`pf/${p.id}`, { v: { id: p.id, name: p.name, color: p.color }, ts: builtIn ? 0 : 1 });
      const lib = this.d.library(p.id);
      for (const b of lib.getBookmarks()) out.set(bookmarkKey(p.id, b.url), { v: { url: b.url, title: b.title, ts: b.ts }, ts: b.ts });
      for (const h of lib.getHistory()) out.set(historyKey(p.id, h), { v: { url: h.url, title: h.title, ts: h.ts }, ts: h.ts });
    }
    for (const s of this.d.sessions.list()) out.set(`se/${s.id}`, { v: { id: s.id, name: s.name, ts: s.ts, tabs: s.tabs.map(syncTab) }, ts: s.ts });
    const search = this.d.search.get();
    out.set('sr/search', { v: search, ts: JSON.stringify(search) === JSON.stringify(DEFAULT_SEARCH) ? 0 : 1 });
    const panels = this.d.panels.list();
    out.set('pn/panels', { v: panels, ts: JSON.stringify(panels) === JSON.stringify(DEFAULT_PANELS) ? 0 : 1 });
    return out;
  }

  lost(): string[] {
    const out: string[] = [];
    if (this.d.profiles.fresh) out.push('pf/');
    if (this.d.sessions.fresh) out.push('se/');
    for (const p of this.d.profiles.list()) {
      const f = this.d.library(p.id).fresh;
      if (f.bookmarks) out.push(`bm/${p.id}/`);
      if (f.history) out.push(`hi/${p.id}/`);
    }
    return out;
  }

  trimmed(key: string, ts: number): boolean {
    const m = /^hi\/([^/]+)\//.exec(key);
    if (!m) return false;
    const list = this.d.library(m[1]).getHistory();
    return list.length >= HISTORY_CAP && ts <= list[list.length - 1].ts;
  }

  apply(changes: SyncRecord[]): void {
    const { profiles, sessions, search, panels } = this.d;
    const values = (prefix: string) => changes.filter((c) => c.k.startsWith(prefix));

    const pf = values('pf/').filter((c) => !c.d);
    for (const c of pf) {
      const p = c.v as Partial<Profile>;
      if (typeof p.id === 'string' && /^[\w-]{1,40}$/.test(p.id) && `pf/${p.id}` === c.k) profiles.upsert(p.id, text(p.name, 40), text(p.color, 9));
    }
    if (pf.length) {
      profiles.flush();
      this.d.profilesChanged();
    }

    for (const p of profiles.list()) {
      const bm = values(`bm/${p.id}/`);
      const hi = values(`hi/${p.id}/`);
      const lib = this.d.library(p.id);
      if (bm.length) {
        const map = new Map(lib.getBookmarks().map((b) => [bookmarkKey(p.id, b.url), b]));
        for (const c of bm) {
          const b = c.v as Partial<Bookmark> | undefined;
          if (c.d) map.delete(c.k);
          else if (b && web(b.url) && bookmarkKey(p.id, b.url) === c.k) map.set(c.k, { url: b.url, title: text(b.title) || b.url, ts: time(b.ts) });
        }
        lib.replaceBookmarks([...map.values()]);
      }
      if (hi.length) {
        const map = new Map(lib.getHistory().map((h) => [historyKey(p.id, h), h]));
        for (const c of hi) {
          const h = c.v as Partial<HistoryEntry> | undefined;
          if (c.d) map.delete(c.k);
          else if (h && web(h.url) && typeof h.ts === 'number' && historyKey(p.id, { url: h.url, ts: h.ts }) === c.k) {
            map.set(c.k, { url: h.url, title: text(h.title) || h.url, ts: h.ts });
          }
        }
        lib.replaceHistory([...map.values()]);
      }
      if (bm.length || hi.length) lib.flush();
    }

    const se = values('se/');
    if (se.length) {
      const map = new Map(sessions.list().map((s) => [`se/${s.id}`, s]));
      for (const c of se) {
        const s = c.v as Partial<SavedSession> | undefined;
        if (c.d) map.delete(c.k);
        else if (s && typeof s.id === 'string' && `se/${s.id}` === c.k && Array.isArray(s.tabs)) {
          const icons = new Map(map.get(c.k)?.tabs.map((t) => [t.url, t.favicon]));
          const tabs = s.tabs.filter((t) => t && web(t.url)).map((t) => ({ ...syncTab({ ...t, title: text(t.title) }), favicon: icons.get(t.url) }));
          map.set(c.k, { id: s.id, name: text(s.name, 200) || 'Untitled session', ts: time(s.ts), tabs });
        }
      }
      sessions.replaceSaved([...map.values()]);
      sessions.flush();
    }

    const sr = changes.find((c) => c.k === 'sr/search' && !c.d)?.v as SearchConfig | undefined;
    if (sr && Array.isArray(sr.engines)) {
      search.set(sr);
      search.flush();
    }
    const pn = changes.find((c) => c.k === 'pn/panels' && !c.d)?.v as WebPanel[] | undefined;
    if (Array.isArray(pn)) {
      panels.replaceList(pn.filter((p) => p && typeof p.id === 'string' && web(p.url)).map((p) => ({ id: p.id.slice(0, 64), url: p.url, title: text(p.title, 40) || p.url })));
    }
  }
}

/** Sync with the Bro Android app over the local network. Off until the user turns it on. */
export class SyncManager {
  private readonly cfg: JsonStore<SyncConfig>;
  private readonly journal: JsonStore<Journal>;
  private engine: SyncEngine | null = null;
  private readonly server = new SyncServer({ keyFor: (id) => this.keyFor(id), handle: (id, req) => this.handle(id, req) });
  private running = false;
  private error: string | undefined;
  private pairing: { key: Buffer; expires: number; timer: NodeJS.Timeout } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private tabsSeen = '';
  private lastEmit = '';
  private lastRemote = '';

  constructor(private d: SyncDeps) {
    this.cfg = new JsonStore<SyncConfig>('sync', { enabled: false, id: randomUUID(), port: SYNC_PORT, devices: [] });
    this.journal = new JsonStore<Journal>('sync-journal', newJournal());
  }

  init(): void {
    if (this.cfg.get().enabled) void this.start();
  }

  private get name(): string {
    return hostname().replace(/\.local$/, '') || 'Bro desktop';
  }

  private get self(): SyncDeviceInfo {
    return { id: this.cfg.get().id, name: this.name, platform: process.platform };
  }

  // --- Switch on / off ------------------------------------------------------

  setEnabled(on: boolean): void {
    if (on === this.cfg.get().enabled) return;
    this.cfg.update((c) => ({ ...c, enabled: on }));
    this.cfg.flush();
    if (on) void this.start();
    else this.stop();
    this.changed();
  }

  private async start(): Promise<void> {
    this.error = undefined;
    try {
      this.engine ??= new SyncEngine(this.journal, new AppSource(this.d));
      const port = await this.server.start(this.cfg.get().port || SYNC_PORT);
      if (!this.cfg.get().enabled) return this.server.stop(); // switched off meanwhile
      if (port !== this.cfg.get().port) this.cfg.update((c) => ({ ...c, port }));
      this.running = true;
      if (this.timer) clearInterval(this.timer);
      // Deletions are dated when they're noticed, so look regularly, not only when a phone asks.
      this.timer = setInterval(() => this.refresh(), REFRESH_MS);
      this.refresh();
    } catch (e) {
      this.running = false;
      this.error = e instanceof Error ? e.message : String(e);
      console.error('[sync] could not start', e);
    }
    this.changed();
  }

  private stop(): void {
    this.server.stop();
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.endPairing();
  }

  private refresh(): void {
    if (!this.engine || !this.cfg.get().devices.length) return;
    this.publishTabs();
    this.engine.refresh();
  }

  private publishTabs(): void {
    const tabs = this.d.openTabs().filter((t) => web(t.url)).slice(0, 200).map((t) => ({ url: t.url, title: text(t.title) }));
    const seen = JSON.stringify(tabs);
    if (seen === this.tabsSeen) return;
    this.tabsSeen = seen;
    const v: DeviceTabs = { ...this.self, ts: Date.now(), tabs };
    this.engine?.put(`tb/${this.self.id}`, v);
  }

  // --- Pairing --------------------------------------------------------------

  /** Show a new code: whoever scans it within five minutes is paired. */
  startPairing(): void {
    this.endPairing();
    const key = newKey();
    this.pairing = { key, expires: Date.now() + PAIRING_MS, timer: setTimeout(() => this.endPairing(true), PAIRING_MS) };
    this.changed();
  }

  endPairing(emit = false): void {
    if (this.pairing) clearTimeout(this.pairing.timer);
    this.pairing = null;
    if (emit) this.changed();
  }

  private link(key: Buffer): string {
    const q = new URLSearchParams({
      v: '1',
      h: lanAddresses().join(','),
      p: String(this.server.port),
      k: key.toString('base64url'),
      i: this.self.id,
      n: this.name.slice(0, 60),
    });
    return `bro://pair?${q.toString()}`;
  }

  removeDevice(id: string): void {
    this.cfg.update((c) => ({ ...c, devices: c.devices.filter((x) => x.id !== id) }));
    this.cfg.flush(); // its key must be gone now, not at the next save
    this.engine?.put(`tb/${id}`, undefined);
    this.changed();
  }

  // --- Requests from phones --------------------------------------------------

  private keyFor(id: string): Buffer | undefined {
    const p = this.pairing;
    if (p && p.expires > Date.now() && keyId(p.key) === id) return p.key;
    const dev = this.deviceByKey(id);
    return dev && Buffer.from(dev.key, 'base64');
  }

  private deviceByKey(id: string): PairedDevice | undefined {
    return this.cfg.get().devices.find((x) => keyId(Buffer.from(x.key, 'base64')) === id);
  }

  private handle(id: string, req: SyncRequest): SyncResponse | { v: 1; bye: true } {
    const engine = this.engine!;
    let dev = this.deviceByKey(id);
    if (req.bye) {
      if (dev) this.removeDevice(dev.id);
      return { v: 1, bye: true };
    }
    if (!dev) {
      const devId = String(req.dev.id);
      if (!/^[\w-]{8,64}$/.test(devId) || devId === this.self.id) throw new Error('bad device id');
      dev = { id: devId, name: text(req.dev.name, 60) || 'Phone', platform: text(req.dev.platform, 20), key: this.pairing!.key.toString('base64'), lastSync: 0 };
      const added = dev;
      this.cfg.update((c) => ({ ...c, devices: [...c.devices.filter((x) => x.id !== devId), added] }));
      this.cfg.flush();
      this.endPairing();
    }
    const phone = dev;
    this.publishTabs();
    const base = { v: 1 as const, srv: this.self, epoch: engine.epoch, now: Date.now() };
    if (req.epoch !== engine.epoch) return { ...base, seq: 0, reset: true, recs: [] };

    // A phone may only publish its own tabs and sign its own messages.
    const recs = req.recs.filter((r) => {
      const k = String(r?.k);
      if (k.startsWith('tb/')) return k === `tb/${phone.id}`;
      if (k.startsWith('sd/')) return r.d || (r.v as SentTab)?.from === phone.id;
      return true;
    });
    const mine = `tb/${phone.id}`;
    const { recs: back, seq } = engine.exchange(recs, Number(req.since) || 0, (k, v) =>
      k.startsWith('sd/') ? (v as SentTab).to === phone.id : k !== mine,
    );
    this.cfg.update((c) => ({ ...c, devices: c.devices.map((x) => (x.id === phone.id ? { ...x, name: text(req.dev.name, 60) || x.name, lastSync: Date.now() } : x)) }));
    this.receiveSent(phone.name);
    this.changed();
    return { ...base, seq, recs: back };
  }

  private receiveSent(from: string): void {
    const mine = this.engine!.stored<SentTab>('sd/').filter(([, v]) => v?.to === this.self.id);
    if (!mine.length) return;
    for (const [k] of mine) this.engine!.put(k, undefined);
    const ok = mine.map(([, v]) => v).filter((v) => web(v.url));
    if (ok.length) this.d.openSent(ok, from);
  }

  // --- For the UI -------------------------------------------------------------

  sendTab(deviceId: string, url: string, title: string): boolean {
    if (!this.engine || !web(url) || !this.cfg.get().devices.some((x) => x.id === deviceId)) return false;
    const v: SentTab = { to: deviceId, from: this.self.id, url, title: text(title), ts: Date.now() };
    this.engine.put(`sd/${randomBytes(12).toString('hex')}`, v);
    return true;
  }

  devices(): SyncDeviceInfo[] {
    return this.cfg.get().enabled ? this.cfg.get().devices.map(({ id, name, platform }) => ({ id, name, platform })) : [];
  }

  remoteTabs(): DeviceTabs[] {
    if (!this.engine || !this.cfg.get().enabled) return [];
    const known = new Set(this.cfg.get().devices.map((x) => x.id));
    return this.engine
      .stored<DeviceTabs>('tb/')
      .filter(([k, v]) => known.has(k.slice(3)) && Array.isArray(v?.tabs))
      .map(([k, v]) => ({ id: k.slice(3), name: text(v.name, 60), platform: text(v.platform, 20), ts: time(v.ts), tabs: v.tabs.filter((t) => web(t?.url)).map((t) => ({ url: t.url, title: text(t.title) })) }))
      .sort((a, b) => b.ts - a.ts);
  }

  state(): SyncState {
    const c = this.cfg.get();
    const p = this.pairing;
    return {
      enabled: c.enabled,
      running: this.running,
      error: this.error,
      name: this.name,
      addresses: this.running ? lanAddresses() : [],
      port: this.server.port,
      devices: c.devices.map(({ id, name, platform, lastSync }) => ({ id, name, platform, lastSync })),
      pairing: p && this.running ? { link: this.link(p.key), expires: p.expires } : null,
    };
  }

  private changed(): void {
    const s = this.state();
    const seen = JSON.stringify(s);
    if (seen !== this.lastEmit) {
      this.lastEmit = seen;
      this.d.emit(Event.SyncChanged, s);
    }
    const tabs = this.remoteTabs();
    const remote = JSON.stringify(tabs);
    if (remote !== this.lastRemote) {
      this.lastRemote = remote;
      this.d.emit(Event.RemoteTabsChanged, tabs);
    }
  }

  dispose(): void {
    if (this.running) this.refresh();
    this.stop();
    this.cfg.flush();
    this.journal.flush();
  }
}
