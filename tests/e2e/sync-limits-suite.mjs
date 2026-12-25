// Phone sync, ads allowed per site, and download limits / hours / new link, against a running
// Bro Plus (main :9229) + fixtures/download-server.mjs (:8765). Needs internet for the filter lists.
//   node sync-limits-suite.mjs <downloadDir>
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { connectMain, chromeEval, checker, waitFor, sleep } from './lib.mjs';
import { REQUEST_AAD, hashId, keyId, open, responseAad, seal } from '../../src/main/sync/crypto.ts';

const [, , DIR] = process.argv;
if (!DIR) throw new Error('pass a download folder');
const SRV = 'http://127.0.0.1:8765';
const { M } = await connectMain();
const C = await chromeEval(M);
const { check, done } = checker();
const S = (js) => M(`const w = E.webContents.getAllWebContents().find(w => w.getURL().endsWith('dist/ui/settings.html')); return w.executeJavaScript(${JSON.stringify(js)})`);

// --- Sync: off by default ------------------------------------------------------------
let s = await C('bro.getSync()');
check('sync is off until it is switched on', !s.enabled && !s.running && s.addresses.length === 0);

await C('bro.setSyncEnabled(true)');
s = await waitFor(async () => { const x = await C('bro.getSync()'); return x.running && x; }, 10000);
check('switching it on starts the server', !!s, s && `port ${s.port}`);
await C('bro.startPairing()');
s = await waitFor(async () => { const x = await C('bro.getSync()'); return x.pairing && x; }, 5000);
const link = new URL(s.pairing.link);
const key = Buffer.from(link.searchParams.get('k'), 'base64url');
check('a pairing code is made, and Settings draws it', link.protocol === 'bro:' && key.length === 32 &&
  (await waitFor(() => S(`!document.getElementById('sync-code').hidden && document.getElementById('sync-qr').width > 100`), 5000)) === true);

// A phone, as android/…/sync/SyncClient.kt does it.
const phone = { id: 'e2e-phone-0001', name: 'Test phone', platform: 'android' };
const url = `http://127.0.0.1:${s.port}/v1/sync`;
const call = async (msg, k = key) => {
  const body = seal(k, REQUEST_AAD, { v: 1, dev: phone, ...msg });
  const res = await fetch(url, { method: 'POST', headers: { 'x-bro-key': keyId(k) }, body });
  return res.ok ? open(k, responseAad(body.subarray(0, 12)), Buffer.from(await res.arrayBuffer())) : res.status;
};
check('an unknown key gets nothing', (await call({ epoch: '', since: 0, recs: [] }, Buffer.alloc(32, 7))) === 404);
const hello = await call({ epoch: '', since: 0, recs: [] });
check('scanning the code pairs the phone', hello.reset === true && (await C('bro.getSync()')).devices.some((d) => d.id === phone.id));

const mark = { url: 'https://from-phone.example/', title: 'From the phone', ts: Date.now() };
const now = hello.now;
let r = await call({ epoch: hello.epoch, since: 0, recs: [
  { k: `bm/default/${hashId(mark.url)}`, m: now, v: mark },
  { k: `tb/${phone.id}`, m: now, v: { ...phone, ts: now, tabs: [{ url: 'https://phone-tab.example/', title: 'Phone tab' }] } },
] });
check('a bookmark made on the phone appears here', (await C('bro.getBookmarks()')).some((b) => b.url === mark.url));
check('the phone’s open tabs appear in Library → Other devices', (await C('bro.getRemoteTabs()'))[0]?.tabs[0]?.url === 'https://phone-tab.example/');

await C(`bro.toggleBookmark('https://from-desktop.example/', 'From the desktop')`);
r = await call({ epoch: r.epoch, since: r.seq, recs: [] });
check('a bookmark made here reaches the phone', r.recs.some((x) => x.v?.url === 'https://from-desktop.example/'));
await C(`bro.removeBookmark(${JSON.stringify(mark.url)})`);
r = await call({ epoch: r.epoch, since: r.seq, recs: [] });
check('a bookmark removed here is removed on the phone', r.recs.some((x) => x.k === `bm/default/${hashId(mark.url)}` && x.d));

const mode = await M(`await wait(700); return fs.statSync(path.join(E.app.getPath('userData'), 'data', 'sync.json')).mode & 0o777`);
check('the sync keys are readable by the user only', process.platform === 'win32' || mode === 0o600, mode.toString(8));
await C(`bro.removeSyncDevice(${JSON.stringify(phone.id)})`);
await sleep(300);
check('a removed phone is refused', (await call({ epoch: r.epoch, since: r.seq, recs: [] })) === 404);
await C('bro.setSyncEnabled(false)');
await sleep(500);
check('switching sync off closes the port', await fetch(url).then(() => false, () => true));

