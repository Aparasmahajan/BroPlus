import { randomUUID } from 'node:crypto';
import { WebContentsView, shell, type BrowserWindow, type Session, type WebContents } from 'electron';
import { JsonStore } from './store';
import { type PanelsState, type WebPanel } from '../shared/ipc-contract';

/**
 * Sidebar web panels (Opera / Vivaldi): sites docked at the right edge — chat,
 * AI, music — that open beside whatever tab you're on. A panel's page keeps
 * running after it's closed (messages keep arriving), and links in it open as
 * normal tabs.
 */

export const DEFAULT_PANELS: WebPanel[] = [
  { id: 'whatsapp', url: 'https://web.whatsapp.com/', title: 'WhatsApp' },
  { id: 'telegram', url: 'https://web.telegram.org/a/', title: 'Telegram' },
  { id: 'chatgpt', url: 'https://chatgpt.com/', title: 'ChatGPT' },
  { id: 'claude', url: 'https://claude.ai/', title: 'Claude' },
];

export interface PanelHost {
  /** The window in use: opening a panel there moves the panel pages into it. */
  win(): BrowserWindow;
  /** Session panels browse in (the default profile's: same logins as your tabs). */
  session(): Session;
  /** Each panel's webContents (keyboard shortcuts, right-click menu). */
  onWebContents(wc: WebContents): void;
  openTab(url: string): void;
  /** Open/close changed the space left for tabs, or the list changed: lay out + tell each window. */
  changed(): void;
}

export class WebPanels {
  private readonly store = new JsonStore<WebPanel[]>('panels', DEFAULT_PANELS);
  private readonly views = new Map<string, WebContentsView>();
  private openId: string | null = null;
  /**
   * The window the panel pages live in. There's one set of pages for all windows (a chat
   * stays signed in and keeps running), so they move to whichever window opens a panel.
   */
  private parent: BrowserWindow | null = null;

  constructor(private host: PanelHost) {}

  list(): WebPanel[] {
    return this.store.get();
  }

  /** What `win`'s rail shows (a panel open in another window isn't open here). */
  state(win?: BrowserWindow): PanelsState {
    return { panels: this.list(), open: win && win !== this.parent ? null : this.openId };
  }

  isOpenIn(win: BrowserWindow): boolean {
    return this.openId != null && this.parent === win;
  }

  /** Bring the panel pages into `win` (taking them out of the window they were in). */
  private moveTo(win: BrowserWindow): void {
    if (this.parent === win) return;
    const old = this.parent;
    this.parent = win;
    this.openId = null; // a panel open in the other window closes there
    for (const v of this.views.values()) {
      try { old?.contentView.removeChildView(v); } catch { /* gone */ }
      win.contentView.addChildView(v);
      v.setVisible(false);
    }
  }

  /** `win` is closing: take the panel pages out first so they survive it. */
  release(win: BrowserWindow): void {
    if (this.parent !== win) return;
    for (const v of this.views.values()) {
      try { win.contentView.removeChildView(v); } catch { /* gone */ }
    }
    this.parent = null;
    this.openId = null;
  }

  toggle(id: string): void {
    if (!this.list().some((p) => p.id === id)) return;
    const win = this.host.win();
    this.moveTo(win);
    this.openId = this.openId === id ? null : id;
    if (this.openId) this.viewFor(this.openId);
    this.changed();
    if (this.openId) this.views.get(this.openId)?.webContents.focus();
  }

  close(): void {
    if (!this.openId) return;
    this.openId = null;
    this.changed();
  }

  /** Dock a site (the active tab's) as a new panel; opens it. */
  add(url: string, title: string): void {
    if (!/^https?:/i.test(url)) return;
    const existing = this.list().find((p) => sameSite(p.url, url));
    if (existing) return this.toggle(existing.id);
    const panel: WebPanel = { id: randomUUID(), url, title: title.trim().slice(0, 40) || new URL(url).hostname };
    this.store.update((list) => [...list, panel]);
    this.moveTo(this.host.win());
    this.openId = panel.id;
    this.viewFor(panel.id);
    this.changed();
  }

  remove(id: string): void {
    this.store.update((list) => list.filter((p) => p.id !== id));
    const v = this.views.get(id);
    if (v) {
      this.views.delete(id);
      try { this.parent?.contentView.removeChildView(v); } catch { /* gone */ }
      try { v.webContents.close(); } catch { /* gone */ }
    }
    if (this.openId === id) this.openId = null;
    this.changed();
  }

  /** The list as sync merged it: pages of panels that are gone (or point elsewhere now) close. */
  replaceList(list: WebPanel[]): void {
    for (const old of this.list()) {
      if (!list.some((p) => p.id === old.id && p.url === old.url)) this.remove(old.id);
    }
    this.store.set(list);
    this.store.flush();
    this.changed();
  }

  /** Move a panel up (-1) or down (+1) in the rail. */
  shift(id: string, dir: -1 | 1): void {
    this.store.update((list) => {
      const i = list.findIndex((p) => p.id === id);
      const j = i + dir;
      if (i === -1 || j < 0 || j >= list.length) return list;
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    this.changed();
  }

  reload(id: string): void {
    this.views.get(id)?.webContents.reload();
  }

  /** Back to the panel's home page (e.g. after following a link inside it). */
  home(id: string): void {
    const p = this.list().find((x) => x.id === id);
    if (p) void this.views.get(id)?.webContents.loadURL(p.url).catch(() => {});
  }

  /** Place the open panel (or hide them all) in `win`. Called by Browser.layout(). */
  layout(win: BrowserWindow, bounds: { x: number; y: number; width: number; height: number } | null): void {
    if (win !== this.parent) return;
    for (const [id, v] of this.views) {
      const show = !!bounds && id === this.openId;
      v.setVisible(show);
      if (show) {
        win.contentView.addChildView(v); // above the tabs
        v.setBounds(bounds!);
      }
    }
  }

  dispose(): void {
    for (const v of this.views.values()) {
      try { v.webContents.close(); } catch { /* gone */ }
    }
    this.views.clear();
    this.store.flush();
  }

  private viewFor(id: string): WebContentsView {
    let v = this.views.get(id);
    if (v) return v;
    const p = this.list().find((x) => x.id === id)!;
    v = new WebContentsView({
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, session: this.host.session() },
    });
    const wc = v.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) this.host.openTab(url);
      else void shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    this.host.onWebContents(wc);
    void wc.loadURL(p.url).catch(() => {});
    this.views.set(id, v);
    this.parent ??= this.host.win();
    this.parent.contentView.addChildView(v);
    v.setVisible(false);
    return v;
  }

  /** Lay out every window and tell each what its rail shows. */
  changed(): void {
    this.host.changed();
  }
}

function sameSite(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}
