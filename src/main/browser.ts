import { Menu, WebContentsView, screen, session, shell, type BrowserWindow, type MenuItemConstructorOptions, type Session, type WebContents } from 'electron';
import { join } from 'node:path';
import { MainWindow } from './window';
import { CHROME_H, PANEL_W, RAIL_W, VTABS_W } from './window';
import { TabManager, type TabSessions } from './tabs';
import { Library } from './library';
import { Extensions } from './extensions';
import { JsonStore } from './store';
import { Sessions, type WindowTabs } from './sessions';
import { SearchSettings } from './search';
import { ShortcutManager } from './shortcuts';
import { commandHandlers } from './commands';
import { Profiles, DEFAULT_PROFILE } from './profiles';
import { DownloadManager } from './downloads';
import { SPEED_LIMITS } from './rate-limit';
import { isTime } from '../shared/hours';
import { OfflineManager } from './offline';
import { VideoTools } from './video-tools';
import { CleanShare } from './clean-share';
import { ScreenshotGuard } from './screenshot-guard';
import { showTabContextMenu, showUiContextMenu, type ContextMenuDeps } from './context-menu';
import type { TabContext } from './tabs';
import { Palette } from './palette';
import { WebPanels } from './panels';
import { extractArticle, readerUrl } from './reader';
import { togglePip } from './pip';
import { SyncManager } from './sync/manager';
import {
  Event,
  GROUP_COLORS,
  type FindPayload,
  type LayoutState,
  type LibraryView,
  type OfflineWhat,
  type PaletteData,
  type PaletteMode,
  type Prefs,
  type ProfilesState,
  type SessionTab,
} from '../shared/ipc-contract';
import { COMMANDS, commandAvailable, type CommandId, type CustomShortcut } from '../shared/shortcuts';
import type { SessionInfo, SurfaceSpec } from '../core/plugin';

const BRIDGE_PRELOAD = join(__dirname, '../preload/bridge.js');
const CHROME_PRELOAD = join(__dirname, '../preload/chrome.js'); // bridge + extension toolbar
const CHROME_HTML = join(__dirname, '../ui/index.html');
const SETTINGS_HTML = join(__dirname, '../ui/settings.html');
const LIBRARY_HTML = join(__dirname, '../ui/library.html');
const UI_DIR = join(__dirname, '../ui');
/** Commands whose keys a plugin panel keeps for itself (see ShortcutManager.attach). */
const PANEL_KEEPS = ['page.saveOffline', 'page.find', 'page.findNext', 'page.findPrev', 'page.print', 'page.viewSource', 'app.bookmark'] as const;
/** No "persist:" prefix → Chromium keeps it in memory only; nothing reaches disk. */
const PRIVATE_PARTITION = 'bro-private';

/**
 * Web pages must never drag the window. Electron honours `app-region: drag` from any page in a
 * frameless window, and sites built to also run in desktop apps use it (Teams marks its whole
 * loading screen draggable). In a tab that turns clicks into window drags and double-clicks into
 * maximise/restore. A user-origin !important rule outranks anything the page's own CSS says.
 */
const NO_DRAG_CSS = '*, *::before, *::after { app-region: no-drag !important; -webkit-app-region: no-drag !important; }';
function noWindowDrag(wc: WebContents): void {
  wc.on('dom-ready', () => {
    wc.insertCSS(NO_DRAG_CSS, { cssOrigin: 'user' }).catch(() => {});
  });
}


const DEFAULT_PREFS: Prefs = {
  startup: 'restore',
  downloadDir: '',
  askWhereToSave: false,
  downloadConnections: 8,
  maxDownloads: 4,
  downloadSpeedLimit: 0,
  downloadHours: { on: false, from: '01:00', to: '07:00' },
  torrents: true,
  videoQuality: 720,
  videoSubtitles: true,
  screenshotGuard: false,
  verticalTabs: false,
  sidebar: true,
  tabSleepMinutes: 60,
};
/** Settings → "Put inactive tabs to sleep after" choices (minutes, 0 = never). */
const SLEEP_CHOICES = [0, 5, 15, 30, 60, 120, 240];
/** "Save for offline" quality choices: max height, 0 = best, -1 = audio only. */
const VIDEO_QUALITIES: [number, string][] = [
  [360, '360p — smallest, fine for slides and talks'],
  [480, '480p'],
  [720, '720p HD'],
  [1080, '1080p Full HD'],
  [0, 'Best available (biggest)'],
  [-1, 'Audio only — least data'],
];

/** One open window: its UI views, its tabs and their layout. */
interface Win {
  mw: MainWindow;
  chrome: WebContentsView;
  settings: WebContentsView;
  libraryView: WebContentsView;
  overlays: WebContentsView[];
  tabs: TabManager;
  palette: Palette;
  /** The overlay (Settings / Library) showing, if any. */
  open: WebContentsView | null;
  /** Split-view divider x reported by the tab manager (null = no split showing). */
  splitX: number | null;
  /** Surface on screen in this window: 'browse' (the tabs) or a plugin's mode. */
  mode: string;
  /** Plugin surface panels of this window, created on first switch to their mode. */
  surfaceViews: Map<string, WebContentsView>;
}

/** Height of the tab row at the top of the chrome UI (styles.css --tab-h). */
const TAB_ROW_H = 36;
/** How far past the strip (px) a dragged tab may stray before it leaves its window. */
const STRIP_SLACK = 28;

/** A tab (or a whole group) being dragged with the mouse. Main tracks the pointer itself. */
interface TabDrag {
  /** The tab, or the group's tabs in strip order. */
  ids: number[];
  group?: string;
  /** The window whose UI holds the pointer: it reports the release / Escape. */
  source: Win;
  /** Where it all was, for Escape. */
  start: { win: Win; index: number; pos: [number, number]; maximized: boolean };
  /** Pointer position inside the chrome UI at the start, and inside the tab / chip. */
  client: { x: number; y: number };
  grab: { x: number; y: number };
  /** The window moving with the pointer (a new one holding the tab, or `source` itself). */
  follow: Win | null;
  /** Dragging every tab of the window: the window itself follows the pointer. */
  whole: boolean;
  /** Whole-window drag hovering over this window's strip (the dragged window is see-through). */
  over: Win | null;
  /** A strip-position lookup is in flight. */
  busy: boolean;
  timer: NodeJS.Timeout;
}

/**
 * Assembles Bro_plus's windows. Each has a top chrome bar (tabs + toolbar + mode
 * switch), the tab content area below it, two full-area overlays (Settings,
 * Library) that slide over the tabs on demand, and the PLUGIN SURFACES (API,
 * Proxy) registered at boot. In each window exactly one surface is visible at a
 * time — 'browse' shows the tabs; any other mode shows that plugin's panel over
 * the tab region. Only the chrome, overlay and panel views get the privileged
 * preload; web content (tabs) does not. Services (downloads, extensions,
 * profiles…) are shared by every window; anything that acts on "the" window acts
 * on the one in use: the one an IPC message came from, else the last one focused.
 */
export class Browser {
  private readonly prefs: JsonStore<Prefs>;
  private readonly libraries = new Map<string, Library>();
  /** Sessions already given ad blocking, downloads (and extensions, per profile). */
  private readonly wired = new Set<Session>();
  private readonly privateSession: Session;
  /** Plugin hooks run for every session tabs use (see MainContext.onSession). */
  private readonly sessionHooks: ((s: Session, info: SessionInfo) => void)[] = [];
  private readonly wiredInfo = new Map<Session, SessionInfo>();
  /** Plugin hooks run once the first window is up (see MainContext.onStarted). */
  private readonly startHooks: (() => void)[] = [];
  private started = false;
  /** Plugin hooks run for every window, now and as more open (see MainContext.onWindow). */
  private readonly windowHooks: ((win: BrowserWindow) => void)[] = [];
  /** What plugin-owned commands do (see MainContext.onCommand). */
  private readonly pluginCommands = new Map<CommandId, () => void>();
  /** Plugin surfaces in this build, by mode. */
  private readonly surfaces = new Map<string, SurfaceSpec>();

  readonly extensions: Extensions;
  readonly sessions: Sessions;
  readonly search: SearchSettings;
  readonly shortcuts: ShortcutManager;
  readonly profiles: Profiles;
  readonly downloads: DownloadManager;
  readonly videoTools: VideoTools;
  readonly offline: OfflineManager;
  readonly cleanShare: CleanShare;
  readonly screenshotGuard: ScreenshotGuard;
  readonly panels: WebPanels;
  readonly sync: SyncManager;
  private readonly sleepTimer: NodeJS.Timeout;
  private readonly menuDeps: ContextMenuDeps;

