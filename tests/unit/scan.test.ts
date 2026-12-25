// The scanner's passive checks, de-duplication, the authorization gate, and the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countBySeverity, reportHtml, reportMarkdown, runPassiveChecks, sortFindings, type ScanTarget } from '../../src/shared/scan.ts';
import { ScanEngine } from '../../src/plugins/scanner/engine.ts';

const target = (over: Partial<ScanTarget> = {}): ScanTarget => ({
  url: 'https://site.example/',
  host: 'site.example',
  scheme: 'https',
  status: 200,
  headers: [],
  body: '',
  ...over,
});
const slugs = (t: ScanTarget) => new Set(runPassiveChecks(t).map((f) => f.check));

test('a bare HTTPS response trips the header checks', () => {
  const s = slugs(target());
  for (const want of ['missing-csp', 'missing-hsts', 'clickjacking', 'missing-nosniff', 'missing-referrer-policy']) {
    assert.ok(s.has(want), `expected ${want}`);
  }
});

test('good security headers clear those checks', () => {
  const s = slugs(target({
    headers: [
      ['content-security-policy', "default-src 'self'; frame-ancestors 'none'"],
      ['strict-transport-security', 'max-age=31536000'],
      ['x-content-type-options', 'nosniff'],
      ['referrer-policy', 'strict-origin-when-cross-origin'],
    ],
  }));
  for (const gone of ['missing-csp', 'missing-hsts', 'clickjacking', 'missing-nosniff', 'missing-referrer-policy']) {
    assert.ok(!s.has(gone), `did not expect ${gone}`);
  }
});

test('HSTS is only asked of HTTPS, and a short max-age is flagged', () => {
  assert.ok(!slugs(target({ scheme: 'http', url: 'http://site.example/' })).has('missing-hsts'));
  assert.ok(slugs(target({ headers: [['strict-transport-security', 'max-age=60']] })).has('weak-hsts'));
});

test('cookie flags: Secure, HttpOnly and SameSite', () => {
  const findings = runPassiveChecks(target({ headers: [['set-cookie', 'sid=abc; Path=/']] }));
  const checks = new Set(findings.map((f) => f.check));
  assert.ok(checks.has('cookie-insecure') && checks.has('cookie-nohttponly') && checks.has('cookie-nosamesite'));
  // A properly flagged cookie trips none of them.
  assert.equal(
    runPassiveChecks(target({ headers: [['set-cookie', 'sid=abc; Secure; HttpOnly; SameSite=Lax']] })).filter((f) => f.check.startsWith('cookie-')).length,
    0,
  );
});

test('version disclosure in Server and X-Powered-By', () => {
  const s = slugs(target({ headers: [['server', 'nginx/1.18.0'], ['x-powered-by', 'PHP/8.1']] }));
  assert.ok(s.has('server-version') && s.has('powered-by'));
  assert.ok(!slugs(target({ headers: [['server', 'nginx']] })).has('server-version'), 'no digits, no finding');
});

test('mixed content only on HTTPS pages', () => {
  assert.ok(slugs(target({ body: '<img src="http://cdn.example/x.png">' })).has('mixed-content'));
  assert.ok(!slugs(target({ scheme: 'http', url: 'http://site.example/', body: '<img src="http://cdn.example/x.png">' })).has('mixed-content'));
});

test('error/listing body leaks are high severity', () => {
  const f = runPassiveChecks(target({ body: 'You have an error in your SQL syntax; check the manual for MySQL' }));
  const leak = f.find((x) => x.check === 'info-leak');
  assert.ok(leak && leak.severity === 'high');
});

test('findings carry stable ids, so the engine de-duplicates them', () => {
  const fetchUrl = async () => ({ status: 200, headers: [] as [string, string][], body: '' });
  const e = new ScanEngine(fetchUrl);
  const t = target();
  const ids = runPassiveChecks(t).map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique within one response');
  assert.equal(runPassiveChecks(t).map((f) => f.id).join(), ids.join(), 'ids are stable across runs');
});

test('the engine scans only authorized, in-scope hosts', async () => {
  let fetched = 0;
  const fetchUrl = async () => {
    fetched++;
    return { status: 200, headers: [['server', 'nginx/1.0']] as [string, string][], body: '' };
  };
  const e = new ScanEngine(fetchUrl);

  assert.deepEqual(await e.scan('not a url'), { error: 'That is not a valid http(s) URL.' });
  assert.ok('error' in (await e.scan('https://site.example/')), 'refused until authorized');
  assert.equal(fetched, 0, 'no request to an unauthorized host');

  e.authorize('site.example', true);
  const r = await e.scan('https://site.example/');
  assert.ok('added' in r && r.added > 0);
  assert.equal(fetched, 1);

  e.scope = ['only-this.example'];
  assert.ok('error' in (await e.scan('https://site.example/')), 'out of scope is refused');
  assert.equal(fetched, 1);
});

test('observing proxy traffic adds findings for in-scope hosts, de-duplicated', () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '' }));
  const ex = {
    id: '1', origin: 'proxy' as const,
    request: { method: 'GET', url: 'https://obs.example/', headers: [] as [string, string][] },
    response: { status: 200, statusText: 'OK', headers: [['server', 'Apache/2.4.1']] as [string, string][], body: { b64: '' }, timingMs: 1 },
    meta: { startedAt: 0, host: 'obs.example', scheme: 'https' as const },
  };
  e.observe(ex);
  const before = e.list().length;
  assert.ok(before > 0);
  e.observe(ex); // same again
  assert.equal(e.list().length, before, 'no duplicates');
  e.scope = ['elsewhere.example'];
  e.clear();
  e.observe(ex);
  assert.equal(e.list().length, 0, 'out of scope is ignored');
});

test('the report lists findings, most severe first, in Markdown and HTML', () => {
  const findings = runPassiveChecks(target({ headers: [['set-cookie', 'sid=x']], body: 'ORA-01234: oops' }));
  const sorted = sortFindings(findings);
  assert.equal(sorted[0].severity, 'high');
  const n = countBySeverity(findings);

  const md = reportMarkdown(findings, 'site.example');
  assert.ok(md.startsWith('# Scan report — site.example'));
  assert.ok(md.includes(`${n.high} high`));
  for (const f of findings) assert.ok(md.includes(f.title), `md mentions ${f.title}`);

  const html = reportHtml(findings, 'site.example');
  assert.ok(html.includes('<table>') && html.includes('Scan report'));
  assert.ok(!reportHtml([{ ...findings[0], title: '<script>x</script>' }], 's').includes('<script>x</script>'), 'html is escaped');
});
