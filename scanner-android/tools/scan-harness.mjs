// Runs the BroPlus scanner bundle (the asset the app ships) in Node against a planted-issue server,
// to prove the shared detection logic works outside the WebView. ScannerLogicTest drives this.
//   node scan-harness.mjs <path-to-scanner.js>
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

// Stand in for the Android bridge: back fetch() with Node's fetch, collect nothing else.
globalThis.window = globalThis;
globalThis.AndroidScan = {
  fetch: async (id, url) => {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      globalThis.__scanResolve(id, JSON.stringify({ status: r.status, headers: [...r.headers], body: await r.text() }));
    } catch (e) {
      globalThis.__scanResolve(id, JSON.stringify({ error: String(e) }));
    }
  },
  onFindings: () => {},
  onProgress: () => {},
};
new Function(readFileSync(process.argv[2], 'utf8'))(); // runs the IIFE → sets window.BroScan

const srv = createServer((q, s) => {
  if (q.url.startsWith('/jquery')) { s.setHeader('content-type', 'application/javascript'); return s.end('/*! jQuery v1.8.3 */'); }
  if (q.url.startsWith('/vuln')) {
    const v = new URL(q.url, 'http://x');
    if ((v.searchParams.get('id') || '').includes("'")) { s.statusCode = 500; return s.end('You have an error in your SQL syntax; MySQL'); }
    if ((v.searchParams.get('next') || '').startsWith('http')) { s.statusCode = 302; s.setHeader('location', v.searchParams.get('next')); return s.end(); }
    return s.end(`<div>results for ${v.searchParams.get('q') || ''}</div>`);
  }
  s.setHeader('server', 'nginx/1.18.0'); s.setHeader('set-cookie', 'sid=1'); s.setHeader('content-type', 'text/html');
  s.end('<title>t</title><script src="/jquery-1.8.3.min.js"></script>');
});
const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const base = `http://localhost:${port}`;
const B = globalThis.BroScan;

const refusedBeforeAuth = 'error' in (await B.scan(`${base}/`));
const host = new URL(base).host;
B.setScope(host);
B.authorize(host, true);
await B.scan(`${base}/`);
await B.probe(`${base}/vuln?q=hi&id=1&next=/x`);
const checks = [...new Set(JSON.parse(B.list()).map((f) => f.check))].sort();
console.log('RESULT:' + JSON.stringify({ refusedBeforeAuth, checks }));
srv.close();
process.exit(0);