  /** Open windows, oldest first. */
  private wins: Win[] = [];
  /** The window last focused. */
  private focused: Win | null = null;
  /** The window an IPC message is being handled for. */
  private override: Win | null = null;
  /** Called once the last window has closed (index.ts saves everything then). */
  onAllClosed: () => void = () => {};

  private lastFind = '';
  /** Set once the app starts quitting / the last window closes, so teardown can't overwrite the autosaved session. */
  private closing = false;
  /** Profile last announced to the UI (Library shows its bookmarks/history). */
  private shownProfile: string;

  constructor(
    first: MainWindow,
    /** Ids of the plugins in this build (plugin-owned shortcuts exist only with their plugin). */
    pluginIds: ReadonlySet<string> = new Set(),
  ) {
    // Services. Route all their events to every UI view of every window.
    const send = (ch: string, p: unknown) => this.send(ch, p);
    this.prefs = new JsonStore<Prefs>('prefs', DEFAULT_PREFS);
    this.profiles = new Profiles();
    this.shownProfile = this.profiles.current;
    this.sessions = new Sessions(send);
    this.search = new SearchSettings(send);
    this.downloads = new DownloadManager(
      send,
      () => this.getPrefs(),
      () => (this.wins.length && !this.mw.win.isDestroyed() ? this.mw.win : null),
      (partition) => (partition ? session.fromPartition(partition) : session.defaultSession),
    );
    this.downloads.setSpeedLimit(this.getPrefs().downloadSpeedLimit);
    this.downloads.onNotice = (text) => this.notice(text);
    this.videoTools = new VideoTools(send);
    this.cleanShare = new CleanShare(() => this.wins.map((w) => w.mw.win), send);
    this.screenshotGuard = new ScreenshotGuard(() => this.wins.map((w) => w.mw.win));
    this.offline = new OfflineManager(
      send,
      () => this.getPrefs(),
      this.videoTools,
      (partition) => (partition ? session.fromPartition(partition) : session.defaultSession),
      (url) => {
        this.closeOverlay();
        this.tabs.newTab(url);
      },
    );

    // Private tabs: one shared in-memory session. Downloads are tracked (and plugin
    // session hooks run) there too; extensions are never attached to it.
    this.privateSession = session.fromPartition(PRIVATE_PARTITION);
    this.wire(this.privateSession, { private: true, profileId: DEFAULT_PROFILE, partition: PRIVATE_PARTITION });
    this.wire(session.defaultSession, { private: false, profileId: DEFAULT_PROFILE, partition: '' });

    // Pages playing a video light up the "Save for offline" button.
    this.offline.onMediaChanged = (wcId) => {
      for (const w of this.wins) w.tabs.refresh(wcId);
    };

    // Chrome-extension runtime, one per profile (each window's tabs attach to it).
    this.extensions = new Extensions(
      {
        current: () => ({ tabs: this.tabs, win: this.mw.win }),
        find: (wc) => {
          const w = this.wins.find((x) => x.tabs.idForWebContents(wc) != null);
          return w && { tabs: w.tabs, win: w.mw.win };
        },
        creating: () => this.wins.some((w) => w.tabs.isCreating),
      },
      (id) => this.profileSession(id),
    );
    this.extensions.ensure(DEFAULT_PROFILE);

    // Right-click menus.
    this.menuDeps = {
      window: () => this.mw.win,
      openTab: (url, o) => this.tabs.newTab(url, o),
      saveAs: (url, w) => this.downloads.saveAs(url, w),
      saveOffline: (w, what, mediaUrl) => this.saveOffline(what, w, mediaUrl),
      resolve: (text) => this.tabs.resolve(text),
      searchEngineName: () => {
        const cfg = this.search.get();
        return cfg.engines.find((e) => e.keyword === cfg.defaultKeyword)?.name ?? 'the web';
      },
      profiles: () => this.profiles.list(),
      extensionItems: (profileId, w, p) => this.extensions.getContextMenuItems(profileId, w, p),
      pip: (w) => void this.pip(w),
      reader: (tabId) => void this.toggleReader(tabId),
    };

    // Keyboard shortcuts: in-app ones are matched on every view we own.
    this.shortcuts = new ShortcutManager(
      send,
      commandHandlers(this),
      (s) => this.runCustom(s),
      (id) => commandAvailable(id, pluginIds),
    );

    // Sidebar web panels: browse in the default profile (same logins as your tabs).
    this.panels = new WebPanels({
      win: () => this.mw.win,
      session: () => this.profileSession(DEFAULT_PROFILE),
      onWebContents: (wc) => {
        noWindowDrag(wc);
        this.shortcuts.attach(wc);
        wc.on('context-menu', (_e, params) =>
          showTabContextMenu(wc, params, { tabId: -1, private: false, profileId: DEFAULT_PROFILE }, this.menuDeps),
        );
      },
      openTab: (url) => {
        this.closeOverlay();
        this.tabs.newTab(url, { profileId: DEFAULT_PROFILE });
      },
      changed: () => {
        for (const w of this.wins) {
          this.layout(w);
          this.sendTo(w, Event.PanelsChanged, this.panels.state(w.mw.win));
        }
      },
    });

    // Sync with the Android app (off until switched on in Settings).
    this.sync = new SyncManager({
      emit: send,
      profiles: this.profiles,
      sessions: this.sessions,
      search: this.search,
      panels: this.panels,
      library: (id) => this.libraryFor(id),
      openTabs: () => this.snapshotAll(),
      profilesChanged: () => {
        this.send(Event.ProfilesChanged, this.profilesState());
        for (const w of this.wins) this.sendTo(w, Event.TabsChanged, w.tabs.list());
      },
      openSent: (tabs, from) => {
        for (const t of tabs) this.tabs.newTab(t.url, { background: true });
        this.notice(tabs.length === 1 ? `Page from ${from} opened in a new tab` : `${tabs.length} pages from ${from} opened in new tabs`);
      },
    });

    // Sleeping tabs: every minute, unload background tabs unused for the chosen time.
    this.sleepTimer = setInterval(() => {
      for (const w of this.wins) w.tabs.sleepIdle(this.getPrefs().tabSleepMinutes);
    }, 60_000);

    this.addWindow(first, (w) => {
      const last = this.sessions.getLast();
      const restoring = this.getPrefs().startup === 'restore' && last.tabs.length > 0;
      if (restoring) w.tabs.restore(last.tabs, last.active);
      // Links Bro was launched with (default browser, `bro-browser <url>`).
      const launch = this.pendingUrls ?? [];
      this.pendingUrls = null;
      for (const url of launch) w.tabs.newTab(url);
      if (!restoring && !launch.length) w.tabs.newTab();
      this.layout(w);
      w.mw.win.show();
      // The other windows open last time come back too.
      if (restoring) for (const other of last.windows ?? []) if (other.tabs.length) this.newWindow({ restore: other });
      this.screenshotGuard.setEnabled(this.getPrefs().screenshotGuard); // Linux: off by default
      void this.extensions.init();   // async: Web Store + restore installed extensions
      this.downloads.init();         // continue downloads interrupted by the last exit
      this.offline.init();           // …and offline saves
      this.sync.init();              // phones can sync again
      this.started = true;
      for (const hook of this.startHooks) this.runHook(() => hook());
    });
  }

  // --- Windows -------------------------------------------------------------------

  /** The window in use: the one an IPC message came from, else the last one focused. */
  private get cur(): Win {
    return this.override ?? this.focused ?? this.wins[this.wins.length - 1];
  }

  /** The window in use. */
  get mw(): MainWindow {
    return this.cur.mw;
  }

  /** The tabs of the window in use. */
  get tabs(): TabManager {
    return this.cur.tabs;
  }

  /** Command palette of the window in use. */
  get palette(): Palette {
    return this.cur.palette;
  }

  private get chrome(): WebContentsView {
    return this.cur.chrome;
  }
  private get settings(): WebContentsView {
    return this.cur.settings;
  }
  private get libraryView(): WebContentsView {
    return this.cur.libraryView;
  }
  private get open(): WebContentsView | null {
    return this.cur.open;
  }
  private set open(v: WebContentsView | null) {
    this.cur.open = v;
  }

  /** Run `fn` for the window that `sender` (one of its views or tabs) belongs to. */
  forSender<T>(sender: WebContents, fn: () => T): T {
    const owner = this.wins.find(
      (w) =>
        w.chrome.webContents === sender ||
        w.overlays.some((v) => v.webContents === sender) ||
        w.palette.owns(sender) ||
        [...w.surfaceViews.values()].some((v) => v.webContents === sender) ||
        w.tabs.idForWebContents(sender) != null,
    );
    const prev = this.override;
    this.override = owner ?? prev;
    try {
      return fn();
    } finally {
      this.override = prev;
    }
  }