// --- Ads allowed on one site -----------------------------------------------------------
const site = createServer((q, a) => { a.setHeader('content-type', 'text/html'); a.end(`<title>ads ${q.url}</title><img src="http://ad.doubleclick.net/x.gif?${Math.random()}">`); });
await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
const page = `http://ads-test.localhost:${site.address().port}/`;
const ads = () => C(`bro.plugin.invoke('adblock:get')`);
check('filter lists are loaded', !!(await waitFor(async () => (await ads()).ready, 45000)));
const visit = async (path) => {
  const before = (await ads()).blocked;
  await C(`bro.navigate(${JSON.stringify(page + path)})`);
  await waitFor(async () => { const t = (await C('bro.listTabs()')).find((x) => x.active); return t.url.endsWith(path) && !t.loading; }, 15000);
  await sleep(800);
  return (await ads()).blocked - before;
};
check('an ad is blocked at first', (await visit('one')) > 0);
await M(`globalThis.__popup ??= E.Menu.prototype.popup; E.Menu.prototype.popup = function () { globalThis.__menu = this; }; return true`);
await C(`document.getElementById('shield').click()`);
const item = await waitFor(() => M(`return globalThis.__menu?.items.find(i => i.label === 'Block ads on ads-test.localhost')?.checked`), 5000);
check('the shield menu offers this site', item === true);
await M(`globalThis.__menu.items.find(i => i.label.startsWith('Block ads on')).click(); return true`);
await sleep(1200);
check('…and allows ads there', (await ads()).offSites.includes('ads-test.localhost') && (await visit('two')) === 0);
check('…the shield shows it', await C(`document.getElementById('shield').classList.contains('off')`));
check('…Settings lists it', (await S(`!document.getElementById('ad-sites').hidden && document.getElementById('ad-sites-list').textContent`)).includes('ads-test.localhost'));
await S(`document.querySelector('#ad-sites-list button').click()`);
await sleep(1200);
check('removing it in Settings blocks ads again', (await ads()).offSites.length === 0 && (await visit('three')) > 0);
await C(`bro.runCommand('page.allowAds')`);
check('the command does the same', !!(await waitFor(async () => (await ads()).offSites.length === 1, 3000)));
await C(`bro.runCommand('page.allowAds')`);
await M(`E.Menu.prototype.popup = globalThis.__popup; return true`);
site.close();

// --- Download limits, hours, new link ----------------------------------------------------
const noHours = { on: false, from: '01:00', to: '07:00' };
await C(`bro.setPrefs(${JSON.stringify({ downloadDir: DIR, askWhereToSave: false, downloadConnections: 4, downloadSpeedLimit: 0, downloadHours: noHours })})`);
const start = (q) => M(`E.session.defaultSession.downloadURL(${JSON.stringify(SRV + q)}); return true`);
const dl = async (name) => (await C('bro.getDownloads()')).find((d) => d.filename.startsWith(name));
const until = (name, ok, ms = 30000) => waitFor(async () => { const d = await dl(name); return d && ok(d) && d; }, ms, 100);

await C('bro.setPrefs({ downloadSpeedLimit: 2000000 })');
await start('/file.bin?name=l1.bin');
await until('l1', (d) => d.received > 0);
const t0 = Date.now();
await sleep(8000);
const b = await dl('l1');
// Each connection may read about 2 MB ahead, so allow that head start on top of the limit.
const allowed = 2_000_000 * ((Date.now() - t0) / 1000 + 1) + 4 * 2_200_000;
check('the speed limit holds (2 MB/s)', b.status === 'downloading' && b.received > 8_000_000 && b.received < allowed, `${(b.received / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s, at most ${(allowed / 1e6).toFixed(1)}`);

await C(`bro.downloadAction(${JSON.stringify(b.id)}, 'pause')`);
const paused = await until('l1', (d) => d.status === 'paused');
const wrong = await C(`bro.continueDownload(${JSON.stringify(b.id)}, ${JSON.stringify(SRV + '/norange.bin')})`);
check('a link that can’t continue it is refused, and nothing is lost', typeof wrong === 'string' && (await dl('l1')).received === paused.received, wrong);
await C('bro.setPrefs({ downloadSpeedLimit: 0 })');
const cont = await C(`bro.continueDownload(${JSON.stringify(b.id)}, ${JSON.stringify(SRV + '/file.bin?name=l1.bin&token=fresh')})`);
const full = await until('l1', (d) => d.status === 'completed');
const sha = (await (await fetch(SRV + '/stats')).json()).sha256;
check('a fresh link continues it, byte-exact', cont === null && !!full && createHash('sha256').update(readFileSync(full.path)).digest('hex') === sha, String(cont));

const hhmm = (h) => `${String((new Date().getHours() + h) % 24).padStart(2, '0')}:00`;
await C(`bro.setPrefs(${JSON.stringify({ downloadHours: { on: true, from: hhmm(3), to: hhmm(5) } })})`);
await start('/file.bin?name=l2.bin');
const held = await until('l2', (d) => d.status === 'queued' && d.startsAt > Date.now());
check('outside the download hours a big file waits', !!held, held && new Date(held.startsAt).toLocaleTimeString());
await C(`bro.downloadAction(${JSON.stringify(held.id)}, 'start-now')`);
check('“Start now” runs it anyway', !!(await until('l2', (d) => d.status === 'completed')));
await C(`bro.setPrefs(${JSON.stringify({ downloadHours: noHours })})`);
done();
