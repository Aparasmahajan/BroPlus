// The desktop's real sync engine + server around a small in-memory "app", for the Android
// client's tests (SyncInteropTest) and for trying the app without a desktop. Not shipped.
//   node sync-server.cjs → prints one line: {"link":"bro://pair?…","port":…}
// Then each line on stdin is a command: add <url> <title> | del <url> | dump | profile <id> <name>
import { createInterface } from 'node:readline';
import { SyncEngine, newJournal } from '../../src/main/sync/engine';
import { SyncServer } from '../../src/main/sync/server';
import { hashId, keyId, newKey } from '../../src/main/sync/crypto';
import type { SyncRequest } from '../../src/shared/sync';

type Mark = { url: string; title: string; ts: number };
const marks = new Map<string, Mark>();
const profiles = new Map([['default', { id: 'default', name: 'Personal', color: '#4f46e5' }]]);
const other = new Map<string, unknown>(); // everything else, as received
let journal = newJournal();
const bk = (url: string) => `bm/default/${hashId(url)}`;

const engine = new SyncEngine(
  { get: () => journal, set: (j) => { journal = j; }, flush() {} },
  {
    collect: () => new Map([
      ...[...profiles.values()].map((p) => [`pf/${p.id}`, { v: p, ts: p.id === 'default' ? 0 : 1 }] as const),
      ...[...marks.values()].map((b) => [bk(b.url), { v: b, ts: b.ts }] as const),
      ...[...other].map(([k, v]) => [k, { v, ts: 1 }] as const),
    ]),
    lost: () => [],
    trimmed: () => false,
    apply(changes) {
      for (const c of changes) {
        if (c.k.startsWith('bm/default/')) {
          if (c.d) { for (const u of [...marks.keys()]) if (bk(u) === c.k) marks.delete(u); } else marks.set((c.v as Mark).url, c.v as Mark);
        } else if (c.k.startsWith('pf/')) profiles.set((c.v as { id: string }).id, c.v as never);
        else if (c.d) other.delete(c.k);
        else other.set(c.k, c.v);
      }
    },
  },
);
const key = newKey();
const self = { id: 'desktop-test', name: 'Test desktop', platform: 'linux' };
const server = new SyncServer({
  keyFor: (id) => (id === keyId(key) ? key : undefined),
  handle(_id, req: SyncRequest) {
    const base = { v: 1 as const, srv: self, epoch: engine.epoch, now: Date.now() };
    if (req.bye) return { v: 1, bye: true };
    if (req.epoch !== engine.epoch) return { ...base, seq: 0, reset: true, recs: [] };
    const { recs, seq } = engine.exchange(req.recs, req.since, (k) => k !== `tb/${req.dev.id}`);
    return { ...base, seq, recs };
  },
});
const host = process.argv[2] ?? '127.0.0.1';
void server.start(Number(process.argv[3] ?? 0), '0.0.0.0').then((port) => {
  const q = new URLSearchParams({ v: '1', h: host, p: String(port), k: key.toString('base64url'), i: self.id, n: self.name });
  console.log(JSON.stringify({ link: `bro://pair?${q}`, port }));
});
createInterface({ input: process.stdin }).on('line', (line) => {
  const [cmd, a, ...rest] = line.split(' ');
  if (cmd === 'add') marks.set(a, { url: a, title: rest.join(' ') || a, ts: Date.now() });
  if (cmd === 'del') marks.delete(a);
  if (cmd === 'profile') profiles.set(a, { id: a, name: rest.join(' '), color: '#16a34a' });
  engine.refresh();
  if (cmd === 'tab') engine.put('tb/desktop-test', { ...self, ts: Date.now(), tabs: [{ url: a, title: rest.join(' ') }] });
  if (cmd === 'send') engine.put(`sd/${hashId(a)}`, { to: rest[0], from: self.id, url: a, title: 'sent', ts: Date.now() });
  console.log(JSON.stringify({ marks: [...marks.values()], profiles: [...profiles.values()], other: Object.fromEntries(other), tabs: engine.stored('tb/') }));
}).on('close', () => process.exit(0));