  /** Run `fn` with `w` as the window in use. */
  private inWin<T>(w: Win, fn: () => T): T {
    const prev = this.override;
    this.override = w;
    try {
      return fn();
    } finally {
      this.override = prev;
    }
  }

  /** The window holding a tab. */
  private winOfTab(id: number): Win | undefined {
    return this.wins.find((w) => w.tabs.has(id));
  }

  /** Set up a window: its chrome UI, overlays, tabs and palette. `ready` runs once its UI has loaded. */
  private addWindow(mw: MainWindow, ready: (w: Win) => void): Win {
    const win = mw.win;
    // Overlay views are trusted but sandboxed (they only load our local pages).
    const mkOverlay = () =>
      new WebContentsView({
        webPreferences: { preload: BRIDGE_PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false },
      });

    // The chrome view hosts the extension toolbar, whose preload needs Node
    // require + ipcRenderer → sandbox:false (contextIsolation stays on; it only
    // ever loads our own index.html).
    const chrome = new WebContentsView({
      webPreferences: { preload: CHROME_PRELOAD, contextIsolation: true, sandbox: false, nodeIntegration: false },
    });
    const settings = mkOverlay();
    const libraryView = mkOverlay();
    const overlays = [settings, libraryView];

    win.contentView.addChildView(chrome);
    void chrome.webContents.loadFile(CHROME_HTML);
    for (const v of overlays) {
      win.contentView.addChildView(v);
      v.setVisible(false);
    }
    void settings.webContents.loadFile(SETTINGS_HTML);
    void libraryView.webContents.loadFile(LIBRARY_HTML);

    const w = { mw, chrome, settings, libraryView, overlays, open: null, splitX: null, mode: 'browse', surfaceViews: new Map() } as unknown as Win;
    const local = (ch: string, p: unknown) => this.sendTo(w, ch, p);

    const tabSessions: TabSessions = {
      forProfile: (id) => this.profileSession(id),
      partition: (id) => this.profiles.partition(id),
      validProfile: (id) => this.profiles.valid(id),
      privateSession: this.privateSession,
      privatePartition: PRIVATE_PARTITION,
    };
    const tabs = new TabManager(
      win,
      () => this.tabRegion(w),
      local,
      (profileId, url, title) => this.libraryFor(profileId).addVisit(url, title),
      (profileId, url) => this.libraryFor(profileId).isBookmarked(url),
      tabSessions,
      this.wins.length ? this.currentProfile() : this.profiles.current,
    );
    w.tabs = tabs;
    tabs.search = () => this.search.get();
    tabs.bridgePreload = BRIDGE_PRELOAD; // Library tabs (bro://downloads, bro://offline)
    tabs.onMagnet = (url, wc) => void this.openMagnet(url, wc);
    tabs.onChanged = () => {
      this.autosave();
      if (this.cur === w) this.syncProfile();
    };
    tabs.hasVideo = (wc) => this.offline.hasVideo(wc);
    tabs.privateElsewhere = () => this.wins.some((x) => x !== w && x.tabs.hasPrivate());
    // Its last tab went to another window: the window goes too (Chrome does this).
    tabs.onEmpty = () => setImmediate(() => !win.isDestroyed() && win.close());
    tabs.onContextMenu = (wc, params, ctx) => showTabContextMenu(wc, params, ctx, this.menuDeps);
    tabs.onWebContents = (wc) => {
      noWindowDrag(wc);
      this.shortcuts.attach(wc);
      this.offline.track(wc);
    };
    // Split view's divider moved → the chrome UI moves its drag handle.
    tabs.onSplitChanged = (x) => {
      w.splitX = x;
      this.sendLayout(w);
    };
    // Bringing a tab forward shows the tabs (leaves API/Proxy, closes an overlay);
    // a tab opened in the background must not cover a panel/overlay on screen.
    tabs.onActivate = () =>
      this.inWin(w, () => {
        this.closeOverlay();
        this.showBrowse();
      });
    tabs.afterLayout = () => this.raiseOnTop(w);
    this.extensions.attach(tabs, win);

    for (const v of [chrome, ...overlays]) {
      v.webContents.on('context-menu', (_e, params) => showUiContextMenu(v.webContents, params, win));
      this.shortcuts.attach(v.webContents);
    }

    // Command palette + tab search (one floating view).
    w.palette = new Palette(
      win,
      BRIDGE_PRELOAD,
      (wc) => this.shortcuts.attach(wc),
      () => tabs.activeWebContents?.focus(),
    );

    this.wins.push(w);
    this.focused ??= w;
    mw.emit = local;
    win.on('resize', () => this.layout(w));
    win.on('focus', () => {
      this.focused = w;
      this.syncProfile();
    });
    win.on('close', () => {
      // Last chance to snapshot the tabs while their webContents still exist. The last
      // window's tabs (or every window's, when quitting) are what the next launch restores.
      if (this.closing || this.wins.length === 1) {
        this.autosave();
        this.closing = true;
      }
      this.panels.release(win); // the panel pages outlive this window
    });
    win.on('closed', () => {
      this.wins = this.wins.filter((x) => x !== w);
      if (this.focused === w) this.focused = this.wins[this.wins.length - 1] ?? null;
      if (this.override === w) this.override = null;
      tabs.destroyAll();
      w.palette.destroy();
      for (const v of [chrome, ...overlays, ...w.surfaceViews.values()]) {
        try { if (!v.webContents.isDestroyed()) v.webContents.close(); } catch { /* gone */ }
      }
      if (!this.wins.length) return this.onAllClosed();
      this.autosave();
      this.syncProfile();
      this.panels.changed();
    });

    chrome.webContents.on('did-finish-load', () => {
      this.sendLayout(w);
      // Tabs may have arrived before the UI could hear about them (a tab dragged out).
      this.sendTo(w, Event.TabsChanged, tabs.list());
      this.sendTo(w, Event.PanelsChanged, this.panels.state(win));
    });
    chrome.webContents.once('did-finish-load', () => {
      ready(w);
      this.cleanShare.markWindow(); // tag the window so Linux clean-share can exclude it
    });
    // Plugins set up every window (e.g. screen-share hiding before its first frame).
    for (const hook of this.windowHooks) this.runHook(() => hook(win));
    return w;
  }

  /**
   * Open another window (Ctrl/Cmd+N), optionally taking tabs (a tab, a group) out of the
   * window they're in, or reopening a window from the last session.
   */
  newWindow(opts: { tabs?: number[]; group?: string; pos?: { x: number; y: number }; inactive?: boolean; restore?: WindowTabs } = {}): Win {
    const src = this.cur;
    const [width, height] = src.mw.win.isMaximized() || src.mw.win.isFullScreen() ? [1280, 820] : src.mw.win.getSize();
    const [x, y] = src.mw.win.getPosition();
    const at = opts.pos ?? { x: x + 32, y: y + 32 }; // cascade
    const mw = new MainWindow({ x: Math.round(at.x), y: Math.round(at.y), width, height });
    mw.setCaptureHidden(src.mw.getCaptureHidden()); // screen-share invisibility covers every window
    if (src.mw.getOpacity() !== 1) mw.setOpacity(src.mw.getOpacity());
    const w = this.addWindow(mw, (w) => {
      if (mw.win.isDestroyed()) return;
      if (opts.restore) w.tabs.restore(opts.restore.tabs, opts.restore.active);
      if (!w.tabs.count) w.tabs.newTab();
      this.layout(w);
      // Still being dragged around: don't take focus from the window holding the pointer.
      if (opts.inactive && this.drag?.follow === w) mw.win.showInactive();
      else mw.win.show();
      if (!opts.restore && !opts.tabs) this.focusOmniboxIn(w);
    });
    if (opts.tabs?.length) this.moveTabs(opts.tabs, w, undefined, opts.group);
    return w;
  }

  /**
   * Move tabs (one tab, or a group's tabs with `group`) from the window holding them into
   * `to`, at strip `index` (default: the end). A window left with no tabs closes.
   */
  private moveTabs(ids: number[], to: Win, index?: number, group?: string): void {
    const from = ids.length ? this.winOfTab(ids[0]) : undefined;
    if (!from) return;
    if (from === to) {
      if (index != null && ids.length === 1) to.tabs.move(ids[0], Math.min(index, to.tabs.count - 1));
      return;
    }
    const info = group ? from.tabs.groupInfo(group) : undefined;
    const moving = ids.filter((id) => from.tabs.has(id));
    const shown = moving.includes(from.tabs.activeTabId) ? from.tabs.activeTabId : moving[0];
    // The active one leaves last, so the window doesn't wake (load) the others on the way.
    const order = [...moving.filter((id) => id !== shown), shown];
    const taken = new Map(order.map((id) => [id, from.tabs.detach(id)] as const));
    let at = index ?? to.tabs.count;
    for (const id of moving) {
      const tab = taken.get(id);
      if (tab) to.tabs.adopt(tab, at++, info, false);
    }
    if (shown != null && to.tabs.has(shown)) to.tabs.activate(shown);
    this.layout(to);
  }

