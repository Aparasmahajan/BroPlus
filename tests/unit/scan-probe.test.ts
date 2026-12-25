// Active probes: injection-point discovery, the response checks, and the gated engine.probe loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROBE_MARKER_HOST, buildTestUrl, injectionPoints, isOpenRedirect, looksLikeSqlError, reflectsMarkup,
} from '../../src/plugins/scanner/probe.ts';
import { ScanEngine } from '../../src/plugins/scanner/engine.ts';

test('injection points come from the URL query and from GET forms', () => {
  const body = `<form action="/search" method="get"><input name="q" value="x"><input name="lang"></form>
    <form action="/post" method="post"><input name="ignored"></form>`;
  const pts = injectionPoints('https://site.example/page?id=5&ref=a', body);
  const q = pts.find((p) => p.action.endsWith('/page'));
  assert.deepEqual(q.params.sort(), ['id', 'ref']);
  assert.deepEqual(q.values, { id: '5', ref: 'a' });
  const form = pts.find((p) => p.action.endsWith('/search'));
  assert.deepEqual(form.params.sort(), ['lang', 'q']);
  assert.ok(!pts.some((p) => p.action.endsWith('/post')), 'POST forms are skipped');
});

test('buildTestUrl injects into one parameter and fillers the rest', () => {
  const pt = { action: 'https://s.example/x', params: ['a', 'b'], values: { a: '1', b: '2' } };
  assert.equal(buildTestUrl(pt, 'a', 'PAYLOAD'), 'https://s.example/x?a=PAYLOAD&b=2');
});

test('reflected markup is detected only when angle brackets survive', () => {
  assert.ok(reflectsMarkup('<p><brox1></p>', 'brox1'));
  assert.ok(!reflectsMarkup('&lt;brox1&gt;', 'brox1'), 'encoded reflection is safe');
});

test('SQL error signatures', () => {
  assert.ok(looksLikeSqlError('You have an error in your SQL syntax; ... MySQL'));
  assert.ok(looksLikeSqlError('Warning: SQLSTATE[42000]'));
  assert.ok(!looksLikeSqlError('welcome home'));
});

test('open redirect needs a 3xx to the marker host', () => {
  assert.ok(isOpenRedirect(302, [['location', `https://${PROBE_MARKER_HOST}/x`]], PROBE_MARKER_HOST));
  assert.ok(!isOpenRedirect(200, [['location', `https://${PROBE_MARKER_HOST}/x`]], PROBE_MARKER_HOST), 'not a redirect');
  assert.ok(!isOpenRedirect(302, [['location', 'https://same-site.example/x']], PROBE_MARKER_HOST), 'internal redirect is fine');
});

test('probing is refused without authorization or scope', async () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '' }));
  assert.ok('error' in (await e.probe('https://x.example/p?q=1')), 'unauthorized refused');
  let touched = false;
  const e2 = new ScanEngine(async () => { touched = true; return { status: 200, headers: [], body: '' }; });
  await e2.probe('https://x.example/p?q=1');
  assert.equal(touched, false, 'no request is sent to an unauthorized host');
});

test('probe confirms reflected XSS, SQLi and open redirect on a vulnerable endpoint', async () => {
  // A toy server: q reflects raw, id raises an SQL error with a quote, next redirects anywhere.
  const fetchUrl = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/vuln') {
      const q = u.searchParams.get('q') ?? '';
      const id = u.searchParams.get('id') ?? '';
      const next = u.searchParams.get('next') ?? '';
      if (next.startsWith('http')) return { status: 302, headers: [['location', next]], body: '' };
      if (id.includes("'")) return { status: 500, headers: [['content-type', 'text/html']], body: 'You have an error in your SQL syntax; MySQL' };
      return { status: 200, headers: [['content-type', 'text/html']], body: `<div>results for ${q}</div>` };
    }
    return { status: 200, headers: [], body: '' };
  };
  const e = new ScanEngine(fetchUrl);
  e.authorize('app.example', true);
  const r = await e.probe('https://app.example/vuln?q=hi&id=1&next=/home');
  assert.ok('tests' in r && r.tests > 0, JSON.stringify(r));
  const checks = new Set(e.list().map((f) => f.check));
  assert.ok(checks.has('reflected-xss'), 'XSS found');
  assert.ok(checks.has('sql-injection'), 'SQLi found');
  assert.ok(checks.has('open-redirect'), 'open redirect found');
});

test('a safe endpoint yields no active findings', async () => {
  const fetchUrl = async (url) => {
    const q = new URL(url).searchParams.get('q') ?? '';
    // Reflects, but HTML-encoded; never errors; never redirects.
    const enc = q.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return { status: 200, headers: [['content-type', 'text/html']], body: `<div>${enc}</div>` };
  };
  const e = new ScanEngine(fetchUrl);
  e.authorize('safe.example', true);
  const r = await e.probe('https://safe.example/s?q=hi');
  assert.ok('tests' in r);
  assert.equal(e.list().filter((f) => ['reflected-xss', 'sql-injection', 'open-redirect'].includes(f.check)).length, 0);
});

test('probe reports when there is nothing to inject', async () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '<p>no params, no forms</p>' }));
  e.authorize('p.example', true);
  assert.ok('error' in (await e.probe('https://p.example/')));
});
