import { WebContentsView, type BrowserWindow, type ContextMenuParams, type NavigationEntry, type Session, type WebContents, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Event,
  type FindPayload,
  type SearchConfig,
  type SessionTab,
  type TabGroupInfo,
  type TabState,
  GROUP_COLORS,
} from '../shared/ipc-contract';
import { DEFAULT_SEARCH } from './search';

const START_PAGE = join(__dirname, '../ui/start.html');
// pathToFileURL handles Windows drive letters → file:///C:/... correctly.
const START_URL = pathToFileURL(START_PAGE).href;
/** The start page shows a "you're private" notice when it sees this. */
const PRIVATE_START_URL = `${START_URL}?private=1`;

const CLOSED_CAP = 25; // how many closed tabs Ctrl/Cmd+Shift+T can bring back
// Chrome's zoom ladder.
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where tabs get their sessions from (Browser wires ad blocking, downloads, extensions per session). */
export interface TabSessions {
  forProfile(profileId: string): Session;
  partition(profileId: string): string;
  validProfile(id: string | undefined): string;
  readonly privateSession: Session;
  readonly privatePartition: string;
}

/** What a right-click needs to know about the tab it happened in. */
export interface TabContext {
  tabId: number;
  private: boolean;
  profileId: string;
}

/** Tab ids are unique across every window, so a tab keeps its id when it moves to another one. */
let nextTabId = 1;

export interface Tab {
  id: number;
  /** Profile the tab belongs to (meaningless for private tabs). */
  profileId: string;
  view: WebContentsView;
  favicon?: string;
  /** Lives in the in-memory private session: no history, no extensions, not saved. */
  private: boolean;
  /** Restored but not loaded yet — loads on first activation (keeps startup fast). */
  sleeping?: SessionTab;
  /**
   * Shows Bro's own Library page with the privileged bridge. It only ever shows that
   * page: going anywhere else swaps in a normal tab, and extensions never see it.
   */
  internal: boolean;
  /** Kept at the left, small, survives "Close other tabs". */
  pinned: boolean;
  /** Tab group it belongs to (see TabManager.groups). */
  groupId?: string;
  /** When it last stopped being the active tab — auto-sleep goes by this. */
  lastActive: number;
  /** Put to sleep while open: its back/forward list, restored when it wakes. */
  history?: { entries: NavigationEntry[]; index: number };
  /** Reader-view pages this tab showed (data: URL → the article's own URL). */
  readerOf: Map<string, string>;
  /** Removes the listeners this window's TabManager put on the page (the tab is moving windows). */
  unwire?: () => void;
}

/** Split view: two tabs shown side by side while either is active. */
interface Split {
  left: number;
  right: number;
  ratio: number; // share of the width the left pane gets
}

const SPLIT_GAP = 6; // px between the panes (the chrome UI draws a drag handle there)

/** A closed tab, remembered for Ctrl/Cmd+Shift+T. */
type ClosedTab = SessionTab & { private: boolean; profileId: string; index: number };

const isStartUrl = (url: string) => url.startsWith('file://') && url.includes('start.html');

/** Bro's Library (Downloads, Offline, History…) as a page in a tab, like chrome://downloads. */
const LIBRARY_URL = pathToFileURL(join(__dirname, '../ui/library.html')).href;
const LIBRARY_VIEWS = ['downloads', 'offline', 'history', 'bookmarks', 'sessions', 'devices'];
const isLibraryUrl = (url: string) => url.startsWith(LIBRARY_URL);
export const libraryAddress = (view: string) => `bro://${view}`;
/** What the address bar shows: bro://offline instead of a long file:// path. */
function displayUrl(url: string): string {
  if (!isLibraryUrl(url)) return url;
  const view = url.split('#')[1] ?? '';
  return libraryAddress(LIBRARY_VIEWS.includes(view) ? view : 'downloads');
}

const faviconCache = new Map<string, string>();

/**
 * A favicon as a data: URL, fetched through the tab's own session (a private tab's icon
 * never touches the normal profile). The chrome UI only shows data: images.
 */
async function faviconData(ses: Session, url: string | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  if (url.startsWith('data:image/')) return url.length < 64_000 ? url : undefined;
  if (!/^https?:/i.test(url)) return undefined;
  const hit = faviconCache.get(url);
  if (hit) return hit;
  try {
    const res = await ses.fetch(url, { cache: 'force-cache' });
    const type = res.headers.get('content-type')?.split(';')[0].trim() ?? '';
    if (!res.ok || !type.startsWith('image/')) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 48_000) return undefined; // it's saved with the session
    const data = `data:${type};base64,${buf.toString('base64')}`;
    if (faviconCache.size > 500) faviconCache.clear();
    faviconCache.set(url, data);
    return data;
  } catch {
    return undefined;
  }
}

/**
 * Turn whatever the user typed into a navigable URL. "yt lofi" (or "!yt lofi")
 * runs the "yt" site search; plain words go to the default engine.
 */
export function resolveInput(raw: string, search: SearchConfig = DEFAULT_SEARCH): string {
  const input = raw.trim();
  if (!input) return START_URL;
  const page = /^bro:\/\/([a-z]+)\/?$/i.exec(input);
  if (page && LIBRARY_VIEWS.includes(page[1].toLowerCase())) return `${LIBRARY_URL}?tab=1#${page[1].toLowerCase()}`;
  // Extension pages (options, popups opened as tabs) too: "options.html" has a dot, so without this
  // they'd fall through to the domain guess below and become https://chrome-extension//<id>/….
  if (/^(https?|file|about|view-source|chrome|chrome-extension|magnet):/i.test(input)) return input;

  const fill = (tpl: string, q: string) => tpl.replace(/%s/g, encodeURIComponent(q));
  const kw = /^!?(\S+)\s+(.+)$/.exec(input);
  const engine = kw && search.engines.find((e) => e.keyword.toLowerCase() === kw[1].toLowerCase());
  if (kw && engine) return fill(engine.url, kw[2]);

  // Looks like a host/domain (has a dot, no spaces) or localhost → treat as URL.
  const looksLikeUrl = /^[^\s]+\.[^\s]+$/.test(input) || /^localhost(:\d+)?/.test(input);
  if (looksLikeUrl) return `https://${input}`;
  const def =
    search.engines.find((e) => e.keyword === search.defaultKeyword) ?? DEFAULT_SEARCH.engines[0];
  return fill(def.url, input);
}