  /** Menus: "Move tab / group to new window" and "Move … to window ▸". */
  moveToWindow(what: { tab?: number; group?: string }, target: Win | 'new'): void {
    const from = what.tab != null ? this.winOfTab(what.tab) : this.wins.find((w) => what.group && w.tabs.groupInfo(what.group));
    if (!from) return;
    const ids = what.group ? from.tabs.groupTabIds(what.group) : [what.tab!];
    if (!ids.length) return;
    if (target !== 'new') {
      this.moveTabs(ids, target, undefined, what.group);
      if (!target.mw.win.isVisible()) target.mw.win.show();
      target.mw.win.focus();
      return;
    }
    if (ids.length >= from.tabs.count) return; // it already has the window to itself
    const prev = this.override;
    this.override = from;
    try {
      this.newWindow({ tabs: ids, group: what.group });
    } finally {
      this.override = prev;
    }
  }

  /** "Move to window ▸ Window 2: …" — other open windows (named after their active tab). */
  private moveToMenu(what: { tab?: number; group?: string }): MenuItemConstructorOptions[] {
    const from = what.tab != null ? this.winOfTab(what.tab) : this.wins.find((w) => what.group && w.tabs.groupInfo(what.group));
    const others = this.wins.filter((w) => w !== from && !w.mw.win.isDestroyed());
    if (!from || !others.length) return [];
    const label = what.group ? 'Move group to window' : 'Move tab to window';
    return [{ label, submenu: others.map((w) => {
      const n = this.wins.indexOf(w) + 1;
      const title = w.tabs.activeInfo()?.title || 'New Tab';
      return {
        label: `Window ${n}: ${title.length > 40 ? `${title.slice(0, 39)}…` : title}`,
        click: () => this.moveToWindow(what, w),
      };
    }) }];
  }

  // --- Dragging tabs between windows (Chrome) ---------------------------------------
  //
  // The chrome UI only says when a drag starts and ends; main follows the pointer itself.
  // Out of the strip, the tab moves into a new window that follows the pointer (or, when
  // it's the window's only tab, the window itself does). Over another window's strip it
  // joins that window, and along a strip it moves to where the pointer is.

  private drag: TabDrag | null = null;

  /** A tab (or a group's chip) was pulled in this window's strip. */
  startTabDrag(p: { id?: number; group?: string; clientX: number; clientY: number; offX: number; offY: number }): void {
    if (this.drag) this.endTabDrag(true);
    const source = this.cur;
    const ids = p.group ? source.tabs.groupTabIds(p.group) : p.id != null && source.tabs.has(p.id) ? [p.id] : [];
    if (!ids.length) return;
    const win = source.mw.win;
    const d: TabDrag = {
      ids,
      group: p.group,
      source,
      start: { win: source, index: source.tabs.indexOf(ids[0]), pos: win.getPosition() as [number, number], maximized: win.isMaximized() },
      client: { x: Number(p.clientX) || 0, y: Number(p.clientY) || 0 },
      grab: { x: Number(p.offX) || 0, y: Number(p.offY) || 0 },
      follow: null,
      whole: ids.length >= source.tabs.count,
      over: null,
      busy: false,
      timer: setInterval(() => this.dragTick(), 16),
    };
    this.drag = d;
    if (d.whole && !win.isFullScreen()) {
      d.follow = source;
      if (win.isMaximized()) win.unmaximize();
    }
  }

  /** Released (`commit`) or Escape. */
  endTabDrag(commit: boolean): void {
    const d = this.drag;
    if (!d) return;
    clearInterval(d.timer);
    this.drag = null;
    const holder = this.winOfTab(d.ids[0]);
    if (d.whole) {
      const win = d.source.mw.win;
      if (!win.isDestroyed()) win.setOpacity(d.source.mw.getOpacity());
      if (commit && d.over && holder === d.source) {
        // Dropped on another window's strip: the tabs go there, the emptied window closes.
        const target = d.over;
        void this.stripIndex(target, d.ids[0]).then((i) => {
          this.moveTabs(d.ids, target, i ?? undefined, d.group);
          if (!target.mw.win.isDestroyed()) target.mw.win.focus();
        });
        return;
      }
      if (!commit && !win.isDestroyed()) {
        win.setPosition(...d.start.pos);
        if (d.start.maximized) win.maximize();
      }
      return;
    }
    if (!commit) {
      // Escape: back where it came from.
      if (this.wins.includes(d.start.win)) this.moveTabs(d.ids, d.start.win, d.start.index, d.group);
      return;
    }
    if (holder && !holder.mw.win.isDestroyed()) {
      if (!holder.mw.win.isVisible()) holder.mw.win.show(); // shows itself when its UI loads otherwise
      else holder.mw.win.focus();
    }
  }

  private dragTick(): void {
    const d = this.drag;
    if (!d) return;
    const holder = this.winOfTab(d.ids[0]);
    if (!holder || !this.wins.includes(d.source) || d.source.chrome.webContents.isDestroyed()) return this.endTabDrag(true);
    const pt = screen.getCursorScreenPoint();

    if (d.whole) {
      // The window itself rides along; over another window's strip it turns see-through,
      // and letting go there puts its tabs in that window.
      const win = d.source.mw.win;
      if (!d.follow) return; // full screen: nothing to move
      d.over = this.stripUnder(pt, d.source);
      win.setOpacity(d.over ? 0 : d.source.mw.getOpacity());
      win.setPosition(Math.round(pt.x - d.client.x), Math.round(pt.y - d.client.y));
      return;
    }

    if (d.follow) {
      const over = this.stripUnder(pt, d.follow);
      if (over) {
        // Into another window's strip: the tab joins it (its window closes, being empty).
        d.follow = null;
        this.moveTabs(d.ids, over, undefined, d.group);
        return;
      }
      if (!d.follow.mw.win.isDestroyed()) d.follow.mw.win.setPosition(...this.followPos(pt, d));
      return;
    }

    if (!this.inStrip(holder, pt)) {
      const over = this.stripUnder(pt, holder);
      if (over) return this.moveTabs(d.ids, over, undefined, d.group);
      // Pulled out of the strip: a new window holds it, under the pointer.
      const [x, y] = this.followPos(pt, d);
      const prev = this.override;
      this.override = holder;
      try {
        d.follow = this.newWindow({ tabs: d.ids, group: d.group, pos: { x, y }, inactive: true });
      } finally {
        this.override = prev;
      }
      return;
    }

    // Along the strip: the tab moves to where the pointer is (a group stays put).
    if (d.ids.length !== 1 || d.busy) return;
    d.busy = true;
    const id = d.ids[0];
    const b = holder.mw.win.getContentBounds();
    void this.stripIndex(holder, id, pt.x - b.x, pt.y - b.y).then((i) => {
      d.busy = false;
      if (this.drag !== d || i == null || !holder.tabs.has(id) || holder.tabs.indexOf(id) === i) return;
      holder.tabs.move(id, i);
    });
  }

  /** Where a window that follows the pointer goes: the dragged tab stays under it. */
  private followPos(pt: Electron.Point, d: TabDrag): [number, number] {
    // In a fresh window the tab is the first in the strip (8px in), or the first in the column.
    const vertical = this.getPrefs().verticalTabs;
    const ox = (vertical ? 6 : 8) + d.grab.x;
    const oy = (vertical ? CHROME_H + 8 : 4) + d.grab.y;
    return [Math.round(pt.x - ox), Math.round(pt.y - oy)];
  }

  /** Is the pointer on (or near) `w`'s tab strip / vertical tabs column? */
  private inStrip(w: Win, pt: Electron.Point): boolean {
    const win = w.mw.win;
    if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false;
    const b = win.getContentBounds();
    const x = pt.x - b.x;
    const y = pt.y - b.y;
    if (x < 0 || x >= b.width) return false;
    if (this.getPrefs().verticalTabs) return y >= TAB_ROW_H && y < b.height && x < VTABS_W + STRIP_SLACK;
    return y >= -STRIP_SLACK / 2 && y < TAB_ROW_H + STRIP_SLACK;
  }

