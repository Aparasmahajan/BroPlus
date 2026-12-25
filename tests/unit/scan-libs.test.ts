// Vulnerable-library detection, the version matcher, and scan-to-scan comparison.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmpVersions, detectLibraries, libraryFindings } from '../../src/plugins/scanner/libs.ts';
import { ScanEngine, scriptSources } from '../../src/plugins/scanner/engine.ts';

test('version compare handles uneven lengths', () => {
  assert.ok(cmpVersions('1.8.3', '3.5.0') < 0);
  assert.ok(cmpVersions('3.5.1', '3.5.0') > 0);
  assert.equal(cmpVersions('3.5', '3.5.0'), 0);
  assert.ok(cmpVersions('4.17.21', '4.17.3') > 0, 'numeric, not lexical');
});

test('a library version is read from the filename', () => {
  assert.deepEqual(detectLibraries('https://cdn/jquery-1.8.3.min.js', ''), [{ name: 'jQuery', version: '1.8.3' }]);
  assert.deepEqual(detectLibraries('https://cdn/bootstrap.3.3.7.min.css', ''), [{ name: 'Bootstrap', version: '3.3.7' }]);
});

test('…or from the banner inside the file', () => {
  assert.deepEqual(detectLibraries('https://x/app.js', '/*! jQuery JavaScript Library v3.3.1 */'), [{ name: 'jQuery', version: '3.3.1' }]);
});

test('an outdated library yields one finding, newest fix + every CVE', () => {
  const f = libraryFindings('https://cdn/jquery-1.8.3.min.js', '');
  assert.equal(f.length, 1);
  assert.equal(f[0].check, 'vulnerable-library');
  assert.ok(f[0].remediation.includes('3.5.0'), 'points at the newest needed version');
  for (const cve of ['CVE-2012-6708', 'CVE-2020-11022']) assert.ok(f[0].evidence.includes(cve), `lists ${cve}`);
});

test('a current library yields nothing', () => {
  assert.deepEqual(libraryFindings('https://cdn/jquery-3.7.1.min.js', ''), []);
  assert.deepEqual(libraryFindings('https://cdn/lodash-4.17.21.min.js', ''), []);
});

test('severity is the worst that applies (lodash command injection is high)', () => {
  const f = libraryFindings('https://cdn/lodash-4.17.4.min.js', '');
  assert.equal(f[0].severity, 'high');
});

test('atOrAbove ranges are respected (Bootstrap 4.2 is the 4.x bug, not the 3.x one)', () => {
  const f = libraryFindings('https://cdn/bootstrap-4.2.1.min.js', '');
  assert.equal(f.length, 1);
  assert.ok(f[0].remediation.includes('4.3.1'));
});

test('script sources are found and resolved against the page URL', () => {
  const body = `<script src="/a/jquery-1.8.3.js"></script><script src='https://cdn.example/lib.js'></script><script>inline()</script>`;
  const srcs = scriptSources('https://site.example/page', body);
  assert.deepEqual(srcs, ['https://site.example/a/jquery-1.8.3.js', 'https://cdn.example/lib.js']);
});

test('an active scan follows scripts and flags an outdated one', async () => {
  const pages = {
    'https://site.example/': { status: 200, headers: [['content-security-policy', "default-src 'self'"]] as [string, string][], body: '<script src="https://site.example/jquery-1.8.3.min.js"></script>' },
    'https://site.example/jquery-1.8.3.min.js': { status: 200, headers: [] as [string, string][], body: '/*! jQuery v1.8.3 */' },
  };
  const e = new ScanEngine(async (url) => pages[url] ?? { status: 404, headers: [], body: '' });
  e.authorize('site.example', true);
  const r = await e.scan('https://site.example/');
  assert.ok('added' in r);
  assert.ok(e.list().some((f) => f.check === 'vulnerable-library' && f.title.includes('jQuery')), 'script library flagged');
});

test('observing a captured JS response flags an outdated library, without header noise', () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '' }));
  const b64 = Buffer.from('/*! jQuery v2.1.0 */', 'utf8').toString('base64');
  e.observe({
    id: '1', origin: 'proxy',
    request: { method: 'GET', url: 'https://cdn.example/app.js', headers: [] },
    response: { status: 200, statusText: 'OK', headers: [['content-type', 'application/javascript']], body: { b64 }, timingMs: 1 },
    meta: { startedAt: 0, host: 'cdn.example', scheme: 'https' },
  });
  const slugs = e.list().map((f) => f.check);
  assert.ok(slugs.includes('vulnerable-library'));
  assert.ok(!slugs.includes('missing-csp'), 'a script host is not flagged for page headers');
});

test('baseline then changes: new and fixed are reported', () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '' }));
  e.observe(exchange('https://a.example/', [['server', 'nginx/1.0']]));
  assert.equal(e.hasBaseline(), false);
  e.setBaseline();
  assert.equal(e.hasBaseline(), true);
  assert.deepEqual(e.changes(), { added: [], fixed: [] });

  e.observe(exchange('https://a.example/x', [['server', 'nginx/1.0'], ['set-cookie', 'id=1']]));
  const c = e.changes();
  assert.ok(c.added.length > 0 && c.added.every((f) => f.check.startsWith('cookie-')), 'cookie findings are new');
  assert.equal(c.fixed.length, 0);
});

function exchange(url, headers) {
  return {
    id: url, origin: 'proxy',
    request: { method: 'GET', url, headers: [] },
    response: { status: 200, statusText: 'OK', headers, body: { b64: '' }, timingMs: 1 },
    meta: { startedAt: 0, host: new URL(url).host, scheme: 'https' },
  };
}
