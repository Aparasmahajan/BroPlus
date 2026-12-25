// The intercepting proxy's engine against a local server, with a stand-in for the Electron session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { mkdtempSync, rmSync, statSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCACertificate } from 'mockttp';
import { ProxyAgent, request } from 'undici';
import { ProxyEngine } from '../../src/plugins/proxy/engine.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
const dir = mkdtempSync(join(tmpdir(), 'bro-plus-proxy-'));
const seen = [];
const calls = [];
let verify = null;
const session = {
  setProxy: async (c) => void calls.push(c),
  setCertificateVerifyProc: (f) => { verify = f; },
};
let srv, base, e, agent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 100; i++) { const v = f(); if (v) return v; await sleep(20); } assert.fail('timed out'); };
const go = (path, o = {}) => request(base + path, { dispatcher: agent, ...o }).then(async (r) => ({ status: r.statusCode, text: await r.body.text() }));
const entry = (path) => until(() => e.list().find((x) => x.request.url === base + path));
const got = (path) => seen.find((s) => s.url === path);
const values = (s, name) => s.raw.filter((_, i) => i % 2 && s.raw[i - 1].toLowerCase() === name);

before(async () => {
  srv = http.createServer((q, s) => {
    const parts = [];
    q.on('data', (c) => parts.push(c));
    q.on('end', () => {
      seen.push({ url: q.url, method: q.method, raw: q.rawHeaders, body: Buffer.concat(parts) });
      if (q.url === '/png') return s.end(PNG);
      if (q.url === '/gzip') { s.setHeader('content-encoding', 'gzip'); return s.end(zlib.gzipSync('squeezed')); }
      if (q.url === '/never') return;
      s.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
  e = new ProxyEngine(session, dir);
  await e.start();
  agent = new ProxyAgent({ uri: `http://127.0.0.1:${e.port}`, proxyTunnel: false });
});
after(async () => {
  await agent.destroy();
  await e.stop();
  srv.closeAllConnections();
  srv.close();
  rmSync(dir, { recursive: true, force: true });
});

test('history keeps request bodies, text and binary', async () => {
  await go('/post', { method: 'POST', body: '{"a":1}' });
  assert.deepEqual((await entry('/post')).request.body, { kind: 'text', text: '{"a":1}' });
  await go('/upload', { method: 'POST', body: PNG });
  assert.equal((await entry('/upload')).request.body.b64, PNG.toString('base64'));
});

test('history keeps response bytes, unpacked', async () => {
  await go('/png');
  assert.equal((await entry('/png')).response.body.b64, PNG.toString('base64'));
  await go('/gzip');
  assert.equal(Buffer.from((await entry('/gzip')).response.body.b64, 'base64').toString(), 'squeezed');
});

test('requests that are not held pass untouched', async () => {
  await go('/case', { headers: { 'X-CaSe': 'kept' } });
  assert.ok(got('/case').raw.includes('X-CaSe'));
});

test('a request the page gives up on is listed without a response', async () => {
  const stop = new AbortController();
  const r = go('/never', { signal: stop.signal }).catch(() => {});
  await until(() => got('/never'));
  stop.abort();
  await r;
  const x = await entry('/never');
  assert.equal(x.response, undefined);
  assert.ok(x.meta.notes);
});

test('many requests to localhost at once, on IPv4 or IPv6', async () => {
  const six = http.createServer((_q, s) => s.end('six'));
  const v6 = await new Promise((ok) => six.once('error', () => ok(false)).listen(0, '::1', () => ok(true)));
  const ask = (port) => Promise.all(Array.from({ length: 12 }, (_, i) => request(`http://localhost:${port}/many${i}`, { dispatcher: agent }).then((r) => r.body.text())));
  assert.deepEqual(new Set(await ask(srv.address().port)), new Set(['ok']));
  if (v6) assert.deepEqual(new Set(await ask(six.address().port)), new Set(['six']));
  six.close();
});

test('Repeater: repeated headers, a changed body, packed answers', async () => {
  await e.repeater({ method: 'POST', url: `${base}/rep`, headers: [['X-A', '1'], ['X-A', '2'], ['Content-Length', '999'], ['Connection', 'keep-alive']], body: { kind: 'text', text: 'new' } });
  assert.deepEqual(values(got('/rep'), 'x-a'), ['1', '2']);
  assert.equal(got('/rep').body.toString(), 'new');
  const x = await e.repeater({ method: 'GET', url: `${base}/gzip`, headers: [['Accept-Encoding', 'gzip']] });
  assert.equal(Buffer.from(x.response.body.b64, 'base64').toString(), 'squeezed');
});

test('intercept: edits go out whole, unedited and dropped requests do as told', async () => {
  e.setIntercept(true);
  const a = go('/edit', { method: 'POST', body: 'short', headers: { cookie: 'a=1' } });
  const [p] = await until(() => e.held().length && e.held());
  const r = p.exchange.request;
  assert.equal(r.body.text, 'short');
  e.resolveHold(p.holdId, true, { ...r, headers: [...r.headers, ['X-B', '1'], ['X-B', '2']], body: { kind: 'text', text: 'a longer body' } });
  assert.equal((await a).text, 'ok');
  assert.equal(got('/edit').body.toString(), 'a longer body');
  assert.deepEqual(values(got('/edit'), 'x-b').join(', ').split(', '), ['1', '2']);
  assert.equal(values(got('/edit'), 'host').length, 1);
  assert.equal((await entry('/edit')).request.body.text, 'a longer body');

  const b = go('/empty', { method: 'POST', body: 'remove me' });
  const [q] = await until(() => e.held().length && e.held());
  e.resolveHold(q.holdId, true, { ...q.exchange.request, body: undefined });
  await b;
  assert.equal(got('/empty').body.length, 0);

  const c = go('/same', { method: 'POST', body: PNG });
  const [s] = await until(() => e.held().length && e.held());
  e.resolveHold(s.holdId, true, structuredClone(s.exchange.request));
  await c;
  assert.ok(got('/same').body.equals(PNG));

  const d = go('/dropped');
  const [t] = await until(() => e.held().length && e.held());
  e.resolveHold(t.holdId, false);
  assert.equal((await d).status, 504);
  assert.equal(got('/dropped'), undefined);
  e.setIntercept(false);
});

test('turning intercept off lets every held request go', async () => {
  const released = [];
  e.onReleased = (id) => released.push(id);
  e.setIntercept(true);
  const all = ['/h1', '/h2', '/h3'].map((p) => go(p));
  await until(() => e.held().length === 3);
  e.setIntercept(false);
  assert.deepEqual((await Promise.all(all)).map((r) => r.status), [200, 200, 200]);
  assert.equal(released.length, 3);
});

test('a held request the page gives up on is let go', async () => {
  e.setIntercept(true);
  const stop = new AbortController();
  const r = go('/gone', { signal: stop.signal }).catch(() => {});
  await until(() => e.held().length === 1);
  stop.abort();
  await r;
  await until(() => e.held().length === 0);
  e.setIntercept(false);
  assert.equal(got('/gone'), undefined);
});

test('only certificates of our own CA are trusted', async () => {
  const ask = (pem) => new Promise((ok) => verify({ hostname: 'x', certificate: { data: pem }, verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID' }, ok));
  const other = await generateCACertificate();
  assert.equal(await ask(other.cert), -3);
  assert.equal(await ask('junk'), -3);
  assert.equal(await ask(await e.caCertPem()), 0);
});

test('a server with a bad certificate is refused', async () => {
  const bad = await generateCACertificate();
  const tls = https.createServer({ key: bad.key, cert: bad.cert }, (_q, s) => s.end('secret'));
  await new Promise((r) => tls.listen(0, '127.0.0.1', r));
  const a = new ProxyAgent({ uri: `http://127.0.0.1:${e.port}`, requestTls: { rejectUnauthorized: false } });
  try {
    const r = await request(`https://127.0.0.1:${tls.address().port}/`, { dispatcher: a });
    assert.equal(r.statusCode, 502);
    assert.ok(!(await r.body.text()).includes('secret'));
  } finally {
    await a.destroy();
    tls.close();
  }
});

test('the CA key is for the user only, also one made by an older version', { skip: process.platform === 'win32' }, async () => {
  const key = join(dir, 'proxy', 'ca.key.pem');
  assert.equal(statSync(key).mode & 0o777, 0o600);
  const before = readFileSync(key, 'utf8');
  chmodSync(key, 0o664);
  await e.caCertPem();
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.equal(readFileSync(key, 'utf8'), before);
});

test('stopping puts the system proxy settings and normal certificate checks back', async () => {
  assert.equal(calls[0].proxyBypassRules, '<-loopback>');
  await e.stop();
  assert.deepEqual(calls.at(-1), { mode: 'system' });
  assert.equal(verify, null);
  assert.equal(e.running, false);
});
