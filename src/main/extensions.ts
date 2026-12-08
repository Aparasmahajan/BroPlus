import { app, type BrowserWindow, type ContextMenuParams, type Session, type WebContents } from 'electron';
import { join } from 'node:path';
import { ElectronChromeExtensions } from 'electron-chrome-extensions';
import { installChromeWebStore } from 'electron-chrome-web-store';
import type { TabManager } from './tabs';

/** The tabs of every open window, as the extension system needs them. */
export interface ExtensionHost {
  /** The window chrome.tabs.create opens tabs in (the one in use). */
  current(): { tabs: TabManager; win: BrowserWindow };
  /** The window a tab's page is in. */
  find(wc: WebContents): { tabs: TabManager; win: BrowserWindow } | undefined;
  /** Is any window registering a new tab right now? */
  creating(): boolean;
}
import { patchExtension } from './storage-sync-shim';

/**
 * Full Chrome-extension support, including installing straight from the Chrome
 * Web Store — one extension system per profile, created the first time the
 * profile is used.
 *
 *  - `ElectronChromeExtensions` implements the chrome.* APIs (tabs, windows,
 *    browserAction, contextMenus, storage, …) on top of our tabs.
 *  - `installChromeWebStore` injects the "Add to Chrome" flow on
 *    chromewebstore.google.com and loads previously-installed extensions.
 *
 * The default profile keeps extensions in userData/Extensions (where they've
 * always been); other profiles get <their partition folder>/Extensions.
 * Private tabs are never registered (TabManager skips the hooks for them).
 *
 * NOTE: electron-chrome-extensions is distributed under GPL-3.0 (the license we
 * pass below). Keep that in mind for distribution.
 */
export class Extensions {
  private readonly byProfile = new Map<string, ElectronChromeExtensions>();

  constructor(
    private host: ExtensionHost,
    private sessionFor: (profileId: string) => Session,
  ) {}

  /** Keep each profile's extension system in sync with a window's tabs. */
  attach(tabs: TabManager, win: BrowserWindow): void {
    tabs.hooks = {
      onCreated: (wc, p) => this.ensure(p).addTab(wc, win),
      onActivated: (wc, p) => this.ensure(p).selectTab(wc),
      onRemoved: (wc, p) => this.byProfile.get(p)?.removeTab(wc),
    };
  }

  /** The extension system for a profile — created (and its extensions loaded) on first use. */
  ensure(profileId: string): ElectronChromeExtensions {
    const existing = this.byProfile.get(profileId);
    if (existing) return existing;

    const sess = this.sessionFor(profileId);
    const api = new ElectronChromeExtensions({
      license: 'GPL-3.0',
      session: sess,
      // chrome.tabs.create → open a real tab in this profile and hand back its webContents.
      createTab: async (details) => {
        const { tabs, win } = this.host.current();
        const id = tabs.newTab(details.url ?? undefined, { profileId });
        const wc = tabs.webContentsFor(id);
        if (!wc) throw new Error('failed to create tab');
        return [wc, win];
      },
      // chrome.tabs.update({active}) / windows focus → activate that tab.
      selectTab: (tab) => {
        // Echo of a tab we're creating ourselves — TabManager decides what's active.
        if (this.host.creating()) return;
        const at = this.host.find(tab);
        const id = at?.tabs.idForWebContents(tab);
        if (at && id != null) at.tabs.activate(id);
      },
      // chrome.tabs.remove → close that tab.
      removeTab: (tab) => {
        const at = this.host.find(tab);
        const id = at?.tabs.idForWebContents(tab);
        if (at && id != null) at.tabs.closeTab(id);
      },
      // chrome.windows.create gets the window in use.
      createWindow: async () => this.host.current().win,
      removeWindow: () => {
        /* never close the main window on extension request */
      },
    });
    // Needed so <browser-action-list> toolbar icons (crx:// URLs) resolve.
    ElectronChromeExtensions.handleCRXProtocol(sess);
    this.byProfile.set(profileId, api);

    const extensionsPath =
      profileId === 'default' ? join(app.getPath('userData'), 'Extensions') : join(sess.getStoragePath() ?? app.getPath('userData'), 'Extensions');
    // Give extensions a working chrome.storage.sync (Electron has none). Each one is patched as
    // it loads (at startup, on install, on update) and, the first time, loaded again: only an
    // unload drops Chromium's saved background-worker registration, which would otherwise keep
    // starting the unpatched worker for as long as the version stays the same.
    sess.extensions.on('extension-loaded', (_e, ext) => {
      let changed = false;
      try {
        changed = patchExtension(ext.path);
      } catch (e) {
        console.warn(`[extensions] couldn't add sync storage to ${ext.name}`, e);
      }
      if (changed) setImmediate(() => void this.reload(sess, ext));
    });

    void installChromeWebStore({
      session: sess,
      extensionsPath,
      loadExtensions: true,          // restore installed extensions
      allowUnpackedExtensions: true, // allow loading unpacked dev extensions too
    }).catch((e) => console.error(`[extensions] Chrome Web Store setup failed (${profileId})`, e));
    return api;
  }

  /** Load a freshly patched extension again so its new files take effect. */
  private async reload(sess: Session, ext: Electron.Extension): Promise<void> {
    try {
      sess.extensions.removeExtension(ext.id);
      const loaded = await sess.extensions.loadExtension(ext.path);
      if (loaded.manifest.background?.service_worker) {
        await sess.serviceWorkers.startWorkerForScope(`chrome-extension://${loaded.id}`).catch(() => {});
      }
    } catch (e) {
      console.warn(`[extensions] reloading ${ext.name} failed`, e);
    }
  }

  /** Start the default profile's extensions at launch. */
  async init(): Promise<void> {
    this.ensure('default');
  }

  getContextMenuItems(profileId: string, wc: WebContents, params: ContextMenuParams): Electron.MenuItem[] {
    const api = this.byProfile.get(profileId);
    try {
      return api ? api.getContextMenuItems(wc, params) : [];
    } catch (e) {
      console.warn('[extensions] context menu items failed', e); // never block the menu itself
      return [];
    }
  }
}