  /** The window (other than `except`) whose strip is under the pointer; the focused one wins. */
  private stripUnder(pt: Electron.Point, except: Win): Win | null {
    const order = [...this.wins].reverse().sort((a, b) => Number(b === this.focused) - Number(a === this.focused));
    return order.find((w) => w !== except && this.inStrip(w, pt)) ?? null;
  }

  /** Strip position for `id` at the pointer (window content coordinates), asked of the chrome UI. */
  private async stripIndex(w: Win, id: number, x?: number, y?: number): Promise<number | null> {
    if (x == null || y == null) {
      const pt = screen.getCursorScreenPoint();
      const b = w.mw.win.getContentBounds();
      x = pt.x - b.x;
      y = pt.y - b.y;
    }
    try {
      const i: unknown = await w.chrome.webContents.executeJavaScript(`window.broDropIndex?.(${Math.round(x)}, ${Math.round(y)}, ${Number(id)})`);
      return typeof i === 'number' && Number.isInteger(i) && i >= 0 ? i : null;
    } catch {
      return null;
    }
  }

  /** Screen-share invisibility is all or nothing: every window follows. */
  setCaptureHidden(hidden: boolean): void {
    for (const w of this.wins) w.mw.setCaptureHidden(hidden);
  }

  toggleCaptureHidden(): void {
    this.setCaptureHidden(!this.mw.getCaptureHidden());
  }

  /** Boss key: hide every window at once, or bring them all back. */
  toggleHiddenAll(): void {
    const anyVisible = this.wins.some((w) => w.mw.win.isVisible());
    for (const w of this.wins) {
      if (anyVisible) w.mw.win.hide();
      else w.mw.win.show();
    }
    if (!anyVisible) this.mw.win.focus();
  }

  /** Bring the window in use forward (another app opened a link, dock click). */
  reveal(): void {
    if (!this.wins.length) return;
    const win = this.mw.win;
    if (!win.isVisible()) win.show(); // hidden by the boss key
    if (win.isMinimized()) win.restore();
    win.focus();
  }

  /** The app is quitting: every window's tabs are saved, whatever order they close in. */
  prepareQuit(): void {
    if (this.closing) return;
    this.autosave();
    this.closing = true;
  }

  // --- Sessions: every one tabs use gets downloads + offline + plugin hooks -----

  private wire(s: Session, ctx: SessionInfo): void {
    if (this.wired.has(s)) return;
    this.wired.add(s);
    this.wiredInfo.set(s, ctx);
    this.downloads.attach(s, ctx);
    this.offline.attach(s, ctx.partition);
    for (const hook of this.sessionHooks) this.runHook(() => hook(s, ctx));
  }

  // --- Plugin host hooks ---------------------------------------------------------

  /** MainContext.onSession: run now for every wired session, and for each one wired later. */
  onSession(hook: (s: Session, info: SessionInfo) => void): void {
    this.sessionHooks.push(hook);
    for (const [s, info] of this.wiredInfo) this.runHook(() => hook(s, info));
  }

  /** MainContext.onStarted: run once the first window is shown (now, if it already is). */
  onStarted(hook: () => void): void {
    if (this.started) this.runHook(hook);
    else this.startHooks.push(hook);
  }

  /** MainContext.onWindow: run now for every open window, and for each one opened later. */
  onWindow(hook: (win: BrowserWindow) => void): void {
    this.windowHooks.push(hook);
    for (const w of this.wins) this.runHook(() => hook(w.mw.win));
  }

  /** MainContext.onCommand: a plugin says what its shortcut / palette command does. */
  onCommand(id: CommandId, handler: () => void): void {
    this.pluginCommands.set(id, handler);
  }

  runPluginCommand(id: CommandId): void {
    const handler = this.pluginCommands.get(id);
    if (handler) this.runHook(handler);
  }

  /** MainContext.activePage: the page on screen in the window in use. */
  activePage(): { url: string; private: boolean } | null {
    const wc = this.tabs.activeWebContents;
    if (!wc || wc.isDestroyed()) return null;
    return { url: wc.getURL(), private: !!this.contextOf(wc)?.private };
  }

