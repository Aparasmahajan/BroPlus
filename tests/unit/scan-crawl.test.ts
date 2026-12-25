// The crawler: link extraction, robots.txt, scope/authorization limits, caps and stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScanEngine, pageLinks, parseRobots } from '../../src/plugins/scanner/engine.ts';

test('links are extracted, resolved, de-duplicated; junk schemes dropped', () => {
  const body = `<a href="/a">a</a><a href='b/c'>b</a><a href="#top">t</a><a href="mailto:x@y">m</a>
    <a href="https://other.example/z">o</a><a href="/a#frag">dup</a>`;
  assert.deepEqual(pageLinks('https://site.example/dir/', body), [
    'https://site.example/a',
    'https://site.example/dir/b/c',
    'https://other.example/z',
  ]);
});

test('robots.txt: only the * group, by Disallow prefix', () => {
  const r = parseRobots('User-agent: Googlebot\nDisallow: /g\n\nUser-agent: *\nDisallow: /admin\nDisallow: /private # secret\nAllow: /');
  assert.deepEqual(r.disallow, ['/admin', '/private']);
});

// A little site served from a map, through the engine's injected fetch.
function site(pages) {
  return async (url) => {
    const p = pages[url];
    if (p === undefined) return { status: 404, headers: [], body: '' };
    return { status: 200, headers: [['content-type', 'text/html']], body: p };
  };
}
const link = (href) => `<a href="${href}">x</a>`;

test('a crawl follows same-host links within the page and depth caps, scanning each', async () => {
  const base = 'https://site.example';
  const pages = {
    [`${base}/`]: link('/p1') + link('/p2') + link('https://evil.example/x'),
    [`${base}/p1`]: link('/p3') + '<script src="/jquery-1.8.3.min.js"></script>',
    [`${base}/p2`]: 'no server headers here',
    [`${base}/p3`]: 'deep',
    [`${base}/jquery-1.8.3.min.js`]: '/*! jQuery v1.8.3 */',
    'https://evil.example/x': 'should never be fetched',
  };
  const fetched = [];
  const fetchUrl = (url) => { fetched.push(url); return site(pages)(url); };
  const e = new ScanEngine(fetchUrl);
  e.authorize('site.example', true);

  const r = await e.crawl(`${base}/`, { maxDepth: 1, delayMs: 0, respectRobots: false });
  assert.ok('pages' in r);
  assert.equal(r.pages, 3, 'root + p1 + p2 (p3 is depth 2, beyond maxDepth 1)');
  assert.ok(!fetched.includes('https://evil.example/x'), 'off-host link never fetched');
  assert.ok(e.list().some((f) => f.check === 'vulnerable-library'), 'a script found during the crawl is flagged');
});

test('maxPages stops the crawl early', async () => {
  const base = 'https://m.example';
  const pages = { [`${base}/`]: link('/a') + link('/b') + link('/c') + link('/d'), [`${base}/a`]: '', [`${base}/b`]: '', [`${base}/c`]: '', [`${base}/d`]: '' };
  const e = new ScanEngine(site(pages));
  e.authorize('m.example', true);
  const r = await e.crawl(`${base}/`, { maxPages: 2, maxDepth: 3, delayMs: 0, respectRobots: false });
  assert.equal(r.pages, 2);
});

test('robots.txt disallows are respected during a crawl', async () => {
  const base = 'https://r.example';
  const pages = {
    [`${base}/robots.txt`]: 'User-agent: *\nDisallow: /secret',
    [`${base}/`]: link('/ok') + link('/secret/x'),
    [`${base}/ok`]: 'fine',
    [`${base}/secret/x`]: 'should be skipped',
  };
  const fetched = [];
  const e = new ScanEngine((url) => { fetched.push(url); return site(pages)(url); });
  e.authorize('r.example', true);
  await e.crawl(`${base}/`, { maxDepth: 2, delayMs: 0, respectRobots: true });
  assert.ok(fetched.includes(`${base}/ok`));
  assert.ok(!fetched.includes(`${base}/secret/x`), 'disallowed path not crawled');
});

test('a crawl needs an authorized, in-scope host', async () => {
  const e = new ScanEngine(async () => ({ status: 200, headers: [], body: '' }));
  assert.ok('error' in (await e.crawl('https://x.example/')), 'unauthorized refused');
  e.scope = ['y.example'];
  e.authorize('x.example', true);
  assert.ok('error' in (await e.crawl('https://x.example/')), 'out of scope refused');
});

test('stop ends the crawl, and progress ends with running:false', async () => {
  const base = 'https://s.example';
  const pages = { [`${base}/`]: link('/a') + link('/b'), [`${base}/a`]: link('/c'), [`${base}/b`]: '', [`${base}/c`]: '' };
  const e = new ScanEngine(site(pages));
  e.authorize('s.example', true);
  const progress = [];
  e.onCrawl = (p) => { progress.push(p); if (p.done === 1) e.stopCrawl(); };
  const r = await e.crawl(`${base}/`, { maxPages: 10, maxDepth: 3, delayMs: 0, respectRobots: false });
  assert.ok(r.pages <= 2, `stopped early, got ${r.pages}`);
  assert.equal(progress.at(-1).running, false);
  assert.equal(e.isCrawling(), false);
});
