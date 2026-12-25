import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTime, nextOpening, withinHours } from '../../src/shared/hours.ts';
import { RateLimiter } from '../../src/main/rate-limit.ts';

const at = (h: number, m = 0) => new Date(2026, 11, 24, h, m);
test('download hours: same day, past midnight, all day, off', () => {
  const night = { on: true, from: '01:00', to: '07:00' };
  assert.deepEqual([0, 1, 6, 7, 13].map((h) => withinHours(night, at(h))), [false, true, true, false, false]);
  const late = { on: true, from: '22:30', to: '06:00' };
  assert.deepEqual([withinHours(late, at(22, 29)), withinHours(late, at(22, 30)), withinHours(late, at(0)), withinHours(late, at(6))], [false, true, true, false]);
  assert.ok(withinHours({ on: true, from: '05:00', to: '05:00' }, at(12)));
  assert.ok(withinHours({ ...night, on: false }, at(12)));
});
test('next opening is always ahead', () => {
  const h = { on: true, from: '01:00', to: '07:00' };
  assert.equal(nextOpening(h, at(0, 30)), at(1).getTime());
  assert.equal(nextOpening(h, at(1)), new Date(2026, 11, 25, 1).getTime());
  assert.ok(isTime('23:59') && !isTime('24:00') && !isTime('1:00') && !isTime(5));
});
test('the stricter of two limits decides', () => {
  const all = new RateLimiter(1000), own = new RateLimiter(100);
  assert.equal(Math.max(all.take(100, 0), own.take(100, 0)), 1000);
});