  /** A plugin hook that throws must never take the browser down with it. */
  private runHook(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      console.error('[plugins] hook failed', e);
    }
  }

  // --- Plugin surfaces -----------------------------------------------------------

  /** Called by the plugin host for every plugin whose manifest has a surface. */
  addSurface(spec: SurfaceSpec): void {
    this.surfaces.set(spec.mode, spec);
  }

  /** Surface on screen in the window in use. */
  getMode(): string {
    return this.cur.mode;
  }

  /** Show one surface in the window in use: 'browse' = the tabs, anything else = that plugin's panel. */
  setMode(mode: string): void {
    if (mode !== 'browse' && !this.surfaces.has(mode)) return;
    const w = this.cur;
    w.mode = mode;
    this.closeOverlay();

    for (const [id, spec] of this.surfaces) {
      const on = id === mode;
      let view = w.surfaceViews.get(id);
      if (on && !view) {
        view = this.makePanel(w, join(UI_DIR, spec.html));
        w.surfaceViews.set(id, view);
      }
      if (!view) continue;
      if (on) {
        w.mw.win.contentView.addChildView(view); // raise above the tabs
        view.setBounds(this.tabRegion(w));
        view.webContents.focus();
      }
      view.setVisible(on);
    }

    if (mode === 'browse') w.tabs.layout();
    this.sendTo(w, Event.ModeChanged, mode);
  }

  /** Browsing actions (new tab, open a link…) bring the tabs back into view. */
  showBrowse(): void {
    if (this.cur.mode !== 'browse') this.setMode('browse');
  }

  private makePanel(w: Win, htmlPath: string): WebContentsView {
    const view = new WebContentsView({
      webPreferences: { preload: BRIDGE_PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    w.mw.win.contentView.addChildView(view);
    view.webContents.on('context-menu', (_e, params) => showUiContextMenu(view.webContents, params, w.mw.win));
    // Page commands act on the tab behind the panel; the panel keeps those keys
    // (Ctrl+S save, Ctrl+F, Ctrl+P…) for its own use.
    this.shortcuts.attach(view.webContents, PANEL_KEEPS);
    void view.webContents.loadFile(htmlPath);
    return view;
  }

  /** Re-raise whatever must sit above the tab views: the visible plugin panel, then an open overlay. */
  private raiseOnTop(w: Win): void {
    const panel = w.mode === 'browse' ? undefined : w.surfaceViews.get(w.mode);
    for (const v of [panel, w.open]) if (v) w.mw.win.contentView.addChildView(v);
  }

  /** A profile's session, wired on first use (extensions too). */
  private profileSession(id: string): Session {
    const profileId = this.profiles.valid(id);
    const s = this.profiles.session(profileId);
    if (!this.wired.has(s)) {
      this.wire(s, { private: false, profileId, partition: this.profiles.partition(profileId) });
      this.extensions?.ensure(profileId);
    }
    return s;
  }

  // --- Profiles ------------------------------------------------------------------

  /** Bookmarks + history of the current profile. */
  get library(): Library {
    return this.libraryFor(this.currentProfile());
  }

  private currentProfile(): string {
    return this.wins.length ? this.tabs.currentProfile : this.profiles.current;
  }

  private libraryFor(id: string): Library {
    const profileId = this.profiles.valid(id);
    let lib = this.libraries.get(profileId);
    if (!lib) {
      // Only the profile on screen talks to the Library page.
      lib = new Library((ch, p) => {
        if (profileId === this.currentProfile()) this.send(ch, p);
      }, profileId);
      this.libraries.set(profileId, lib);
    }
    return lib;
  }

  profilesState(): ProfilesState {
    return { profiles: this.profiles.list(), current: this.currentProfile() };
  }

  /** The active tab moved to another profile → Library + switcher follow it. */
  private syncProfile(): void {
    const current = this.currentProfile();
    if (current === this.shownProfile) return;
    this.shownProfile = current;
    this.profiles.setCurrent(current);
    this.send(Event.ProfilesChanged, this.profilesState());
    this.send(Event.BookmarksChanged, this.library.getBookmarks());
    this.send(Event.HistoryChanged, this.library.getHistory());
  }

  createProfile(name: string, color: string): string {
    const p = this.profiles.create(name, color);
    this.send(Event.ProfilesChanged, this.profilesState());
    this.newTabInProfile(p.id);
    return p.id;
  }

  updateProfile(id: string, patch: { name?: string; color?: string }): void {
    this.profiles.update(id, patch);
    this.send(Event.ProfilesChanged, this.profilesState());
    for (const w of this.wins) this.sendTo(w, Event.TabsChanged, w.tabs.list());
  }

  removeProfile(id: string): boolean {
    if (id === DEFAULT_PROFILE || !this.profiles.get(id)) return false;
    for (const w of this.wins) w.tabs.closeProfileTabs(id);
    this.downloads.dropProfile(id);
    this.libraries.get(id)?.flush();
    this.libraries.delete(id);
    const ok = this.profiles.remove(id);
    this.shownProfile = '';
    this.syncProfile();
    this.send(Event.ProfilesChanged, this.profilesState());
    return ok;
  }

  newTabInProfile(id: string): void {
    this.closeOverlay();
    this.tabs.newTab(undefined, { profileId: this.profiles.valid(id) });
    this.focusOmnibox();
  }

  /** Native menu under the profile button: switch (= new tab in that profile), private tab, manage. */
  showProfileMenu(): void {
    const current = this.currentProfile();
    const menu = Menu.buildFromTemplate([
      ...this.profiles.list().map((p) => ({
        label: p.name,
        type: 'radio' as const,
        checked: p.id === current,
        click: () => this.newTabInProfile(p.id),
      })),
      { type: 'separator' },
      { label: 'New private tab', click: () => this.shortcuts.run('tab.newPrivate') },
      { label: 'Manage profiles…', click: () => this.openSettingsAt('profiles') },
    ]);
    menu.popup({ window: this.mw.win });
  }

  /** Cookies/cache actions in Settings apply to the profile on screen. */
  currentSession(): Session {
    return this.profileSession(this.currentProfile());
  }

  // --- Overlays ------------------------------------------------------------

  toggleSettings(): void {
    this.toggleOverlay(this.settings);
  }
  closeSettings(): void {
    this.closeOverlay();
  }
  toggleLibrary(): void {
    this.toggleOverlay(this.libraryView);
  }
  closeLibrary(): void {
    this.closeOverlay();
  }

  /** Open Settings scrolled to a section. */
  openSettingsAt(section: string): void {
    if (this.open !== this.settings) this.toggleOverlay(this.settings);
    void this.settings.webContents
      .executeJavaScript(`document.getElementById(${JSON.stringify(section)})?.scrollIntoView()`)
      .catch(() => {});
  }

  /** Open the Library on a given view (unlike toggle, never closes it). */
  /** Open a Library view as a page in a tab (Ctrl/Cmd+J → bro://downloads), like Chrome. */
  openLibraryTab(view: LibraryView): void {
    this.closeOverlay();
    this.tabs.openLibrary(view);
  }

  openLibrary(view: LibraryView): void {
    this.libraryView.webContents.send(Event.LibraryView, view);
    if (this.open !== this.libraryView) this.toggleOverlay(this.libraryView);
  }

  private toggleOverlay(view: WebContentsView): void {
    if (this.open === view) {
      this.closeOverlay();
    } else {
      if (this.open) this.open.setVisible(false);
      this.open = view;
      this.mw.win.contentView.addChildView(view); // raise to top
      view.setBounds(this.tabRegion());
      view.setVisible(true);
      view.webContents.focus();
    }
  }

  private closeOverlay(): void {
    if (!this.open) return;
    this.open.setVisible(false);
    this.open = null;
    this.chrome.webContents.focus();
  }

  focusOmnibox(): void {
    this.focusOmniboxIn(this.cur);
  }

  private focusOmniboxIn(w: Win): void {
    const prev = this.override;
    this.override = w;
    try {
      this.closeOverlay();
      w.chrome.webContents.send(Event.FocusOmnibox);
      w.chrome.webContents.focus();
    } finally {
      this.override = prev;
    }
  }

  /** Right-click on a tab in the strip: Chrome's tab menu (plus split view and sleep). */
  showTabMenu(id: number): void {
    const tabs = this.tabs;
    const list = tabs.list();
    const state = list.find((t) => t.id === id);
    if (!state) return;
    const sc = this.shortcuts;
    const keys = (cmd: CommandId) => ({ accelerator: sc.accelFor(cmd), registerAccelerator: false });
    const at = list.indexOf(state);
    const active = list.find((t) => t.active);
    const partner = tabs.splitPartner(id);
    const groups = tabs.groupList().filter((g) => g.id !== state.group?.id);
    const groupLabel = (name: string, color: string) => `${name || 'Unnamed group'} (${color})`;

    const template: MenuItemConstructorOptions[] = [
      { label: 'New tab to the right', click: () => tabs.newTab(undefined, { afterId: id, private: state.private, profileId: state.profileId }) },
      state.pinned
        ? { label: 'Add tab to group', enabled: false }
        : {
            label: 'Add tab to group',
            submenu: [
              { label: 'New group', ...keys('tab.group'), click: () => this.groupTab(id) },
              ...(groups.length ? [{ type: 'separator' as const }] : []),
              ...groups.map((g) => ({ label: groupLabel(g.name, g.color), click: () => tabs.addToGroup(id, g.id) })),
            ],
          },
      ...(state.group ? [{ label: 'Remove from group', click: () => tabs.removeFromGroup(id) }] : []),
      { type: 'separator' },
      { label: 'Reload', ...keys('nav.reload'), click: () => tabs.reload(id) },
      { label: 'Duplicate', ...keys('tab.duplicate'), click: () => tabs.duplicate(id) },
      { label: 'Move tab to new window', enabled: list.length > 1, click: () => this.moveToWindow({ tab: id }, 'new') },
      ...this.moveToMenu({ tab: id }),
      { label: state.pinned ? 'Unpin' : 'Pin', ...keys('tab.pin'), click: () => tabs.setPinned(id, !state.pinned) },
      { label: state.muted ? 'Unmute site' : 'Mute site', ...keys('tab.mute'), click: () => tabs.setMuted(id, !state.muted) },
      partner != null
        ? { label: 'Exit split view', ...keys('tab.split'), click: () => tabs.unsplit() }
        : active && active.id !== id
          ? { label: 'Open in split view with current tab', click: () => tabs.splitWith(active.id, id) }
          : { label: 'Open in split view', ...keys('tab.split'), click: () => tabs.toggleSplit() },
      { label: 'Put to sleep', ...keys('tab.sleep'), enabled: !state.active && !state.sleeping && partner == null, click: () => tabs.sleep(id) },
      ...this.sendToMenu(state.private ? '' : state.url, state.title),
      { type: 'separator' },
      { label: 'Close', ...keys('tab.close'), click: () => tabs.closeTab(id) },
      { label: 'Close other tabs', enabled: list.some((t) => t.id !== id && !t.pinned), click: () => tabs.closeOthers(id) },
      { label: 'Close tabs to the right', enabled: list.slice(at + 1).some((t) => !t.pinned), click: () => tabs.closeToRight(id) },
      { type: 'separator' },
      { label: 'Reopen closed tab', ...keys('tab.reopenClosed'), enabled: tabs.canReopen, click: () => tabs.reopenClosed() },
    ];
    Menu.buildFromTemplate(template).popup({ window: this.mw.win });
  }

  /** "Send to Pixel 9": a page to a paired phone, which opens it the next time it syncs. */
  private sendToMenu(url: string, title: string): MenuItemConstructorOptions[] {
    if (!/^https?:/i.test(url)) return [];
    return this.sync.devices().map((d) => ({
      label: `Send to ${d.name}`,
      click: () => {
        if (this.sync.sendTab(d.id, url, title)) this.notice(`Sent. It opens on ${d.name} the next time Bro is open there.`);
      },
    }));
  }

  /** Put a tab in a new group and let the user name it straight away (Chrome does this). */
  groupTab(id = this.tabs.list().find((t) => t.active)?.id): void {
    if (id == null) return;
    const groupId = this.tabs.newGroup(id);
    if (groupId) this.editGroupName(groupId);
  }

  /** Put the group's chip into rename mode (the chrome UI needs keyboard focus for that). */
  private editGroupName(groupId: string): void {
    this.closeOverlay(); // also focuses the chrome UI
    this.chrome.webContents.send(Event.TabGroupEdit, groupId);
  }

  /** Right-click on a group's chip. */
  showGroupMenu(groupId: string): void {
    const g = this.tabs.groupList().find((x) => x.id === groupId);
    if (!g) return;
    const tabs = this.tabs;
    Menu.buildFromTemplate([
      { label: 'New tab in group', click: () => tabs.newTabInGroup(groupId) },
      { label: 'Rename group…', click: () => this.editGroupName(groupId) },
      {
        label: 'Colour',
        submenu: Object.keys(GROUP_COLORS).map((c) => ({
          label: c[0].toUpperCase() + c.slice(1),
          type: 'radio' as const,
          checked: g.color === c,
          click: () => tabs.updateGroup(groupId, { color: c }),
        })),
      },
      { label: g.collapsed ? 'Expand group' : 'Collapse group', click: () => tabs.toggleGroup(groupId) },
      { type: 'separator' },
      {
        label: 'Move group to new window',
        enabled: tabs.groupTabIds(groupId).length < tabs.count,
        click: () => this.moveToWindow({ group: groupId }, 'new'),
      },
      ...this.moveToMenu({ group: groupId }),
      { type: 'separator' },
      { label: 'Ungroup', click: () => tabs.ungroup(groupId) },
      { label: 'Close group', click: () => tabs.closeGroup(groupId) },
    ]).popup({ window: this.mw.win });
  }

  // --- Reader view + picture-in-picture --------------------------------------

  /** Reader view on/off for a tab (default: the active one). */
  async toggleReader(tabId?: number): Promise<void> {
    const id = tabId ?? this.tabs.list().find((t) => t.active)?.id;
    const tabs = (id != null && this.winOfTab(id)?.tabs) || this.tabs;
    const wc = id == null ? undefined : tabs.webContentsFor(id);
    if (id == null || !wc || wc.isDestroyed()) return;
    const source = tabs.readerSource(id);
    if (source) {
      // Leave: Back if the article is right behind us (keeps its scroll position), else load it.
      const nav = wc.navigationHistory;
      const prev = nav.canGoBack() ? nav.getEntryAtIndex(nav.getActiveIndex() - 1) : null;
      if (prev?.url === source) nav.goBack();
      else void wc.loadURL(source).catch(() => {});
      return;
    }
    const page = wc.getURL();
    if (!/^https?:/i.test(page)) return this.notice('Reader view works on web pages');
    try {
      const article = await extractArticle(wc);
      const url = article && readerUrl(article, page);
      if (!article) return this.notice('No article found on this page for Reader view');
      if (!url) return this.notice('This article is too long for Reader view');
      if (wc.isDestroyed() || wc.getURL() !== page) return; // the user moved on meanwhile
      tabs.showReader(id, url, page);
    } catch (e) {
      console.warn('[bro] reader view failed:', e);
      this.notice('Reader view couldn’t read this page');
    }
  }

  /** Float the page's video (or bring it back). */
  async pip(wc = this.tabs.activeWebContents): Promise<void> {
    if (!wc || wc.isDestroyed()) return;
    const msg = await togglePip(wc).catch(() => 'Picture-in-picture failed');
    if (msg) this.notice(msg);
  }

  /** A short message in the toolbar (e.g. "No video on this page"). */
  notice(text: string): void {
    this.chrome.webContents.send(Event.Notice, text);
  }

  // --- Command palette / tab search ---------------------------------------------

  showPalette(mode: PaletteMode): void {
    this.palette.toggle(mode);
  }

  paletteData(): PaletteData {
    const lib = this.library;
    return {
      mode: 'all',
      tabs: this.tabs.list(),
      closed: this.tabs.closedTabs(),
      commands: COMMANDS.filter((c) => c.id !== 'app.palette' && this.shortcuts.isAvailable(c.id)).map((c) => ({
        id: c.id,
        label: c.label,
        keys: this.shortcuts.accelFor(c.id) ?? '',
      })),
      bookmarks: lib.getBookmarks().map((b) => ({ url: b.url, title: b.title })),
      history: lib.getHistory().slice(0, 400).map((h) => ({ url: h.url, title: h.title })),
    };
  }

  // --- Sidebar web panels -----------------------------------------------------------

  /** Dock the active tab's site in the sidebar. */
  addPanel(): void {
    const info = this.tabs.activeInfo();
    if (!info || !/^https?:/i.test(info.url)) return this.notice('Open a website first, then add it to the sidebar');
    if (!this.getPrefs().sidebar) this.setPrefs({ sidebar: true });
    this.panels.add(info.url, info.title);
  }

  showPanelMenu(id: string): void {
    const p = this.panels.list().find((x) => x.id === id);
    if (!p) return;
    Menu.buildFromTemplate([
      { label: p.title, enabled: false },
      { type: 'separator' },
      { label: 'Reload', click: () => this.panels.reload(id) },
      { label: 'Back to home page', click: () => this.panels.home(id) },
      { label: 'Open in a tab', click: () => this.tabs.newTab(p.url, { profileId: DEFAULT_PROFILE }) },
      { type: 'separator' },
      { label: 'Move up', click: () => this.panels.shift(id, -1) },
      { label: 'Move down', click: () => this.panels.shift(id, 1) },
      { label: 'Remove from sidebar', click: () => this.panels.remove(id) },
      { type: 'separator' },
      { label: 'Hide sidebar', click: () => this.setPrefs({ sidebar: false }) },
    ]).popup({ window: this.mw.win });
  }

  /** Bookmark (or un-bookmark) the active tab — used by Ctrl/Cmd+D. */
  bookmarkActiveTab(): void {
    const info = this.tabs.activeInfo();
    if (info) this.library.toggleBookmark(info.url, info.title);
  }

  // --- Save for offline --------------------------------------------------------

  /** Save a tab (default: the active one) for offline: page snapshot and/or its videos. */
  saveOffline(what: OfflineWhat, wc = this.tabs.activeWebContents, mediaUrl?: string): void {
    const ctx = wc && this.contextOf(wc);
    if (!wc || !ctx || !/^https?:/i.test(wc.getURL())) return;
    const partition = ctx.private ? PRIVATE_PARTITION : this.profiles.partition(ctx.profileId);
    this.offline.save(wc, { private: ctx.private, profileId: ctx.profileId, partition }, what, mediaUrl);
  }

  /** Native menu under the toolbar's "Save for offline" button. */
  showOfflineMenu(): void {
    const wc = this.tabs.activeWebContents;
    const url = wc?.getURL() ?? '';
    const web = /^https?:/i.test(url);
    const prefs = this.getPrefs();
    const tools = this.videoTools.getState();
    const playlist = web && /[?&]list=|\/playlist|\/course/i.test(url);
    const quality = VIDEO_QUALITIES.find(([q]) => q === prefs.videoQuality)?.[1].split(' — ')[0] ?? '720p HD';
    const menu = Menu.buildFromTemplate([
      { label: `Save page + video (${quality})`, enabled: web, click: () => this.saveOffline('page+video') },
      { label: 'Save video only', enabled: web, click: () => this.saveOffline('video') },
      { label: 'Save page only', enabled: web, click: () => this.saveOffline('page') },
      ...(playlist ? [{ label: 'Save the whole playlist / course', click: () => this.saveOffline('playlist') }] : []),
      { type: 'separator' },
      {
        label: 'Video quality',
        submenu: VIDEO_QUALITIES.map(([q, label]) => ({
          label,
          type: 'radio' as const,
          checked: prefs.videoQuality === q,
          click: () => this.setPrefs({ videoQuality: q }),
        })),
      },
      { label: 'Save English subtitles', type: 'checkbox', checked: prefs.videoSubtitles, click: () => this.setPrefs({ videoSubtitles: !prefs.videoSubtitles }) },
      { type: 'separator' },
      { label: 'Offline library (Ctrl+Shift+J)', click: () => this.openLibraryTab('offline') },
      ...(!tools.ready && !tools.installing
        ? [{ label: 'The first video save fetches the video tools (~50 MB, once)', enabled: false }]
        : []),
    ]);
    menu.popup({ window: this.mw.win });
  }

  // --- Find in page ----------------------------------------------------------

  showFind(): void {
    this.closeOverlay();
    this.chrome.webContents.send(Event.FindShow);
    this.chrome.webContents.focus();
  }

  find(p: FindPayload): void {
    this.lastFind = p.text;
    this.tabs.find(p);
  }

  /** F3 / Shift+F3: repeat the last search, or open the find bar if there is none. */
  findAgain(forward: boolean): void {
    if (!this.lastFind) return this.showFind();
    this.tabs.find({ text: this.lastFind, forward, newSession: false });
  }

  stopFind(): void {
    this.tabs.stopFind();
  }

  // --- Sessions --------------------------------------------------------------

  saveSession(name: string): void {
    this.sessions.save(name, this.snapshotAll());
  }

  /** Every window's tabs, window after window (saved sessions, data export). */
  snapshotAll(): SessionTab[] {
    return this.wins.flatMap((w) => w.tabs.snapshot().tabs);
  }

  /** The tab a page belongs to, in whichever window. */
  private contextOf(wc: WebContents): TabContext | undefined {
    for (const w of this.wins) {
      const ctx = w.tabs.contextOf(wc);
      if (ctx) return ctx;
    }
    return undefined;
  }

  /** Ctrl/Cmd+Shift+D: snapshot all tabs under a dated name, then show the list. */
  saveSessionNow(): void {
    const stamp = new Date().toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    this.saveSession(`Session ${stamp}`);
    this.openLibrary('sessions');
  }

  openSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.closeOverlay();
    this.tabs.restore(s.tabs, 0);
  }

  /** URLs handed over before the first tab exists; null once the window has loaded. */
  private pendingUrls: string[] | null = [];

  /** Open external links (command line, another app clicking a link) in new tabs. */
  openUrls(urls: string[]): void {
    if (!urls.length) return;
    if (this.pendingUrls) {
      this.pendingUrls.push(...urls);
      return;
    }
    this.closeOverlay();
    for (const url of urls) this.tabs.newTab(url);
  }

  private autosave(): void {
    if (this.closing || !this.wins.length) return;
    const [first, ...others] = this.wins.map((w) => w.tabs.snapshot()).filter((t) => t.tabs.length);
    if (!first) return this.sessions.setLast({ tabs: [], active: 0 });
    this.sessions.setLast({ ...first, windows: others.length ? others : undefined });
  }

  // --- Custom shortcuts ------------------------------------------------------

  private runCustom(s: CustomShortcut): void {
    if (s.global) {
      // Fired from another app: bring Bro forward to show the result.
      if (!this.mw.win.isVisible()) this.mw.win.show();
      this.mw.win.focus();
    }
    this.closeOverlay();
    if (s.newTab) this.tabs.newTab(s.target);
    else this.tabs.navigate(s.target);
  }

  // --- Persisted settings ----------------------------------------------------

  getPrefs(): Prefs {
    return { ...DEFAULT_PREFS, ...this.prefs.get() };
  }

  setPrefs(p: Partial<Prefs>): void {
    const next = this.getPrefs();
    if (p.startup === 'restore' || p.startup === 'newtab') next.startup = p.startup;
    if (typeof p.downloadDir === 'string') next.downloadDir = p.downloadDir;
    if (typeof p.askWhereToSave === 'boolean') next.askWhereToSave = p.askWhereToSave;
    if (typeof p.downloadConnections === 'number' && Number.isFinite(p.downloadConnections)) {
      next.downloadConnections = Math.min(16, Math.max(1, Math.round(p.downloadConnections)));
    }
    if (typeof p.maxDownloads === 'number' && Number.isFinite(p.maxDownloads)) {
      next.maxDownloads = Math.min(10, Math.max(1, Math.round(p.maxDownloads)));
    }
    if (typeof p.downloadSpeedLimit === 'number' && SPEED_LIMITS.includes(p.downloadSpeedLimit)) next.downloadSpeedLimit = p.downloadSpeedLimit;
    const hours = p.downloadHours;
    if (hours && isTime(hours.from) && isTime(hours.to)) next.downloadHours = { on: hours.on === true, from: hours.from, to: hours.to };
    if (typeof p.torrents === 'boolean') next.torrents = p.torrents;
    if (typeof p.videoQuality === 'number' && VIDEO_QUALITIES.some(([q]) => q === p.videoQuality)) next.videoQuality = p.videoQuality;
    if (typeof p.videoSubtitles === 'boolean') next.videoSubtitles = p.videoSubtitles;
    if (typeof p.screenshotGuard === 'boolean') next.screenshotGuard = p.screenshotGuard;
    if (typeof p.verticalTabs === 'boolean') next.verticalTabs = p.verticalTabs;
    if (typeof p.sidebar === 'boolean') next.sidebar = p.sidebar;
    if (typeof p.tabSleepMinutes === 'number' && SLEEP_CHOICES.includes(p.tabSleepMinutes)) next.tabSleepMinutes = p.tabSleepMinutes;
    const relayout = next.verticalTabs !== this.getPrefs().verticalTabs || next.sidebar !== this.getPrefs().sidebar;
    if (!next.sidebar) this.panels.close();
    this.prefs.set(next);
    if (relayout) for (const w of this.wins) this.layout(w);
    this.send(Event.PrefsChanged, next);
    this.screenshotGuard.setEnabled(next.screenshotGuard); // Linux screenshot guard on/off
    this.downloads.setSpeedLimit(next.downloadSpeedLimit);
    this.downloads.tick(); // a higher limit or other hours: start or hold downloads right away
  }

  // --- Downloads ---------------------------------------------------------------

  /** Downloads page → "New download": a web address or a magnet link, in the profile on screen. */
  addDownload(raw: string): string | null {
    const url = raw.trim();
    if (/^magnet:/i.test(url)) return this.openMagnet(url);
    if (!/^https?:\/\/\S+$/i.test(url)) return 'Paste a web address (https://…) or a magnet link.';
    this.currentSession().downloadURL(url);
    return null;
  }

  /** A magnet link was clicked or typed. `wc` = the tab it came from (private tabs stay private). */
  openMagnet(url: string, wc?: WebContents): string | null {
    if (!this.getPrefs().torrents) {
      void shell.openExternal(url).catch(() => {}); // the system's torrent app
      return null;
    }
    const ctx = wc && this.contextOf(wc);
    const isPrivate = !!ctx?.private;
    const profileId = ctx?.profileId ?? this.currentProfile();
    const err = this.downloads.addTorrent(url, {
      private: isPrivate,
      profileId,
      partition: isPrivate ? PRIVATE_PARTITION : this.profiles.partition(profileId),
    });
    if (!err && wc) this.openLibraryTab('downloads'); // show it, like a download starting
    return err;
  }

  // --- Layout --------------------------------------------------------------

  /**
   * The area tabs (and Settings/Library) get: below the top bar, right of the vertical
   * tabs column, left of the sidebar rail and any open web panel.
   */
  private tabRegion(w: Win = this.cur) {
    const [width, h] = w.mw.win.getContentSize();
    const prefs = this.getPrefs();
    const left = prefs.verticalTabs ? VTABS_W : 0;
    const rail = prefs.sidebar ? RAIL_W : 0;
    const panel = prefs.sidebar && this.panels?.isOpenIn(w.mw.win) ? Math.min(PANEL_W, Math.max(0, width - left - rail - 320)) : 0;
    return { x: left, y: CHROME_H, width: Math.max(0, width - left - rail - panel), height: Math.max(0, h - CHROME_H) };
  }

  private layout(w: Win = this.cur): void {
    if (w.mw.win.isDestroyed()) return;
    const [width, h] = w.mw.win.getContentSize();
    // The chrome UI fills the window *under* every other view: the top bar, the vertical
    // tabs column, the sidebar rail and the split-view divider are the parts left uncovered.
    w.chrome.setBounds({ x: 0, y: 0, width, height: h });
    const r = this.tabRegion(w);
    w.tabs.layout();
    if (w.open) w.open.setBounds(r);
    w.surfaceViews.get(w.mode)?.setBounds(r);
    const panelW = width - (this.getPrefs().sidebar ? RAIL_W : 0) - (r.x + r.width);
    this.panels?.layout(w.mw.win, panelW > 0 ? { x: r.x + r.width, y: CHROME_H, width: panelW, height: r.height } : null);
    w.palette.place();
    this.sendLayout(w);
  }

  private sendLayout(w: Win): void {
    const p = this.getPrefs();
    const state: LayoutState = { verticalTabs: p.verticalTabs, sidebar: p.sidebar, splitX: w.splitX };
    if (!w.chrome.webContents.isDestroyed()) w.chrome.webContents.send(Event.Layout, state);
  }

  /** To every window — used by core AND by plugins (sendToUi). */
  send(channel: string, payload?: unknown): void {
    for (const w of this.wins) this.sendTo(w, channel, payload);
  }

  /** To one window's UI: its chrome bar, overlays, plugin panels and Library tabs (bro://downloads, bro://offline…). */
  private sendTo(w: Win, channel: string, payload: unknown): void {
    for (const v of [w.chrome, ...w.overlays, ...w.surfaceViews.values()]) {
      if (!v.webContents.isDestroyed()) v.webContents.send(channel, payload);
    }
    for (const wc of w.tabs?.internalWebContents() ?? []) wc.send(channel, payload);
  }

  /** Persist pending writes and release global hotkeys (window closed / app quitting). */
  flush(): void {
    this.sync.dispose();
    this.prefs.flush();
    for (const lib of this.libraries.values()) lib.flush();
    this.sessions.flush();
    this.search.flush();
    this.profiles.flush();
    this.downloads.flush();
    this.offline.flush();
    this.cleanShare.dispose();
    this.screenshotGuard.dispose();
    clearInterval(this.sleepTimer);
    this.panels.dispose();
    this.shortcuts.dispose();
  }
}