/**
 * Creates, destroys and lays out browser tabs. Each tab is a fully isolated
 * Chromium WebContentsView (same process-isolation model as a Chrome tab).
 * Web content gets NO privileged preload — only the trusted chrome/settings
 * views do.
 */
export class TabManager {
  private tabs: Tab[] = [];
  private activeId = -1;
  private closed: ClosedTab[] = [];
  private findTabId = -1;
  private creating = false;
  /** The window is closing: its tabs are being torn down, don't replace them. */
  private windowClosing = false;
  /** Tab groups by id; a group disappears with its last tab. */
  private groups = new Map<string, TabGroupInfo>();
  private split: Split | null = null;
  /** Divider position last reported to the chrome UI (null = no split on screen). */
  private splitX: number | null = null;

  /** Lifecycle hooks so the extension system can track tabs. Set by Browser. */
  hooks: {
    onCreated?: (wc: WebContents, profileId: string) => void;
    onActivated?: (wc: WebContents, profileId: string) => void;
    onRemoved?: (wc: WebContents, profileId: string) => void;
  } = {};
  /** Right-click inside a tab. Set by Browser. */
  onContextMenu: (wc: WebContents, params: ContextMenuParams, ctx: TabContext) => void = () => {};
  /** Current omnibox search config. Set by Browser. */
  search: () => SearchConfig = () => DEFAULT_SEARCH;
  /** Every new tab's webContents (shortcut routing). Set by Browser. */
  onWebContents: (wc: WebContents) => void = () => {};
  /** After any tab-list change (session autosave). Set by Browser. */
  onChanged: () => void = () => {};
  /** Has a video been seen on this tab's page? Set by Browser. */
  hasVideo: (wc: WebContents) => boolean = () => false;
  /** Preload with the `window.bro` bridge, for Library tabs. Set by Browser. */
  bridgePreload = '';
  /** A magnet: link was clicked or typed (`wc` = the tab it came from). Set by Browser. */
  onMagnet: (url: string, wc?: WebContents) => void = () => {};
  /** A tab is being brought to the front (switch back to the Browse surface). Set by Browser. */
  onActivate: () => void = () => {};
  /** After tab views were re-stacked: keep a visible plugin panel / overlay on top. Set by Browser. */
  afterLayout: () => void = () => {};
  /** Split view's divider moved / appeared / went away (window px, null = none). Set by Browser. */
  onSplitChanged: (x: number | null) => void = () => {};
  /** Are private tabs open in another window? (They share one session.) Set by Browser. */
  privateElsewhere: () => boolean = () => false;
  /** The last tab was moved to another window. Set by Browser (closes the window). */
  onEmpty: () => void = () => {};

  constructor(
    private win: BrowserWindow,
    private region: () => Rect,
    private emit: (channel: string, payload: unknown) => void,
    private onVisit: (profileId: string, url: string, title: string) => void,
    private isBookmarked: (profileId: string, url: string) => boolean,
    private sessions: TabSessions,
    /** Profile new tabs open in until a tab is activated. */
    private lastProfile: string,
  ) {
    win.once('close', () => (this.windowClosing = true));
  }

  /** Profile of the active tab, or of the last non-private tab used — new tabs open there. */
  get currentProfile(): string {
    const active = this.tabs.find((t) => t.id === this.activeId);
    return this.sessions.validProfile(active && !active.private ? active.profileId : this.lastProfile);
  }

  /** Close every tab of a profile (it's being removed). */
  closeProfileTabs(profileId: string): void {
    // Closing the active tab activates a neighbour or, as the last tab, opens a new one in
    // currentProfile — neither may land in the profile being removed. So: forget it first,
    // move off it if another tab survives, and close its active tab last.
    if (this.lastProfile === profileId) this.lastProfile = this.sessions.validProfile(undefined);
    const doomed = this.tabs.filter((x) => !x.private && x.profileId === profileId);
    const keep = this.tabs.find((x) => !doomed.includes(x));
    if (keep && doomed.some((t) => t.id === this.activeId)) this.activate(keep.id);
    doomed.sort((a, b) => Number(a.id === this.activeId) - Number(b.id === this.activeId));
    for (const t of doomed) this.closeTab(t.id);
    this.closed = this.closed.filter((t) => t.private || t.profileId !== profileId);
  }

  get activeView(): WebContentsView | undefined {
    return this.tabs.find((t) => t.id === this.activeId)?.view;
  }

  get activeWebContents(): WebContents | undefined {
    return this.activeView?.webContents;
  }

  /** True while a new tab is being registered with the extension system. */
  get isCreating(): boolean {
    return this.creating;
  }

  activeInfo(): { url: string; title: string } | null {
    const v = this.activeView;
    if (!v) return null;
    return { url: v.webContents.getURL(), title: v.webContents.getTitle() };
  }

  webContentsFor(id: number): WebContents | undefined {
    return this.tabs.find((t) => t.id === id)?.view.webContents;
  }

  idForWebContents(wc: WebContents): number | undefined {
    return this.tabs.find((t) => t.view.webContents === wc)?.id;
  }

  resolve(input: string): string {
    return resolveInput(input, this.search());
  }

  /** A tab's view: Library pages get the bridge, web pages a sandboxed view in their session. */
  private makeView(isPrivate: boolean, profileId: string, internal: boolean): WebContentsView {
    return new WebContentsView({
      webPreferences: internal
        ? { preload: this.bridgePreload, contextIsolation: true, sandbox: true, nodeIntegration: false }
        : {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            // Run session preloads (YouTube shield, ad blocker) in iframes too, e.g.
            // YouTube players embedded in other sites. Tabs stay sandboxed, so this
            // gives frames no Node access.
            nodeIntegrationInSubFrames: true,
            session: isPrivate ? this.sessions.privateSession : this.sessions.forProfile(profileId),
          },
    });
  }

