// adblock — CAPABILITY plugin (no surface). Request-level ad & tracker blocking
// with the Ghostery engine (EasyList + uBlock Origin lists, cached to disk) on
// EVERY session tabs use — default, each profile's and the private one — plus
// the YouTube ad shield (./preload.ts, a session frame preload). Excluding it
// from a build removes the engine, the shield, the toolbar counter and its
// Settings section.
//
// Channels (via the generic bus):
//   adblock:get     invoke → AdblockStats
//   adblock:set     send(boolean)   — on/off (persisted)
//   adblock:reload  send()          — re-download the filter lists
//   adblock:menu    send()          — the toolbar shield was clicked
//   adblock:site    send({ host, allow }) — allow or block ads on one site
//   adblock:stats   event → AdblockStats
// Command: `page.allowAds` (no default key; palette + Settings → shortcuts).
import { Menu } from 'electron';
import type { BroPlugin, MainContext } from '../../core/plugin';
import { JsonStore } from '../../main/store';
import { hostKey } from '../../shared/sites';
import { AdBlock } from './engine';

const plugin: BroPlugin = {
  manifest: {
    id: 'adblock',
    title: 'Ad / tracker blocking',
    description: 'Request-level ad & tracker blocking on every browsing session (EasyList / uBO lists) + YouTube ad shield.',
  },

  registerMain(ctx: MainContext): void {
    const cfg = new JsonStore<{ enabled: boolean; adsAllowed?: string[] }>('adblock', { enabled: true });
    const adblock = new AdBlock((ch, p) => ctx.sendToUi(ch, p), cfg.get().enabled !== false, cfg.get().adsAllowed ?? []);

    const setEnabled = (enabled: boolean): void => {
      cfg.update((c) => ({ ...c, enabled }));
      adblock.setEnabled(enabled);
    };

    /** Allow or block ads on one site, and show the difference straight away. */
    const allowAds = (host: string, allow: boolean, isPrivate = false): void => {
      if (!/^[^\s/]{1,253}$/.test(host)) return;
      const adsAllowed = adblock.allowOn(host, allow, isPrivate);
      cfg.update((c) => ({ ...c, adsAllowed }));
      const now = hostKey(ctx.activePage()?.url ?? '');
      if (now && (now === host || now.endsWith(`.${host}`) || host.endsWith(`.${now}`))) ctx.reloadPage();
    };

    /** On / off for the page on screen (the toolbar shield, the command palette). */
    const toggleHere = (): void => {
      const page = ctx.activePage();
      const host = hostKey(page?.url ?? '');
      if (!page || !host) return ctx.notice('Open a website first');
      const allow = !adblock.allowedOn(page.url);
      allowAds(host, allow, page.private);
      ctx.notice(allow ? `Ads allowed on ${host}` : `Blocking ads on ${host}`);
    };

    const showMenu = (): void => {
      const { enabled, blocked } = adblock.getStats();
      const url = ctx.activePage()?.url ?? '';
      const host = hostKey(url);
      Menu.buildFromTemplate([
        { label: `${blocked.toLocaleString()} blocked since Bro started`, enabled: false },
        { type: 'separator' },
        ...(host ? [{ label: `Block ads on ${host}`, type: 'checkbox' as const, enabled, checked: enabled && !adblock.allowedOn(url), click: toggleHere }] : []),
        { label: 'Block ads and trackers everywhere', type: 'checkbox', checked: enabled, click: () => { setEnabled(!enabled); ctx.reloadPage(); } },
        { type: 'separator' },
        { label: 'Ad blocking settings', click: () => ctx.openSettings('privacy') },
      ]).popup({ window: ctx.win });
    };

    ctx.onSession((s) => adblock.addSession(s));
    // Filter lists load in the background once the window is up (only once,
    // even if macOS re-creates the window).
    let started = false;
    ctx.onStarted(() => {
      if (started) return;
      started = true;
      void adblock.init();
    });

    ctx.ipc.handle('adblock:get', () => adblock.getStats());
    ctx.ipc.on('adblock:set', (_e, enabled: boolean) => setEnabled(!!enabled));
    ctx.ipc.on('adblock:menu', showMenu);
    ctx.ipc.on('adblock:site', (_e, p: { host: string; allow: boolean }) => allowAds(String(p?.host), !!p?.allow));
    ctx.onCommand('page.allowAds', toggleHere);
    ctx.ipc.on('adblock:reload', () => void adblock.reload());
    ctx.app.on('will-quit', () => cfg.flush());
  },
};

export default plugin;
