// Sync engine + server, with in-memory "devices" (no Electron).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { SyncEngine, newJournal } from '../../src/main/sync/engine.ts';
import { SyncServer } from '../../src/main/sync/server.ts';
import { REQUEST_AAD, discoveryProof, hashId, keyId, newKey, open, responseAad, seal } from '../../src/main/sync/crypto.ts';

const mem = (v) => { let x = v; return { get: () => x, set: (n) => { x = n; }, flush() {} }; };
const bk = (url) => `bm/default/${hashId(url)}`;

function world() {
  const w = { now: 1_000_000, marks: new Map(), lost: [], cap: Infinity, profiles: ['default'], engine: null, store: mem(newJournal()) };
  const source = {
    collect: () => new Map([
      ...w.profiles.map((p) => [`pf/${p}`, { v: { id: p }, ts: 0 }]),
      ...[...w.marks.values()].map((b) => [bk(b.url), { v: b, ts: b.ts }]),
    ]),
    lost: () => w.lost,
    trimmed: () => false,
    apply: (cs) => { for (const c of cs) { if (!c.k.startsWith('bm/')) continue; if (c.d) { for (const [u] of w.marks) if (bk(u) === c.k) w.marks.delete(u); } else w.marks.set(c.v.url, c.v); } },
  };
  w.boot = () => (w.engine = new SyncEngine(w.store, source, () => w.now));
  w.add = (url, title = url, ts = w.now) => w.marks.set(url, { url, title, ts });
  w.boot();
  return w;
}
const all = () => true;

test('add, edit and delete travel; nothing is sent twice', () => {
  const w = world();
  w.add('https://a/');
  let r = w.engine.exchange([], 0, all);
  assert.equal(r.recs.filter((x) => x.k.startsWith('bm/')).length, 1);
  assert.equal(w.engine.exchange([], r.seq, all).recs.length, 0);
  w.now += 1000; w.add('https://a/', 'new title', 1);
  r = w.engine.exchange([], r.seq, all);
  assert.equal(r.recs[0].v.title, 'new title');
  w.now += 1000; w.marks.clear();
  r = w.engine.exchange([], r.seq, all);
  assert.deepEqual(r.recs, [{ k: bk('https://a/'), m: w.now, d: true }]);
  assert.ok(!JSON.stringify(w.store.get()).includes('https://a/'), 'no readable URL left after deletion');
});

test('newest wins, both ways; a refused change is answered with the current value', () => {
  const w = world();
  w.add('https://a/', 'desktop', 500);
  const first = w.engine.exchange([], 0, all);
  const k = bk('https://a/');
  const older = w.engine.exchange([{ k, m: 100, v: { url: 'https://a/', title: 'old phone', ts: 100 } }], first.seq, all);
  assert.equal(w.marks.get('https://a/').title, 'desktop');
  assert.equal(older.recs[0].v.title, 'desktop');
  w.engine.exchange([{ k, m: 900, v: { url: 'https://a/', title: 'phone', ts: 100 } }], older.seq, all);
  assert.equal(w.marks.get('https://a/').title, 'phone');
  const del = w.engine.exchange([{ k, m: 950, d: true }], older.seq, all);
  assert.equal(w.marks.size, 0);
  assert.equal(del.recs.length, 0, 'own change is not echoed');
});

test('an unreadable file never deletes anything elsewhere', () => {
  const w = world();
  for (let i = 0; i < 20; i++) w.add(`https://x/${i}`);
  const { seq } = w.engine.exchange([], 0, all);
  const epoch = w.engine.epoch;
  w.marks.clear(); w.lost = ['bm/default/']; w.boot();
  assert.notEqual(w.engine.epoch, epoch, 'phones are told to resend');
  assert.equal(w.engine.exchange([], seq, all).recs.filter((r) => r.d).length, 0);
});

test('a profile removed here is ignored, not deleted elsewhere', () => {
  const w = world();
  w.profiles.push('work');
  const { seq } = w.engine.exchange([], 0, all);
  w.profiles.pop();
  assert.equal(w.engine.exchange([{ k: 'bm/work/abc', m: 5, v: {} }], seq, all).recs.length, 0);
  assert.ok(!w.store.get().entries['bm/work/abc']);
});

test('bad records are skipped and a far-future clock is capped', () => {
  const w = world();
  w.engine.exchange([null, {}, { k: '../../etc', m: 1, v: 1 }, { k: bk('https://f/'), m: 9e15, v: { url: 'https://f/', title: 'f', ts: 1 } }], 0, all);
  assert.equal(w.store.get().entries[bk('https://f/')].m, w.now + 60_000);
});

test('server: right key only, response bound to its request, discovery', async () => {
  const key = newKey();
  const s = new SyncServer({ keyFor: (id) => (id === keyId(key) ? key : undefined), handle: (_id, req) => ({ v: 1, echo: req.recs }) as never });
  const port = await s.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${port}/v1/sync`;
  try {
    const msg = { v: 1, dev: { id: 'phone-123', name: 'P', platform: 'android' }, epoch: '', since: 0, recs: [1] };
    const body = seal(key, REQUEST_AAD, msg);
    const post = (id, b) => fetch(url, { method: 'POST', headers: { 'x-bro-key': id }, body: b });
    const res = await post(keyId(key), body);
    const out = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(open(key, responseAad(body.subarray(0, 12)), out).echo, [1]);
    assert.throws(() => open(key, responseAad(Buffer.alloc(12)), out));
    assert.equal((await post('0'.repeat(16), body)).status, 404);
    const bad = Buffer.from(body); bad[20] ^= 1;
    assert.equal((await post(keyId(key), bad)).status, 403);
    assert.equal((await fetch(url)).status, 404);
    const nonce = 'ab'.repeat(16);
    const reply = await new Promise((ok, no) => {
      const u = createSocket('udp4');
      setTimeout(() => no(new Error('no reply')), 2000).unref();
      u.on('message', (m) => { u.close(); ok(m.toString()); });
      u.send(`BRO?${keyId(key)}${nonce}`, port, '127.0.0.1');
    });
    assert.equal(reply, `BRO!${nonce}:${port}:${discoveryProof(key, nonce, port)}`);
  } finally { s.stop(); }
});