  newTab(
    url?: string,
    opts: {
      background?: boolean;
      sleeping?: SessionTab;
      private?: boolean;
      profileId?: string;
      /** Open right next to this tab (and join its group), instead of at the end. */
      afterId?: number;
      pinned?: boolean;
      groupId?: string;
      /** Exact place in the strip (reopening a closed tab). */
      index?: number;
    } = {},
  ): number {
    const isPrivate = !!opts.private;
    const profileId = this.sessions.validProfile(opts.profileId ?? opts.sleeping?.profileId ?? this.currentProfile);
    const internal = isLibraryUrl(this.resolve(opts.sleeping?.url ?? url ?? ''));
    const view = this.makeView(isPrivate, profileId, internal);
    const id = nextTabId++;
    const tab: Tab = {
      id,
      view,
      profileId,
      private: isPrivate && !internal,
      sleeping: opts.sleeping,
      favicon: opts.sleeping?.favicon,
      internal,
      pinned: !!opts.pinned,
      lastActive: Date.now(),
      readerOf: new Map(),
    };
    const after = opts.afterId == null ? -1 : this.tabs.findIndex((t) => t.id === opts.afterId);
    if (after !== -1) {
      const ref = this.tabs[after];
      if (!tab.pinned && ref.groupId) tab.groupId = ref.groupId; // Chrome: a tab opened from a grouped tab joins it
      this.tabs.splice(after + 1, 0, tab);
    } else if (opts.index != null) {
      this.tabs.splice(Math.max(0, Math.min(opts.index, this.tabs.length)), 0, tab);
    } else {
      this.tabs.push(tab);
    }
    if (!tab.pinned && opts.groupId && this.groups.has(opts.groupId)) tab.groupId = opts.groupId;
    this.normalize();
    this.win.contentView.addChildView(view);

    this.wire(tab);
    this.onWebContents(view.webContents);
    if (!opts.sleeping) void view.webContents.loadURL(this.urlFor(tab, url ?? ''));
    // The extension system marks every tab it's told about as active and asks
    // us to select it; `creating` lets Extensions ignore that echo, otherwise
    // background and restored tabs would all wake up and steal focus.
    this.creating = true;
    try {
      this.hook(tab, this.hooks.onCreated);
    } finally {
      this.creating = false;
    }

    if (opts.background) {
      // Tell the extension system which tab is really still active.
      const active = this.tabs.find((t) => t.id === this.activeId);
      if (active) this.hook(active, this.hooks.onActivated);
      this.layout();
      this.emitChanged();
    } else {
      this.activate(id);
    }
    return id;
  }

  /** Reopen tabs from a session: all asleep, then wake the one that was active. */
  restore(list: SessionTab[], activeIndex = 0): void {
    // Group ids are made fresh, so opening the same saved session twice gives two groups.
    const remap = new Map<string, string>();
    const ids = list.map((t) => {
      let groupId: string | undefined;
      if (t.group && !t.pinned) {
        groupId = remap.get(t.group.id);
        if (!groupId) {
          groupId = randomUUID();
          remap.set(t.group.id, groupId);
          const color = t.group.color in GROUP_COLORS ? t.group.color : 'grey';
          this.groups.set(groupId, { id: groupId, name: String(t.group.name ?? ''), color, collapsed: !!t.group.collapsed });
        }
      }
      return this.newTab(undefined, { background: true, sleeping: t, pinned: !!t.pinned, groupId });
    });
    const target = ids[activeIndex] ?? ids[0];
    if (target != null) this.activate(target);
  }

  closeTab(id: number): void {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return; // idempotent — already gone
    const [tab] = this.tabs.splice(idx, 1);
    const snap = this.snapshotOf(tab);
    if (this.split && (this.split.left === id || this.split.right === id)) this.split = null;
    this.normalize(); // drops the group if this was its last tab
    if (snap) {
      this.closed.push({ ...snap, private: tab.private, profileId: tab.profileId, index: idx });
      if (this.closed.length > CLOSED_CAP) this.closed.shift();
    }
    const wc = tab.view.webContents;
    // This can run after the WebContents was already destroyed (e.g. the
    // extension system calls back when a page closes itself), so every step
    // is guarded — touching a destroyed object otherwise crashes the process.
    try { this.hook(tab, this.hooks.onRemoved); } catch { /* already gone */ }
    try { this.win.contentView.removeChildView(tab.view); } catch { /* already gone */ }
    try { if (wc && !wc.isDestroyed()) wc.close(); } catch { /* already gone */ }
    if (tab.private && !this.hasPrivate()) this.endPrivate();

    if (this.activeId === id) {
      const next = this.visibleNear(idx);
      if (next) this.activate(next.id);
      else if (!this.windowClosing) this.newTab(); // never leave zero tabs
    } else {
      this.emitChanged();
    }
  }

  closeActive(): void {
    this.closeTab(this.activeId);
  }

  reopenClosed(): void {
    const t = this.closed.pop();
    if (!t) return;
    // Back where it was: same place, pinned or in its group if that group still exists.
    this.newTab(t.url, { private: t.private, profileId: t.profileId, index: t.index, pinned: t.pinned, groupId: t.group?.id });
  }

  /** Recently closed tabs, newest first (palette). */
  closedTabs(): { url: string; title: string }[] {
    return [...this.closed].reverse().map((t) => ({ url: t.url, title: t.title }));
  }

  /** Duplicate a tab (default: the active one) right next to it. */
  duplicate(id = this.activeId): void {
    const tab = this.tabs.find((t) => t.id === id);
    const snap = tab && this.snapshotOf(tab);
    this.newTab(snap?.url, { private: tab?.private, profileId: tab?.profileId, afterId: tab?.id });
  }

  // --- Moving tabs between windows ---------------------------------------------

  has(id: number): boolean {
    return this.tabs.some((t) => t.id === id);
  }

  get count(): number {
    return this.tabs.length;
  }

  /** Any private tab open here or in another window. */
  hasPrivate(): boolean {
    return this.tabs.some((t) => t.private) || this.privateElsewhere();
  }

