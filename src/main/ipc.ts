import { app, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import type { Browser } from './browser';
import { exportData, importData } from './data';
import type { PluginInfo } from '../core/plugin';
import {
  Channel,
  type FindPayload,
  type NavigatePayload,
  type DownloadAction,
  type DownloadPriority,
  type OfflineAction,
  type OfflineWhat,
  type Prefs,
  type SearchConfig,
  type TabDragStart,
} from '../shared/ipc-contract';
import { isCommandId, type CustomShortcut, type ShortcutGroupId } from '../shared/shortcuts';

/**
 * Wire every CORE renderer→main channel to the browser. Each message acts on the window
 * it came from (its tabs, overlays, palette, plugin panels), whichever window has focus.
 * Feature channels (overlay:*, opacity:*, adblock:*, api:*, proxy:*) are registered by
 * their own plugins' registerMain via ctx.ipc.
 */
export function registerIpc(browser: Browser, pluginInfos: PluginInfo[]): void {
  // On macOS the app outlives its window and boots a fresh one on 'activate';
  // drop the old handlers first (ipcMain.handle throws on a duplicate).
  for (const ch of Object.values(Channel)) {
    ipcMain.removeHandler(ch);
    ipcMain.removeAllListeners(ch);
  }

  const on = (ch: string, fn: (e: IpcMainEvent, ...args: any[]) => void) =>
    ipcMain.on(ch, (e, ...args) => browser.forSender(e.sender, () => fn(e, ...args)));
  const handle = (ch: string, fn: (e: IpcMainInvokeEvent, ...args: any[]) => unknown) =>
    ipcMain.handle(ch, (e, ...args) => browser.forSender(e.sender, () => fn(e, ...args)));
  const { shortcuts } = browser;
  const mw = () => browser.mw;

  // Frameless window controls.
  on(Channel.WindowMinimize, () => mw().win.minimize());
  on(Channel.WindowMaximizeToggle, () =>
    mw().win.isMaximized() ? mw().win.unmaximize() : mw().win.maximize(),
  );
  on(Channel.WindowClose, () => mw().win.close());

  // Overlay mode (click-through + on top). Screen-share hiding and opacity are plugins.
  on(Channel.SetOverlayMode, (_e, on: boolean) => mw().setOverlayMode(on));
  handle(Channel.GetOverlayMode, () => mw().getOverlayMode());
  handle(Channel.GetCleanShare, () => browser.cleanShare.state());

  // Tabs / navigation.
  on(Channel.TabNew, (_e, url?: string) => browser.tabs.newTab(url));
  on(Channel.TabClose, (_e, id: number) => browser.tabs.closeTab(id));
  on(Channel.TabActivate, (_e, id: number) => browser.tabs.activate(id));
  on(Channel.TabMenu, (_e, id: number) => browser.showTabMenu(id));
  on(Channel.TabMute, (_e, p: { id: number; muted: boolean }) => {
    browser.tabs.setMuted(Number(p?.id), !!p?.muted);
  });
  on(Channel.TabMove, (_e, p: { id: number; toIndex: number }) => browser.tabs.move(Number(p?.id), Number(p?.toIndex)));
  // A tab / group chip dragged around: main follows the pointer between windows.
  on(Channel.TabDragStart, (_e, p: TabDragStart) => {
    if (p && typeof p === 'object') browser.startTabDrag(p);
  });
  on(Channel.TabDragEnd, () => browser.endTabDrag(true));
  on(Channel.TabDragCancel, () => browser.endTabDrag(false));
  on(Channel.TabGroupMenu, (_e, id: string) => browser.showGroupMenu(String(id)));
  on(Channel.TabGroupToggle, (_e, id: string) => browser.tabs.toggleGroup(String(id)));
  on(Channel.TabGroupRename, (_e, p: { id: string; name: string }) =>
    browser.tabs.updateGroup(String(p?.id), { name: String(p?.name ?? '') }),
  );
  on(Channel.SplitRatio, (_e, x: number) => {
    if (Number.isFinite(x)) browser.tabs.setSplitX(Number(x));
  });

  // Command palette / tab search.
  handle(Channel.PaletteData, () => browser.paletteData());
  on(Channel.PaletteClose, () => browser.palette.hide());

  // Sidebar web panels.
  handle(Channel.GetPanels, () => browser.panels.state(mw().win));
  on(Channel.PanelToggle, (_e, id: string) => browser.panels.toggle(String(id)));
  on(Channel.PanelMenu, (_e, id: string) => browser.showPanelMenu(String(id)));
  on(Channel.PanelAdd, () => browser.addPanel());
  // Acting on the page from the toolbar brings the tabs back into view (leaves API/Proxy).
  const onPage = (fn: () => void) => {
    browser.showBrowse();
    fn();
  };
  on(Channel.TabNavigate, (_e, p: NavigatePayload) => onPage(() => browser.tabs.navigate(p.input, p.id)));
  on(Channel.TabBack, (_e, id?: number) => onPage(() => browser.tabs.back(id)));
  on(Channel.TabForward, (_e, id?: number) => onPage(() => browser.tabs.forward(id)));
  on(Channel.TabReload, (_e, id?: number) => onPage(() => browser.tabs.reload(id)));
  on(Channel.TabStop, (_e, id?: number) => browser.tabs.stop(id));
  handle(Channel.TabList, () => browser.tabs.list());

  // Overlays.
  on(Channel.SettingsToggle, () => browser.toggleSettings());
  on(Channel.SettingsClose, () => browser.closeSettings());
  on(Channel.LibraryToggle, () => browser.toggleLibrary());
  on(Channel.LibraryClose, () => browser.closeLibrary());

  // Mode switch + plugin host (what the chrome/settings UIs render from).
  on(Channel.ModeSet, (_e, mode: string) => browser.setMode(String(mode)));
  handle(Channel.PluginsList, () => pluginInfos);

  // Bookmarks.
  handle(Channel.GetBookmarks, () => browser.library.getBookmarks());
  on(Channel.ToggleBookmark, (_e, p: { url: string; title: string }) =>
    browser.library.toggleBookmark(p.url, p.title),
  );
  on(Channel.RemoveBookmark, (_e, url: string) => browser.library.removeBookmark(url));

  // History.
  handle(Channel.GetHistory, () => browser.library.getHistory());
  on(Channel.ClearHistory, () => browser.library.clearHistory());

  // Shortcuts.
  handle(Channel.GetShortcuts, () => shortcuts.state());
  on(Channel.SetShortcutKeys, (_e, p: { id: string; keys: string[] }) =>
    shortcuts.setKeys(String(p.id), Array.isArray(p.keys) ? p.keys.map(String) : []),
  );
  on(Channel.ResetShortcuts, (_e, id?: string) => shortcuts.reset(id || undefined));
  on(Channel.SetGroupEnabled, (_e, p: { group: ShortcutGroupId; enabled: boolean }) =>
    shortcuts.setGroupEnabled(p.group, !!p.enabled),
  );
  on(Channel.SetMasterTargets, (_e, groups: ShortcutGroupId[]) =>
    shortcuts.setMasterTargets(Array.isArray(groups) ? groups : []),
  );
  on(Channel.ToggleMaster, () => shortcuts.toggleMaster());
  on(Channel.SaveCustomShortcut, (_e, s: CustomShortcut) => shortcuts.saveCustom(s));
  on(Channel.RemoveCustomShortcut, (_e, id: string) => shortcuts.removeCustom(id));
  on(Channel.SetShortcutRecording, (_e, on: boolean) => shortcuts.setRecording(!!on));
  on(Channel.RunCommand, (_e, id: string) => {
    if (isCommandId(id)) shortcuts.run(id);
  });

  // Search engines.
  handle(Channel.GetSearch, () => browser.search.get());
  on(Channel.SetSearch, (_e, cfg: SearchConfig) => browser.search.set(cfg));

  // Find in page.
  on(Channel.FindInPage, (_e, p: FindPayload) => browser.find(p));
  on(Channel.FindStop, () => browser.stopFind());

  // Saved sessions.
  handle(Channel.GetSessions, () => browser.sessions.list());
  on(Channel.SaveSession, (_e, name: string) => browser.saveSession(String(name ?? '')));
  on(Channel.OpenSession, (_e, id: string) => browser.openSession(id));
  on(Channel.RemoveSession, (_e, id: string) => browser.sessions.remove(id));

  // Startup + stored data.
  handle(Channel.GetPrefs, () => browser.getPrefs());
  on(Channel.SetPrefs, (_e, p: Partial<Prefs>) => browser.setPrefs(p ?? {}));
  handle(Channel.ExportData, () => exportData(browser));
  handle(Channel.ImportData, () => importData(browser));
  // Cookies / cache belong to a profile: act on the one on screen.
  handle(Channel.ClearCookies, () => browser.currentSession().clearStorageData({ storages: ['cookies'] }));
  handle(Channel.ClearCache, () => browser.currentSession().clearCache());
  handle(Channel.GetDataDir, () => app.getPath('userData'));

  // Profiles.
  handle(Channel.GetProfiles, () => browser.profilesState());
  handle(Channel.CreateProfile, (_e, p: { name: string; color: string }) =>
    browser.createProfile(String(p?.name ?? ''), String(p?.color ?? '')),
  );
  on(Channel.UpdateProfile, (_e, p: { id: string; name?: string; color?: string }) =>
    browser.updateProfile(String(p.id), { name: p.name, color: p.color }),
  );
  handle(Channel.RemoveProfile, (_e, id: string) => browser.removeProfile(String(id)));
  on(Channel.NewTabInProfile, (_e, id: string) => browser.newTabInProfile(String(id)));
  on(Channel.ShowProfileMenu, () => browser.showProfileMenu());

  // Downloads.
  handle(Channel.GetDownloads, () => browser.downloads.list());
  on(Channel.DownloadCommand, (_e, p: { id: string; action: DownloadAction }) =>
    browser.downloads.command(String(p.id), p.action),
  );
  on(Channel.ClearDownloads, () => browser.downloads.clear());
  handle(Channel.ChooseDownloadDir, async () => {
    const r = await dialog.showOpenDialog(mw().win, { title: 'Download folder', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  on(Channel.SetDownloadPriority, (_e, p: { id: string; priority: DownloadPriority }) =>
    browser.downloads.setPriority(String(p.id), p.priority),
  );
  on(Channel.SetDownloadLimit, (_e, p: { id: string; limit: number }) => browser.downloads.setLimit(String(p?.id), Number(p?.limit)));
  on(Channel.SetDownloadStart, (_e, p: { id: string; at: number }) => browser.downloads.setStart(String(p?.id), Number(p?.at)));
  handle(Channel.ContinueDownload, (_e, p: { id: string; url: string }) => browser.downloads.continueWith(String(p?.id), String(p?.url ?? '')));
  handle(Channel.AddDownload, (_e, url: string) => browser.addDownload(String(url ?? '')));
  on(Channel.OpenDownloadsFolder, () => browser.downloads.openFolder());
  on(Channel.PauseAllDownloads, () => browser.downloads.pauseAll());
  on(Channel.ResumeAllDownloads, () => browser.downloads.resumeAll());

  // Save for offline + video tools.
  const whats: OfflineWhat[] = ['page+video', 'video', 'page', 'playlist'];
  on(Channel.ShowOfflineMenu, () => browser.showOfflineMenu());
  on(Channel.SaveOffline, (_e, what: OfflineWhat) => {
    if (whats.includes(what)) browser.saveOffline(what);
  });
  handle(Channel.GetOffline, () => browser.offline.list());
  on(Channel.OfflineCommand, (_e, p: { id: string; action: OfflineAction }) =>
    browser.offline.command(String(p.id), p.action),
  );
  on(Channel.ClearOffline, () => browser.offline.clear());
  // Sync with the Android app.
  handle(Channel.GetSync, () => browser.sync.state());
  on(Channel.SetSyncEnabled, (_e, on: boolean) => browser.sync.setEnabled(!!on));
  on(Channel.StartPairing, () => browser.sync.startPairing());
  on(Channel.StopPairing, () => browser.sync.endPairing(true));
  on(Channel.RemoveSyncDevice, (_e, id: string) => browser.sync.removeDevice(String(id)));
  handle(Channel.GetRemoteTabs, () => browser.sync.remoteTabs());

  handle(Channel.GetVideoTools, () => browser.videoTools.getState());
  on(Channel.InstallVideoTools, () => void browser.videoTools.install().catch(() => {})); // errors land in the state
}
