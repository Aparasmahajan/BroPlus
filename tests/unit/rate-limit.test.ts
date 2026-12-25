import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../../src/main/rate-limit.ts';
import { hostKey, onList } from '../../src/shared/sites.ts';

test('many connections together stay under the limit', () => {
  const l = new RateLimiter();
  l.rate = 1_000_000;
  // 8 connections, each reading 64 KB, then waiting as told, for 10 simulated seconds.
  const next = Array.from({ length: 8 }, () => 0);
  let bytes = 0;
  for (let now = 0; now < 10_000; now++) for (let i = 0; i < 8; i++) if (next[i] <= now) { bytes += 65_536; next[i] = now + Math.max(1, l.take(65_536, now)); }
  assert.ok(bytes > 9_500_000 && bytes < 10_700_000, `${bytes} bytes in 10 s`);
});

test('no limit means no waiting, also right after one was lifted', () => {
  const l = new RateLimiter();
  assert.equal(l.take(1e9, 0), 0);
  l.rate = 1000;
  assert.equal(l.take(1000, 0), 1000);
  l.rate = 0;
  assert.equal(l.take(1e9, 1), 0);
  l.rate = 1000;
  assert.equal(l.take(1000, 2), 1000); // no old debt
});

test('sites', () => {
  assert.equal(hostKey('https://www.example.com/a'), 'example.com');
  assert.equal(hostKey('file:///etc/x'), '');
  assert.equal(hostKey('junk'), '');
  assert.ok(onList('m.example.com', ['example.com']));
  assert.ok(!onList('badexample.com', ['example.com']));
  assert.ok(!onList('', ['example.com']));
});