  /**
   * Take a tab out of this window without closing its page, for `adopt` in another
   * window. Leaves its group and any split. With no tabs left, `onEmpty` runs.
   */
  detach(id: number): Tab | undefined {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [tab] = this.tabs.splice(idx, 1);
    if (this.split && (this.split.left === id || this.split.right === id)) this.split = null;
    if (this.findTabId === id) this.findTabId = -1;
    this.normalize();
    tab.unwire?.();
    tab.unwire = undefined;
    tab.groupId = undefined;
    try { this.hook(tab, this.hooks.onRemoved); } catch { /* already gone */ }
    try { this.win.contentView.removeChildView(tab.view); } catch { /* already gone */ }

    if (!this.tabs.length) {
      this.activeId = -1;
      this.emitChanged();
      this.onEmpty();
    } else if (this.activeId === id) {
      const next = this.visibleNear(idx);
      if (next) this.activate(next.id);
    } else {
      this.layout();
      this.emitChanged();
    }
    return tab;
  }

  /**
   * Take in a tab detached from another window, at `index` in the strip (default: the end).
   * With `group` it joins that group (made here if this window doesn't have it yet).
   * `show` false keeps the active tab as it is.
   */
  adopt(tab: Tab, index = this.tabs.length, group?: TabGroupInfo, show = true): void {
    this.tabs.splice(Math.max(0, Math.min(index, this.tabs.length)), 0, tab);
    if (group && !tab.pinned) {
      if (!this.groups.has(group.id)) this.groups.set(group.id, { ...group });
      tab.groupId = group.id;
    }
    this.normalize();
    this.win.contentView.addChildView(tab.view);
    this.wire(tab);
    if (!tab.private) this.lastProfile = tab.profileId;
    this.creating = true;
    try {
      this.hook(tab, this.hooks.onCreated);
    } finally {
      this.creating = false;
    }
    if (show || this.activeId === -1) return this.activate(tab.id);
    tab.view.setVisible(false);
    this.layout();
    this.emitChanged();
  }

  /** Strip position of a tab (-1 if it isn't here). */
  indexOf(id: number): number {
    return this.tabs.findIndex((t) => t.id === id);
  }

  /** A group's details, if it's in this window. */
  groupInfo(id: string): TabGroupInfo | undefined {
    const g = this.groups.get(id);
    return g && { ...g };
  }

  /** The tabs of a group, in strip order. */
  groupTabIds(id: string): number[] {
    return this.tabs.filter((t) => t.groupId === id).map((t) => t.id);
  }

  get activeTabId(): number {
    return this.activeId;
  }

  /** The window closed: close every page it held. */
  destroyAll(): void {
    this.windowClosing = true;
    const hadPrivate = this.tabs.some((t) => t.private);
    for (const tab of this.tabs.splice(0)) {
      const wc = tab.view.webContents;
      tab.unwire?.();
      try { this.hook(tab, this.hooks.onRemoved); } catch { /* already gone */ }
      try { if (wc && !wc.isDestroyed()) wc.close(); } catch { /* already gone */ }
    }
    this.split = null;
    this.groups.clear();
    if (hadPrivate && !this.privateElsewhere()) this.endPrivate();
  }

  // --- Order: pinned tabs first, each group's tabs together -------------------

  /** Restore the strip's rules after any change: pinned tabs first, groups contiguous, empty groups gone. */
  private normalize(): void {
    const pinned = this.tabs.filter((t) => t.pinned);
    const rest = this.tabs.filter((t) => !t.pinned);
    const out: Tab[] = [];
    const placed = new Set<string>();
    for (const t of rest) {
      if (!t.groupId || !this.groups.has(t.groupId)) {
        t.groupId = undefined;
        out.push(t);
      } else if (!placed.has(t.groupId)) {
        placed.add(t.groupId);
        out.push(...rest.filter((x) => x.groupId === t.groupId));
      }
    }
    this.tabs = [...pinned, ...out];
    for (const id of [...this.groups.keys()]) if (!placed.has(id)) this.groups.delete(id);
  }

  /** Drag-and-drop in the strip. Dropping between two tabs of a group joins it; leaving it ungroups. */
  move(id: number, toIndex: number): void {
    const from = this.tabs.findIndex((t) => t.id === id);
    if (from === -1) return;
    const [tab] = this.tabs.splice(from, 1);
    const at = Math.max(0, Math.min(toIndex, this.tabs.length));
    this.tabs.splice(at, 0, tab);
    const prev = this.tabs[at - 1];
    const next = this.tabs[at + 1];
    if (!tab.pinned) {
      if (prev?.groupId && prev.groupId === next?.groupId) tab.groupId = prev.groupId;
      else if (tab.groupId && prev?.groupId !== tab.groupId && next?.groupId !== tab.groupId) tab.groupId = undefined;
    }
    // Dragged into the pinned block → pin; dragged out of it → unpin (Chrome does the same).
    if (!tab.pinned && next?.pinned) tab.pinned = true;
    else if (tab.pinned && prev && !prev.pinned) tab.pinned = false;
    if (tab.pinned) tab.groupId = undefined;
    this.normalize();
    this.emitChanged();
  }

  isPinned(id: number): boolean {
    return !!this.tabs.find((t) => t.id === id)?.pinned;
  }

