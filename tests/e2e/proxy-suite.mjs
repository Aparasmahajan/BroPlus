// The Proxy surface in a running Bro Plus (main :9229): real pages, certificates and the panel.
//   node proxy-suite.mjs
import { createServer } from 'node:http';
import { createServer as createTls } from 'node:https';
import mockttp from 'mockttp';
import { connectMain, chromeEval, checker, waitFor } from './lib.mjs';
const { M } = await connectMain();
const C = await chromeEval(M);
const { check, done } = checker();
const P = (js) => M(`const w = E.webContents.getAllWebContents().find(w => w.getURL().endsWith('dist/ui/proxy.html')); return w ? w.executeJavaScript(${JSON.stringify(js)}) : null`);
const inv = (ch) => C(`bro.plugin.invoke(${JSON.stringify(ch)})`);

const seen = [];
const answer = (name) => (q, s) => { seen.push(name + q.url); s.setHeader('content-type', 'text/html'); s.end(`<title>${name}${q.url}</title>`); };
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const plain = createServer(answer('plain'));
const http = `http://localhost:${await listen(plain)}`;
const ca = await mockttp.generateCACertificate();
const bad = createTls({ key: ca.key, cert: ca.cert }, answer('bad'));
const https = `https://127.0.0.1:${await listen(bad)}`;
/** Load in the default session, as a tab does; the status, or the error. */
const load = (url) => M(`return E.session.defaultSession.fetch(${JSON.stringify(url)}, { cache: 'no-store' }).then(async r => r.status + ' ' + await r.text(), e => 'error ' + e.message)`);
const history = async (part) => (await inv('proxy:history')).find((x) => x.request.url.includes(part));

await C(`bro.setMode('proxy')`);
check('the panel opens', !!(await waitFor(() => P(`!!document.getElementById('toggle')`), 20000)));
await P(`document.getElementById('toggle').click()`);
check('the proxy starts', !!(await waitFor(async () => (await inv('proxy:status')).running, 20000)));

check('localhost goes through it', (await load(`${http}/one`)).startsWith('200') && !!(await waitFor(() => history('/one'), 5000)));
const site = await load('https://example.com/');
check('an https site loads and is captured', site.startsWith('200') && !!(await waitFor(() => history('https://example.com/'), 5000)), site.slice(0, 60));
const refused = await load(`${https}/x`);
check('a server with a bad certificate is refused', !seen.some((s) => s.startsWith('bad')) && !refused.startsWith('200'), refused.slice(0, 80));
await M(`await E.session.defaultSession.setProxy({ mode: 'direct' }); await E.session.defaultSession.closeAllConnections(); return true`);
const around = await load(`${https}/around`);
check('…also when the traffic goes around the proxy', around.startsWith('error') && !seen.some((s) => s.startsWith('bad')), around);

// Intercept, through the panel (start again: the lines above changed the session's proxy).
await inv('proxy:stop');
await inv('proxy:start');
await P(`document.getElementById('intercept').click()`);
await waitFor(async () => (await inv('proxy:status')).intercept, 3000);
const held = ['a', 'b', 'c'].map((n) => load(`${http}/held-${n}`));
const count = await waitFor(() => P(`document.getElementById('ib-count').textContent === '+2 waiting'`), 8000);
check('several held requests queue up in the panel', count === true, String(await P(`document.getElementById('ib-count').textContent`)));
const first = await P(`document.getElementById('ib-url').value`);
await P(`document.getElementById('ib-url').value += '?edited'; document.getElementById('ib-forward').click()`);
check('Forward sends the edited one and shows the next', !!(await waitFor(() => seen.some((s) => s.endsWith('?edited')), 5000)) && !!(await waitFor(async () => (await P(`document.getElementById('ib-url').value`)) !== first, 3000)));
await P(`document.getElementById('intercept').click()`);
const all = await Promise.race([Promise.all(held), new Promise((r) => setTimeout(r, 8000, null))]);
check('switching intercept off lets the others go', !!all && all.every((r) => r.startsWith('200')) && (await P(`document.getElementById('intercept-bar').hidden`)), JSON.stringify(all));

const curl = await P(`(async () => { let t; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (x) => { t = x; } } });
  const row = [...document.querySelectorAll('#hist .tree-req')].find(r => r.textContent.includes('/quote')); if (!row) return 'no row'; row.click();
  [...document.querySelectorAll('.detail-actions button')].find(b => b.textContent === 'Copy as curl').click(); return t; })()`.replace("/quote", '/one'));
check('Copy as curl uses quotes the shell leaves alone', curl?.startsWith(`curl -X 'GET' '${http}/one'`), curl?.slice(0, 80));

await P(`document.getElementById('toggle').click()`);
await waitFor(async () => !(await inv('proxy:status')).running, 5000);
const resolved = await M(`return E.session.defaultSession.resolveProxy('http://example.com/')`);
check('stopping it puts the connection back to normal', !resolved.includes('127.0.0.1') && (await load(`${http}/after`)).startsWith('200') && !(await history('/after')), resolved);
plain.close(); bad.close();
done();
