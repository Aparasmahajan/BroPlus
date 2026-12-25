import { app, BrowserWindow, components, ipcMain, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MainWindow } from './window';
import { Browser } from './browser';
import { registerIpc } from './ipc';
import { buildMenu } from './menu';
import { initAutoUpdate } from './updater';
import type { MainContext, PluginInfo } from '../core/plugin';
import { activePlugins } from '../generated/active-plugins';

// Portable install (e.g. a USB stick): keep ALL state — Chromium's profile,
// cookies, extensions, Bro's JSON stores, API collections, the proxy CA — in one
// folder. Must happen before 'ready'.
const portableDir = process.env.BRO_PLUS_CONFIG_DIR?.trim();
if (portableDir) app.setPath('userData', portableDir);

// Look like plain Chrome (as Brave does): sites such as Netflix and Google sign-in turn
// away user agents carrying "Electron/…" or an unknown app token.
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|bro-plus|bro-browser)\/\S+/g, '');

/**
 * Links in a command line: what the desktop passes when Bro is the default browser
 * (`bro-browser %U`) or someone runs `bro-browser https://…` / `bro-browser page.html`.
 * Switches and the app path itself (`electron .` in development) are skipped.
 */
function urlsFromArgv(argv: string[], cwd = process.cwd()): string[] {
  const out: string[] = [];
  for (const arg of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!arg || arg.startsWith('-')) continue;
    if (/^(https?|file):/i.test(arg)) {
      out.push(arg);
      continue;
    }
    const file = path.resolve(cwd, arg);
    try {
      if (fs.statSync(file).isFile()) out.push(pathToFileURL(file).href);
    } catch {
      /* not a file: ignore */
    }
  }
  return out;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let browser: Browser | null = null;
  let launchUrls = urlsFromArgv(process.argv); // consumed by the first window only
  let pluginsRegistered = false;
  // Plugin hooks live here, not on one Browser: on macOS the app outlives its last
  // window and boots a fresh Browser on 'activate'; every hook is replayed there.
  const hooks = {
    window: [] as Parameters<MainContext['onWindow']>[0][],
    session: [] as Parameters<MainContext['onSession']>[0][],
    started: [] as (() => void)[],
    command: [] as Parameters<MainContext['onCommand']>[],
  };
  const services = new Map<string, unknown>();
  const replayHooks = (b: Browser) => {
    for (const h of hooks.window) b.onWindow(h);
    for (const h of hooks.session) b.onSession(h);
    for (const h of hooks.started) b.onStarted(h);
    for (const [id, h] of hooks.command) b.onCommand(id, h);
  };

  const pluginIds = new Set(activePlugins.map((p) => p.manifest.id));
  const pluginInfos: PluginInfo[] = activePlugins.map(({ manifest }) => ({
    id: manifest.id,
    title: manifest.title,
    surface: manifest.surface,
  }));

  /**
   * Plugin host (ARCHITECTURE.md §A): add every build-selected plugin's surface
   * to the browser and let it wire its IPC/engines/hotkeys through MainContext.
   * Plugins register process-wide IPC, so this runs once per app run; a later
   * Browser (macOS re-boot) is reached through `browser` and the replayed hooks.
   * Window capabilities act on the window in use (opacity) or on every window
   * (screen-share hiding is all or nothing).
   */
  const registerPlugins = (b: Browser) => {
    for (const { manifest } of activePlugins) if (manifest.surface) b.addSurface(manifest.surface);
    if (pluginsRegistered) return replayHooks(b);
    pluginsRegistered = true;

    const cur = () => browser ?? b;
    const ctx: MainContext = {
      app,
      get win() {
        return cur().mw.win;
      },
      ipc: ipcMain,
      session: session.defaultSession,
      configDir: app.getPath('userData'),
      onWindow: (hook) => {
        hooks.window.push(hook);
        cur().onWindow(hook);
      },
      onSession: (hook) => {
        hooks.session.push(hook);
        cur().onSession(hook);
      },
      onStarted: (hook) => {
        hooks.started.push(hook);
        cur().onStarted(hook);
      },
      sendToUi: (channel, payload) => browser?.send(channel, payload),
      openTab: (url) => {
        cur().showBrowse();
        cur().tabs.newTab(url);
      },
      activePage: () => cur().activePage(),
      reloadPage: () => cur().tabs.reload(),
      notice: (text) => cur().notice(text),
      openSettings: (section) => cur().openSettingsAt(section),
      onCommand: (id, handler) => {
        hooks.command.push([id, handler]);
        cur().onCommand(id, handler);
      },
      provide: (name, service) => void services.set(name, service),
      lookup: <T,>(name: string) => services.get(name) as T | undefined,
      registerHotkey: (accel, handler) => {
        const ok = cur().shortcuts.addGlobal(accel, handler);
        if (!ok) console.warn(`[plugins] hotkey failed: ${accel}`);
        return ok;
      },
      setCaptureHidden: (h) => cur().setCaptureHidden(h),
      getCaptureHidden: () => cur().mw.getCaptureHidden(),
      setOpacity: (v) => cur().mw.setOpacity(v),
      getOpacity: () => cur().mw.getOpacity(),
      nudgeOpacity: (d) => cur().mw.nudgeOpacity(d),
    };

    for (const plugin of activePlugins) {
      try {
        const r = plugin.registerMain?.(ctx);
        if (r instanceof Promise) r.catch((err) => console.error(`[plugins] "${plugin.manifest.id}" failed:`, err));
      } catch (err) {
        console.error(`[plugins] "${plugin.manifest.id}" registerMain failed:`, err);
      }
    }
    console.log(`[plugins] active: ${[...pluginIds].join(', ') || '(none)'}`);
  };

  const boot = () => {
    const b = new Browser(new MainWindow(), pluginIds);
    browser = b;
    registerPlugins(b);
    registerIpc(b, pluginInfos);
    b.openUrls(launchUrls);
    launchUrls = [];
    buildMenu(b);
    b.shortcuts.onChange = () => buildMenu(b); // keep menu labels in sync with rebinding
    // macOS keeps running without a window; save + release hotkeys once the last
    // window closes so a later re-boot starts clean.
    b.onAllClosed = () => {
      b.flush();
      if (browser === b) browser = null;
    };
  };

  app.on('second-instance', (_e, argv, cwd) => {
    browser?.openUrls(urlsFromArgv(argv, cwd));
    browser?.reveal();
  });

  // castlabs Electron fetches the Widevine CDM on first launch; a page that loads
  // before it is ready sees no DRM at all. Wait for it, but never for long.
  // `components` only exists in castlabs' Electron (Widevine). On upstream Electron it is
  // undefined; start without DRM instead of throwing here and never opening a window.
  const widevine = async (): Promise<void> => {
    if (typeof components?.whenReady !== 'function') {
      console.warn('[bro] Widevine not available: this Electron build has no components API');
      return;
    }
    await Promise.race([
      components.whenReady().then(
        () => undefined,
        (e: unknown) => console.warn('[bro] Widevine not available:', e),
      ),
      new Promise<void>((r) => setTimeout(r, 15_000)),
    ]);
  };

  app.whenReady().then(async () => {
    await widevine().catch((e: unknown) => console.warn('[bro] Widevine check failed:', e));
    boot();
    initAutoUpdate();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) boot();
      else browser?.reveal(); // dock click after the boss key
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Quitting closes the windows one by one: save them all before the first one goes.
  app.on('before-quit', () => {
    browser?.prepareQuit();
  });

  app.on('will-quit', () => {
    browser?.flush();
  });
}
