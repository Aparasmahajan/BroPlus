// The Scan surface in a running Bro Plus (main :9229): active scans behind the
// authorization gate, passive capture through the proxy, the panel, and export.
//   node scan-suite.mjs
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// A site with planted problems: no security headers, an unflagged cookie, a leaky error, a versioned
// Server, and a page that loads an outdated jQuery.
const hits = [];
const srv = createServer((q, s) => {
  hits.push(q.url);
  if (q.url.startsWith('/jquery-1.8.3')) {
    s.setHeader('content-type', 'application/javascript');
    return s.end('/*! jQuery v1.8.3 */ (function(){})();');
  }
  if (q.url.startsWith('/bootstrap-3.3.7')) {
    s.setHeader('content-type', 'application/javascript');
    return s.end('/*! Bootstrap v3.3.7 */ (function(){})();');
  }
  s.setHeader('server', 'nginx/1.18.0');
  s.setHeader('set-cookie', 'sid=abc123; Path=/');
  s.setHeader('content-type', 'text/html');
  if (q.url === '/robots.txt') { s.setHeader('content-type', 'text/plain'); return s.end('User-agent: *\nDisallow: /secret'); }
  if (q.url.startsWith('/libs')) return s.end('<title>libs</title><script src="/jquery-1.8.3.min.js"></script>');
  if (q.url.startsWith('/bs')) return s.end('<title>bs</title><script src="/bootstrap-3.3.7.min.js"></script>');
  // A little linked site for the crawler: hub → two pages, one off-host link and one robots-disallowed.
  if (q.url.startsWith('/hub')) return s.end(`<title>hub</title><a href="/sub1">1</a><a href="/sub2">2</a><a href="/secret/x">s</a><a href="https://off.example/x">o</a>`);
  if (q.url.startsWith('/sub1')) return s.end('<title>sub1</title><script src="/jquery-1.8.3.min.js"></script>');
  if (q.url.startsWith('/sub2')) return s.end('<title>sub2</title>a page');
  if (q.url.startsWith('/secret')) return s.end('<title>secret</title>should not be crawled');
  // A deliberately vulnerable endpoint for the active probe: q reflects raw, id errors on a quote,
  // next is an open redirect.
  if (q.url.startsWith('/vuln')) {
    const u = new URL(q.url, 'http://x');
    const next = u.searchParams.get('next') || '';
    if (next.startsWith('http')) { s.statusCode = 302; s.setHeader('location', next); return s.end(); }
    if ((u.searchParams.get('id') || '').includes("'")) { s.statusCode = 500; return s.end('You have an error in your SQL syntax; check the manual for MySQL'); }
    return s.end(`<title>vuln</title><div>results for ${u.searchParams.get('q') || ''}</div>`);
  }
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

// --- outdated-library detection + scan-to-scan comparison (self-contained) ---
send('scan:clear');
await waitFor(async () => (await state()).findings.length === 0, 4000);
const lib = await inv('scan:run', `${url}libs`); // page loads an outdated jQuery
check('an active scan follows the page scripts', 'added' in lib, JSON.stringify(lib));
const vuln = (await state()).findings.find((f) => f.check === 'vulnerable-library' && f.title.includes('jQuery'));
check('…and flags the outdated jQuery with its upgrade target', !!vuln && /3\.5\.0/.test(vuln.remediation), JSON.stringify(vuln));

await P(`document.getElementById('baseline').click()`); // set baseline through the panel
check('a baseline is set', await waitFor(async () => (await state()).hasBaseline, 4000));
await inv('scan:run', `${url}bs`); // a page with a different outdated library → new since baseline
const changes = await inv('scan:changes');
check('changes since baseline list the new findings', changes.added.some((f) => f.title.includes('Bootstrap')), JSON.stringify(changes.added.map((f) => f.title)));

// A unified diff export (uses the shared diff library) shows the new finding.
const dout = join(tmpdir(), `bro-scan-${Date.now()}.txt`);
await M(`globalThis.__sd = E.dialog.showSaveDialog; E.dialog.showSaveDialog = async () => ({ canceled: false, filePath: ${JSON.stringify(dout)} }); return true`);
const dres = await inv('scan:export', 'diff');
await M(`E.dialog.showSaveDialog = globalThis.__sd; return true`);
let diffOk = false;
try {
  diffOk = /^\+ .*Bootstrap/m.test(readFileSync(dout, 'utf8'));
} catch {
  /* left false */
}
check('export diff shows the baseline → current change', diffOk && dres.saved === dout, JSON.stringify(dres));
rmSync(dout, { force: true });

await C(`bro.setMode('scan')`); // back to the panel (browsing above left us on Browse)
check('the panel shows the “since baseline” line with a new count', await waitFor(() => P(`(() => { const c = document.getElementById('changes'); return !c.hidden && /[1-9]/.test(c.querySelector('.sc-change-new')?.textContent || ''); })()`), 8000));

// --- crawl: follow the start host's links, within the gate and robots.txt ---
send('scan:clear');
await waitFor(async () => (await state()).findings.length === 0, 4000);
hits.length = 0;
const crawl = await inv('scan:crawl', { url: `${url}hub`, maxPages: 20, maxDepth: 1 });
check('a crawl visits the hub and its two linked pages', 'pages' in crawl && crawl.pages === 3, JSON.stringify(crawl));
check('…staying on-host and obeying robots.txt (off-host + /secret skipped)', !hits.some((h) => h.startsWith('/secret')) && !hits.includes('/off'), hits.join(','));
check('…and collects findings from the crawled pages (jQuery on sub1)', (await state()).findings.some((f) => f.check === 'vulnerable-library' && f.title.includes('jQuery')));
check('a crawl of an unauthorized host is refused', 'error' in (await inv('scan:crawl', { url: 'http://unauthorized.example/' })));

// --- active probe: sends payloads, confirms real bugs, stays gated ---
send('scan:clear');
await waitFor(async () => (await state()).findings.length === 0, 4000);
const probe = await inv('scan:probe', `${url}vuln?q=hi&id=1&next=/home`);
check('an active probe runs and reports how many tests it sent', 'tests' in probe && probe.tests > 0, JSON.stringify(probe));
const pchecks = await checks();
check('…confirms the reflected XSS', pchecks.has('reflected-xss'));
check('…confirms the SQL injection', pchecks.has('sql-injection'));
check('…confirms the open redirect', pchecks.has('open-redirect'));
check('an active probe of an unauthorized host is refused', 'error' in (await inv('scan:probe', 'http://unauthorized.example/x?q=1')));

// --- nuclei (optional): discovered from the tools folder, run, parsed, gated ---
const userData = await M(`return E.app.getPath('userData')`);
const toolsDir = join(userData, 'tools');
mkdirSync(toolsDir, { recursive: true });
const fakeNuclei = join(toolsDir, 'nuclei');
writeFileSync(
  fakeNuclei,
  `#!/usr/bin/env node
const i = process.argv.indexOf('-target'); const t = process.argv[i + 1] || '';
console.log(JSON.stringify({ 'template-id': 'tech-detect', info: { severity: 'info', name: 'Technology' }, 'matched-at': t }));
console.log(JSON.stringify({ 'template-id': 'exposed-config', info: { severity: 'medium', name: 'Exposed config', reference: ['https://docs.example/x'] }, 'matched-at': t }));
`,
);
chmodSync(fakeNuclei, 0o755);
check('nuclei is detected once its binary is in the tools folder', (await inv('scan:nuclei-available')).available);
send('scan:clear');
await waitFor(async () => (await state()).findings.length === 0, 4000);
const nres = await inv('scan:nuclei', `${url}page`);
check('nuclei runs and folds its results into the findings', 'found' in nres && nres.found === 2, JSON.stringify(nres));
const nf = (await state()).findings.filter((f) => f.check.startsWith('nuclei:'));
check('…tagged as nuclei findings with mapped severity', nf.length === 2 && nf.some((f) => f.severity === 'medium'), JSON.stringify(nf.map((f) => [f.check, f.severity])));
check('nuclei on an unauthorized host is refused', 'error' in (await inv('scan:nuclei', 'http://unauthorized.example/')));

srv.close();
done();