  setPinned(id: number, pinned: boolean): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.pinned === pinned) return;
    tab.pinned = pinned;
    tab.groupId = undefined;
    // Pinning puts it at the end of the pinned block; unpinning at the start of the rest.
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    const edge = this.tabs.filter((t) => t.pinned).length;
    this.tabs.splice(edge, 0, tab);
    this.normalize();
    this.emitChanged();
  }

  // --- Tab groups (Chrome) ------------------------------------------------------

  groupList(): TabGroupInfo[] {
    return [...this.groups.values()];
  }

  groupOf(id: number): string | undefined {
    return this.tabs.find((t) => t.id === id)?.groupId;
  }

  /** Put a tab in a new group (named later by the user); returns the group id. */
  newGroup(tabId: number): string | undefined {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const used = new Set([...this.groups.values()].map((g) => g.color));
    const color = Object.keys(GROUP_COLORS).find((c) => !used.has(c)) ?? 'grey';
    const id = randomUUID();
    this.groups.set(id, { id, name: '', color, collapsed: false });
    tab.pinned = false;
    tab.groupId = id;
    this.normalize();
    this.emitChanged();
    return id;
  }

  /** Move a tab into an existing group (it goes to the end of the group). */
  addToGroup(tabId: number, groupId: string): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || !this.groups.has(groupId)) return;
    tab.pinned = false;
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    let last = -1;
    this.tabs.forEach((t, i) => {
      if (t.groupId === groupId) last = i;
    });
    this.tabs.splice(last + 1, 0, tab);
    tab.groupId = groupId;
    this.normalize();
    this.emitChanged();
  }

  /** Take a tab out of its group; it lands just after the group. */
  removeFromGroup(tabId: number): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab?.groupId) return;
    const groupId = tab.groupId;
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    let last = -1;
    this.tabs.forEach((t, i) => {
      if (t.groupId === groupId) last = i;
    });
    tab.groupId = undefined;
    this.tabs.splice(last === -1 ? this.tabs.length : last + 1, 0, tab);
    this.normalize();
    this.emitChanged();
  }

  updateGroup(id: string, patch: { name?: string; color?: string }): void {
    const g = this.groups.get(id);
    if (!g) return;
    if (typeof patch.name === 'string') g.name = patch.name.trim().slice(0, 60);
    if (patch.color && patch.color in GROUP_COLORS) g.color = patch.color;
    this.emitChanged();
  }

  /** Collapse / expand a group. Collapsing the group of the active tab moves to a tab outside it. */
  toggleGroup(id: string): void {
    const g = this.groups.get(id);
    if (!g) return;
    g.collapsed = !g.collapsed;
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (g.collapsed && active?.groupId === id) {
      const idx = this.tabs.indexOf(active);
      const next = this.visibleNear(idx, id);
      if (next) this.activate(next.id);
      else this.newTab();
      return;
    }
    this.emitChanged();
  }

  ungroup(id: string): void {
    for (const t of this.tabs) if (t.groupId === id) t.groupId = undefined;
    this.normalize();
    this.emitChanged();
  }

  closeGroup(id: string): void {
    for (const t of this.tabs.filter((x) => x.groupId === id)) this.closeTab(t.id);
  }

  /** New tab at the end of a group. */
  newTabInGroup(id: string): void {
    const last = [...this.tabs].reverse().find((t) => t.groupId === id);
    if (!last) return;
    const g = this.groups.get(id);
    if (g) g.collapsed = false;
    this.newTab(undefined, { afterId: last.id, private: last.private, profileId: last.profileId });
  }

  /**
   * The tab to show when the one at `idx` goes away: the nearest one to the right,
   * else to the left, skipping collapsed groups (and `skipGroup`).
   */
  private visibleNear(idx: number, skipGroup?: string): Tab | undefined {
    const shown = (t: Tab) => t.groupId !== skipGroup && !(t.groupId && this.groups.get(t.groupId)?.collapsed);
    return this.tabs.slice(idx).find(shown) ?? [...this.tabs.slice(0, idx)].reverse().find(shown) ?? this.tabs[idx] ?? this.tabs[idx - 1];
  }

  // --- Split view (Edge / Vivaldi / Arc) ----------------------------------------

  splitPartner(id: number): number | undefined {
    const s = this.split;
    if (!s) return;
    return s.left === id ? s.right : s.right === id ? s.left : undefined;
  }

  /** Show two tabs side by side: `left` keeps its place, `right` joins it. */
  splitWith(left: number, right: number): void {
    if (left === right || !this.tabs.some((t) => t.id === left) || !this.tabs.some((t) => t.id === right)) return;
    this.split = { left, right, ratio: this.split?.ratio ?? 0.5 };
    this.activate(left);
  }

  /** Split the active tab with the next tab, or with a new one. */
  toggleSplit(): void {
    if (this.splitPartner(this.activeId) != null) return this.unsplit();
    const idx = this.tabs.findIndex((t) => t.id === this.activeId);
    const neighbour = this.tabs[idx + 1] ?? this.tabs[idx - 1];
    const left = this.activeId;
    const right = neighbour ? neighbour.id : this.newTab(undefined, { background: true, afterId: left });
    this.splitWith(left, right);
  }

  unsplit(): void {
    if (!this.split) return;
    this.split = null;
    this.layout();
    this.emitChanged();
  }

  /** The divider was dragged to window x. */
  setSplitX(x: number): void {
    if (!this.split) return;
    const r = this.region();
    if (r.width <= 0) return;
    this.split.ratio = Math.min(0.8, Math.max(0.2, (x - r.x) / r.width));
    this.layout();
  }

  // --- Sleeping tabs (Edge) -----------------------------------------------------

  /**
   * Free a background tab's memory: its page is unloaded and a blank view takes its place,
   * keeping the back/forward list. It loads again (same history) when activated.
   */
  sleep(id: number): boolean {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.sleeping || tab.internal || id === this.activeId || this.splitPartner(this.activeId) === id) return false;
    const old = tab.view;
    const wc = old.webContents;
    if (!wc || wc.isDestroyed() || wc.isLoading() || wc.isCurrentlyAudible() || wc.isDevToolsOpened()) return false;
    const snap = this.snapshotOf(tab);
    if (!snap) return false; // a blank start page isn't worth it
    const nav = wc.navigationHistory;
    const history = { entries: nav.getAllEntries(), index: nav.getActiveIndex() };

    // Swap the view first: telling the extension system the old page is gone makes it call
    // back removeTab, and that must not find this tab through the old page any more.
    tab.view = this.makeView(tab.private, tab.profileId, false);
    tab.sleeping = snap;
    tab.history = history;
    if (!tab.private && !tab.internal) {
      try { this.hooks.onRemoved?.(wc, tab.profileId); } catch { /* already gone */ }
    }
    try { this.win.contentView.removeChildView(old); } catch { /* already gone */ }
    try { wc.close(); } catch { /* already gone */ }
    this.win.contentView.addChildView(tab.view);
    tab.view.setVisible(false);
    this.wire(tab);
    this.onWebContents(tab.view.webContents);
    this.creating = true;
    try {
      this.hook(tab, this.hooks.onCreated);
    } finally {
      this.creating = false;
    }
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (active) this.hook(active, this.hooks.onActivated);
    this.emitChanged();
    return true;
  }

  /** Put every background tab unused for `minutes` to sleep (pinned and playing tabs stay awake). */
  sleepIdle(minutes: number): void {
    if (minutes <= 0) return;
    const cutoff = Date.now() - minutes * 60_000;
    for (const t of [...this.tabs]) {
      if (!t.pinned && t.lastActive < cutoff) this.sleep(t.id);
    }
  }

  // --- Reader view (Firefox / Safari) ---------------------------------------------

  /** The web page behind a reader-view page in this tab, if it's showing one. */
  readerSource(id = this.activeId): string | undefined {
    const tab = this.tabs.find((t) => t.id === id);
    const wc = tab?.view.webContents;
    if (!tab || !wc || wc.isDestroyed()) return;
    return tab.readerOf.get(wc.getURL());
  }

  /** Show a reader page (a self-contained data: URL) for `source` in the tab; Back returns to the page. */
  showReader(id: number, dataUrl: string, source: string): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    tab.readerOf.set(dataUrl, source);
    void tab.view.webContents.loadURL(dataUrl).catch(() => {});
  }

  /** Is there a closed tab to bring back (Ctrl+Shift+T)? */
  get canReopen(): boolean {
    return this.closed.length > 0;
  }

  /** Tab ids in strip order. */
  ids(): number[] {
    return this.tabs.map((t) => t.id);
  }

  /** Close every tab except `id` and the pinned ones (tab menu → Close other tabs). */
  closeOthers(id: number): void {
    for (const t of [...this.tabs]) if (t.id !== id && !t.pinned) this.closeTab(t.id);
  }

  /** Close the (unpinned) tabs after `id` in the strip (tab menu → Close tabs to the right). */
  closeToRight(id: number): void {
    const at = this.tabs.findIndex((t) => t.id === id);
    for (const t of this.tabs.slice(at + 1)) if (!t.pinned) this.closeTab(t.id);
  }

  /** Mute / unmute a tab's audio (tab menu → Mute site). */
  setMuted(id: number, muted: boolean): void {
    const wc = this.webContentsFor(id);
    if (!wc || wc.isDestroyed()) return;
    wc.setAudioMuted(muted);
    this.emitChanged(); // speaker icon on the tab
  }

  isMuted(id: number): boolean {
    const wc = this.webContentsFor(id);
    return !!wc && !wc.isDestroyed() && wc.isAudioMuted();
  }

  /** Last private tab closed: forget everything it did, like closing Incognito. */
  private endPrivate(): void {
    this.closed = this.closed.filter((t) => !t.private);
    const s = this.sessions.privateSession;
    void s.clearStorageData().catch(() => {});
    void s.clearCache().catch(() => {});
    void s.clearAuthCache().catch(() => {});
  }

  /** Extensions never see private tabs (Chrome's default for Incognito) or Bro's own Library tabs. */
  private hook(tab: Tab, fn?: (wc: WebContents, profileId: string) => void): void {
    if (!tab.private && !tab.internal) fn?.(tab.view.webContents, tab.profileId);
  }

  /** Open a Library page (bro://downloads, bro://offline…) — reusing the one already open, like Chrome. */
  openLibrary(view: string): void {
    const existing = this.tabs.find((t) => t.internal);
    if (!existing) {
      this.newTab(libraryAddress(view));
      return;
    }
    this.activate(existing.id);
    existing.view.webContents.send(Event.LibraryView, view);
  }

  /** Library tabs (they get the same live updates as the Library overlay). */
  internalWebContents(): WebContents[] {
    return this.tabs.filter((t) => t.internal && !t.sleeping && !t.view.webContents.isDestroyed()).map((t) => t.view.webContents);
  }

  /**
   * A Library tab asked to show a web page (or a web tab asked for bro://…): those need
   * different kinds of view, so a fresh tab takes this one's place.
   */
  private replaceTab(tab: Tab, input: string): void {
    const at = this.tabs.indexOf(tab);
    const id = this.newTab(input, { private: tab.private, profileId: tab.profileId });
    const fresh = this.tabs.find((t) => t.id === id)!;
    this.closeTab(tab.id);
    this.tabs.splice(this.tabs.indexOf(fresh), 1);
    this.tabs.splice(Math.min(at, this.tabs.length), 0, fresh);
    this.emitChanged();
  }

  /** Resolve omnibox input; empty input is the start page (with the private notice if needed). */
  private urlFor(tab: Tab, input: string): string {
    const url = this.resolve(input);
    return url === START_URL && tab.private ? PRIVATE_START_URL : url;
  }

  activate(id: number): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    const prev = this.tabs.find((t) => t.id === this.activeId);
    if (prev) prev.lastActive = Date.now();
    tab.lastActive = Date.now();
    this.activeId = id;
    if (!tab.private) this.lastProfile = tab.profileId;
    const g = tab.groupId ? this.groups.get(tab.groupId) : undefined;
    if (g?.collapsed) g.collapsed = false; // reaching a tab (Ctrl+Tab, search) opens its group
    this.wake(tab);
    const partner = this.tabs.find((t) => t.id === this.splitPartner(id));
    if (partner) this.wake(partner);
    this.hook(tab, this.hooks.onActivated);
    this.onActivate();
    this.layout();
    this.emitChanged();
  }

  /** Load a sleeping tab: its saved back/forward list if it has one, else its URL. */
  private wake(tab: Tab): void {
    if (!tab.sleeping) return;
    const { url } = tab.sleeping;
    const history = tab.history;
    tab.sleeping = undefined;
    tab.history = undefined;
    const wc = tab.view.webContents;
    if (history?.entries.length) {
      wc.navigationHistory.restore({ entries: history.entries, index: history.index }).catch(() => {
        if (!wc.isDestroyed()) void wc.loadURL(this.urlFor(tab, url)).catch(() => {});
      });
    } else {
      void wc.loadURL(this.urlFor(tab, url)).catch(() => {});
    }
  }

  /** Ctrl+Tab / Ctrl+Shift+Tab — wraps around. */
  cycle(dir: 1 | -1): void {
    const n = this.tabs.length;
    if (n < 2) return;
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    this.activate(this.tabs[(i + dir + n) % n].id);
  }

  /** Ctrl+1…8 select by position; -1 is the last tab (Ctrl+9). */
  activateIndex(i: number): void {
    const tab = i < 0 ? this.tabs[this.tabs.length - 1] : this.tabs[i];
    if (tab) this.activate(tab.id);
  }

  navigate(input: string, id?: number): void {
    const tab = this.tabs.find((t) => t.id === (id ?? this.activeId));
    if (!tab) return;
    const url = this.urlFor(tab, input);
    if (/^magnet:/i.test(url)) return this.onMagnet(url, tab.view.webContents);
    if (tab.internal !== isLibraryUrl(url)) return this.replaceTab(tab, input);
    void tab.view.webContents.loadURL(url);
  }

  back(id?: number): void {
    const wc = this.viewFor(id)?.webContents;
    if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
  }

  forward(id?: number): void {
    const wc = this.viewFor(id)?.webContents;
    if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  }

  reload(id?: number, ignoreCache = false): void {
    const wc = this.viewFor(id)?.webContents;
    if (ignoreCache) wc?.reloadIgnoringCache();
    else wc?.reload();
  }

  stop(id?: number): void {
    this.viewFor(id)?.webContents.stop();
  }

  /** +1 / -1 step along the zoom ladder; 0 resets to 100%. */
  zoom(dir: 1 | -1 | 0, id?: number): void {
    const wc = this.viewFor(id)?.webContents;
    if (!wc) return;
    const cur = wc.getZoomFactor();
    const next =
      dir === 0
        ? 1
        : dir > 0
          ? (ZOOM_STEPS.find((s) => s > cur + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1])
          : ([...ZOOM_STEPS].reverse().find((s) => s < cur - 0.001) ?? ZOOM_STEPS[0]);
    wc.setZoomFactor(next);
    this.emitChanged();
  }

  viewSource(): void {
    const url = this.activeWebContents?.getURL() ?? '';
    if (/^https?:/i.test(url)) this.newTab(`view-source:${url}`);
  }

  find(p: FindPayload): void {
    const wc = this.activeWebContents;
    if (!wc) return;
    if (!p.text) {
      wc.stopFindInPage('clearSelection');
      this.emit(Event.FindResult, { active: 0, total: 0 });
      return;
    }
    // Electron's `findNext: true` means "start a new search session". A tab
    // we haven't searched yet always needs a fresh one.
    const newSession = p.newSession || this.findTabId !== this.activeId;
    this.findTabId = this.activeId;
    wc.findInPage(p.text, { forward: p.forward, findNext: newSession });
  }

  stopFind(): void {
    this.activeWebContents?.stopFindInPage('keepSelection');
    this.findTabId = -1;
  }

  /** Reposition the active view; hide the rest. */
  layout(): void {
    const r = this.region();
    const partner = this.splitPartner(this.activeId);
    let splitX: number | null = null;
    const bounds = new Map<number, Rect>();
    if (partner != null && this.split) {
      const leftW = Math.max(0, Math.round((r.width - SPLIT_GAP) * this.split.ratio));
      const rightW = Math.max(0, r.width - SPLIT_GAP - leftW);
      bounds.set(this.split.left, { ...r, width: leftW });
      bounds.set(this.split.right, { ...r, x: r.x + leftW + SPLIT_GAP, width: rightW });
      splitX = r.x + leftW + SPLIT_GAP / 2;
    } else {
      bounds.set(this.activeId, r);
    }
    for (const tab of this.tabs) {
      const b = bounds.get(tab.id);
      tab.view.setVisible(!!b);
      if (b) {
        this.win.contentView.addChildView(tab.view); // raise to top of tab stack
        tab.view.setBounds(b);
      }
    }
    if (splitX !== this.splitX) {
      this.splitX = splitX;
      this.onSplitChanged(splitX);
    }
    this.afterLayout();
  }

  list(): TabState[] {
    return this.tabs.map((t) => this.stateOf(t));
  }

  /** Open tabs as {url,title}, skipping blank start pages — for session saving. */
  snapshot(): { tabs: SessionTab[]; active: number } {
    const out: SessionTab[] = [];
    let active = 0;
    for (const t of this.tabs) {
      const s = t.private ? null : this.snapshotOf(t); // private tabs are never saved
      if (!s) continue;
      if (t.id === this.activeId) active = out.length;
      out.push(s);
    }
    return { tabs: out, active };
  }

  // --- internals -----------------------------------------------------------

  private viewFor(id?: number): WebContentsView | undefined {
    if (id == null) return this.activeView;
    return this.tabs.find((t) => t.id === id)?.view;
  }

  private snapshotOf(tab: Tab): SessionTab | null {
    const extra = { pinned: tab.pinned || undefined, group: tab.groupId ? this.groups.get(tab.groupId) : undefined };
    if (tab.sleeping) return { ...tab.sleeping, profileId: tab.profileId, ...extra };
    const wc = tab.view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    const raw = wc.getURL();
    const url = tab.readerOf.get(raw) ?? raw; // a reader page is saved as the article itself
    if (!url || isStartUrl(url)) return null;
    // Library tabs are saved as bro://… so they survive Bro moving folders (dev build → installed).
    return { url: displayUrl(url), title: wc.getTitle(), favicon: tab.favicon, profileId: tab.profileId, ...extra };
  }

  private wire(tab: Tab): void {
    const view = tab.view;
    const wc = view.webContents;
    // Listeners go through listen/listenOnce so `unwire` can take them all off again when the
    // tab moves to another window (whose TabManager wires it afresh).
    type Fn = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
    const added: [string, Fn][] = [];
    const listen = ((event: string, fn: Fn) => {
      added.push([event, fn]);
      return wc.on(event as 'destroyed', fn);
    }) as WebContents['on'];
    const listenOnce = ((event: string, fn: Fn) => {
      const once: Fn = (...args) => {
        wc.removeListener(event as 'destroyed', once);
        fn(...args);
      };
      added.push([event, once]);
      return wc.on(event as 'destroyed', once);
    }) as WebContents['once'];
    tab.unwire = () => {
      if (wc.isDestroyed()) return;
      for (const [event, fn] of added) wc.removeListener(event as 'destroyed', fn);
    };
    const changed = () => this.emitChanged();

    // The page closed itself (window.close()), crashed for good, or was closed
    // from outside: drop the tab, or every later tab list would touch a dead view.
    listenOnce('destroyed', () => {
      // A sleeping tab swaps its view out on purpose; only a view still in use closes the tab.
      // (Compare views: a view's webContents is already undefined here.)
      if (!this.windowClosing && tab.view === view) this.closeTab(tab.id);
    });

    // Private tabs leave no history.
    const visit = (title: string) => {
      const url = wc.getURL();
      if (!tab.private && !tab.internal && !url.startsWith('data:')) this.onVisit(tab.profileId, url, title);
    };
    const recordVisit = () => visit(wc.getTitle());

    listen('page-title-updated', (_e, title) => {
      visit(title); // refine the history entry's title
      changed();
    });
    listen('did-navigate', () => {
      recordVisit();
      changed();
    });
    listen('did-navigate-in-page', (_e, _url, isMainFrame) => {
      if (isMainFrame) recordVisit();
      changed();
    });
    listen('did-start-loading', changed);
    listen('did-stop-loading', changed);
    listen('audio-state-changed', changed); // speaker icon on the tab
    // Split view: clicking into a pane makes its tab the active one (address bar follows).
    listen('focus', () => {
      if (tab.id !== this.activeId && this.splitPartner(this.activeId) === tab.id) {
        tab.lastActive = Date.now();
        this.activeId = tab.id;
        this.hook(tab, this.hooks.onActivated);
        this.emitChanged();
      }
    });
    listen('page-favicon-updated', (_e, icons) => {
      void faviconData(wc.session, icons[0]).then((data) => {
        if (data === tab.favicon || wc.isDestroyed()) return;
        tab.favicon = data;
        changed();
      });
    });

    listen('found-in-page', (_e, r) => {
      if (tab.id === this.activeId) {
        this.emit(Event.FindResult, { active: r.activeMatchOrdinal, total: r.matches });
      }
    });

    // Ctrl/Cmd + mouse wheel (or pinch) → zoom, like Chrome.
    listen('zoom-changed', (_e, dir) => this.zoom(dir === 'in' ? 1 : -1, tab.id));

    // The start page has no bridge; its search box navigates to
    // start.html?q=… and we resolve that here, so keywords + the default
    // engine apply there too.
    listen('will-navigate', (e, url) => {
      if (/^magnet:/i.test(url)) {
        e.preventDefault();
        return this.onMagnet(url, wc);
      }
      // A Library tab never shows anything but the Library (it carries the privileged bridge).
      if (tab.internal && !isLibraryUrl(url)) {
        e.preventDefault();
        return this.replaceTab(tab, url);
      }
      if (!isStartUrl(url)) return;
      const q = new URL(url).searchParams.get('q');
      if (q == null) return;
      e.preventDefault();
      void wc.loadURL(this.urlFor(tab, q));
    });

    listen('context-menu', (_e, params) =>
      this.onContextMenu(wc, params, { tabId: tab.id, private: tab.private, profileId: tab.profileId }),
    );

    // target=_blank / window.open → open as a new tab instead of a popup.
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) this.newTab(url, { private: tab.private, profileId: tab.profileId, groupId: tab.groupId }); // links keep private/profile/group
      else if (/^magnet:/i.test(url)) this.onMagnet(url, wc);
      else void shell.openExternal(url); // mailto:, etc.
      return { action: 'deny' };
    });
  }

  private stateOf(tab: Tab): TabState {
    const wc = tab.view.webContents;
    const active = tab.id === this.activeId;
    if (tab.sleeping || !wc || wc.isDestroyed()) {
      const s = tab.sleeping ?? { url: '', title: '' };
      return {
        id: tab.id,
        title: s.title || s.url || 'New Tab',
        url: displayUrl(s.url),
        active,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        bookmarked: !!s.url && !tab.private && this.isBookmarked(tab.profileId, s.url),
        favicon: tab.favicon,
        zoom: 1,
        sleeping: !!tab.sleeping,
        private: tab.private,
        profileId: tab.profileId,
        partition: this.partitionOf(tab),
        hasVideo: false,
        ...this.extrasOf(tab),
        audible: false,
        muted: false,
        reader: false,
      };
    }
    const raw = wc.getURL();
    const source = tab.readerOf.get(raw);
    const url = source ?? raw;
    const isStart = isStartUrl(url);
    return {
      id: tab.id,
      title: isStart ? 'New Tab' : wc.getTitle() || 'Loading…',
      url: isStart ? '' : displayUrl(url),
      active,
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      bookmarked: !isStart && !tab.private && this.isBookmarked(tab.profileId, displayUrl(url)),
      favicon: tab.favicon,
      zoom: wc.getZoomFactor(),
      sleeping: false,
      private: tab.private,
      profileId: tab.profileId,
      partition: this.partitionOf(tab),
      hasVideo: !isStart && !source && this.hasVideo(wc),
      ...this.extrasOf(tab),
      audible: wc.isCurrentlyAudible(),
      muted: wc.isAudioMuted(),
      reader: !!source,
    };
  }

  private extrasOf(tab: Tab): Pick<TabState, 'pinned' | 'group' | 'split'> {
    const s = this.split;
    return {
      pinned: tab.pinned,
      group: tab.groupId ? { ...this.groups.get(tab.groupId)! } : undefined,
      split: s && s.left === tab.id ? 'left' : s && s.right === tab.id ? 'right' : undefined,
    };
  }

  /** Something outside the tab changed what it shows (e.g. a video was found): re-send the list. */
  refresh(wcId: number): void {
    if (this.tabs.some((t) => !t.sleeping && !t.view.webContents.isDestroyed() && t.view.webContents.id === wcId)) this.emitChanged();
  }

  /** The tab a webContents belongs to: private or not, and its profile. */
  contextOf(wc: WebContents): TabContext | undefined {
    const t = this.tabs.find((x) => x.view.webContents === wc);
    return t && { tabId: t.id, private: t.private, profileId: t.profileId };
  }

  private partitionOf(tab: Tab): string {
    return tab.private ? this.sessions.privatePartition : this.sessions.partition(tab.profileId);
  }

  private emitChanged(): void {
    this.emit(Event.TabsChanged, this.list());
    this.onChanged();
  }
}

export type { WebContents };
