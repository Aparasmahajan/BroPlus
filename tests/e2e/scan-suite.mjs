// The Scan surface in a running Bro Plus (main :9229): active scans behind the
// authorization gate, passive capture through the proxy, the panel, and export.
//   node scan-suite.mjs
import { createServer } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectMain, chromeEval, checker, waitFor } from './lib.mjs';
const { M } = await connectMain();
const C = await chromeEval(M);
const { check, done } = checker();
const inv = (ch, ...a) => C(`bro.plugin.invoke(${[JSON.stringify(ch), ...a.map((x) => JSON.stringify(x))].join(', ')})`);
const send = (ch, ...a) => C(`bro.plugin.send(${[JSON.stringify(ch), ...a.map((x) => JSON.stringify(x))].join(', ')})`);
const P = (js) => M(`const w = E.webContents.getAllWebContents().find(w => w.getURL().endsWith('dist/ui/scanner.html')); return w ? w.executeJavaScript(${JSON.stringify(js)}) : null`);
const state = () => inv('scan:state');
const checks = async () => new Set((await state()).findings.map((f) => f.check));

// A page with planted problems: no security headers, an unflagged cookie, a leaky error, a versioned Server.
const srv = createServer((q, s) => {
  s.setHeader('server', 'nginx/1.18.0');
  s.setHeader('set-cookie', 'sid=abc123; Path=/');
  s.setHeader('content-type', 'text/html');
  s.end(`<title>planted</title>You have an error in your SQL syntax; check the manual for MySQL near '${q.url}'`);
});
const port = await new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv.address().port)));
const host = `localhost:${port}`;
const url = `http://${host}/`;

await C(`bro.setMode('scan')`);
check('the Scan panel opens', !!(await waitFor(() => P(`!!document.getElementById('scan')`), 20000)));

// --- the authorization gate ---
send('scan:scope-set', [host]);
const refused = await inv('scan:run', url);
check('a host is not scanned until it is authorized', 'error' in refused && /authorized/i.test(refused.error), JSON.stringify(refused));
send('scan:authorize', { host, on: true });
const ran = await inv('scan:run', url);
check('an authorized, in-scope host is scanned', 'added' in ran && ran.added > 0, JSON.stringify(ran));
const found = await checks();
check('…and the planted problems are reported', ['missing-csp', 'clickjacking', 'server-version', 'cookie-nohttponly', 'info-leak'].every((c) => found.has(c)), [...found].join(','));
check('the info leak is high severity', (await state()).findings.some((f) => f.check === 'info-leak' && f.severity === 'high'));

send('scan:scope-set', ['somewhere-else.example']);
check('an out-of-scope host is refused', 'error' in (await inv('scan:run', url)));
send('scan:scope-set', [host]);

// --- the panel draws them ---
check('the summary counts findings by severity', !!(await waitFor(() => P(`[...document.querySelectorAll('#summary .sc-chip')].some(c => /[1-9]/.test(c.textContent))`), 5000)));
check('the list shows a high finding with its remediation', await P(`!!document.querySelector('#list .sc-item .sc-tag.high') && !!document.querySelector('#list .sc-fix')`));
await P(`document.getElementById('url').value = ${JSON.stringify(url)}; document.getElementById('url').dispatchEvent(new Event('input'))`);
check('the “I’m authorized” box reflects the host', await waitFor(() => P(`document.getElementById('authorized').checked === true`), 4000));

// --- passive capture through the proxy ---
send('scan:clear');
await waitFor(async () => (await state()).findings.length === 0, 4000);
const proxyOn = await C(`bro.plugin.invoke('proxy:start')`).then(() => true, () => false);
await waitFor(async () => (await C(`bro.plugin.invoke('proxy:status')`)).running, 10000);
await C(`bro.navigate(${JSON.stringify(url + 'browsed')})`);
const passive = await waitFor(async () => (await checks()).has('info-leak'), 15000);
check('browsing an in-scope host with the proxy on collects findings passively', proxyOn && !!passive);
await C(`bro.plugin.invoke('proxy:stop')`);

// --- export (save dialog stubbed so nothing blocks) ---
const out = join(tmpdir(), `bro-scan-${Date.now()}.json`);
await M(`globalThis.__sd = E.dialog.showSaveDialog; E.dialog.showSaveDialog = async () => ({ canceled: false, filePath: ${JSON.stringify(out)} }); return true`);
const saved = await inv('scan:export', 'json');
await M(`E.dialog.showSaveDialog = globalThis.__sd; return true`);
let ok = false;
try {
  const doc = JSON.parse(readFileSync(out, 'utf8'));
  ok = Array.isArray(doc.findings) && doc.findings.length > 0 && doc.findings.some((f) => f.check === 'info-leak');
} catch {
  /* left false */
}
check('export writes a JSON report with the findings', ok && saved.saved === out, JSON.stringify(saved));
rmSync(out, { force: true });

srv.close();
done();
