import assert from 'node:assert/strict';
import test from 'node:test';
import { monthlyAllowance } from '../web/public/copilot-allowance.js';
import { usageWindows } from '../providers/usage.js';

const allowanceOn = (date, remaining = 35, reset = null) => monthlyAllowance({ remaining, reset }, new Date(date));

test('Copilot pacing diverges around the midpoint and handles first- and last-day extremes', () => {
  assert.deepEqual(allowanceOn('2026-04-15', 50), { actual: 50, expected: 50, difference: 0, position: 50 });
  assert.deepEqual(allowanceOn('2026-04-15', 25), { actual: 75, expected: 50, difference: -25, position: 37.5 });
  assert.deepEqual(allowanceOn('2026-04-15', 75), { actual: 25, expected: 50, difference: 25, position: 62.5 });
  assert.ok(allowanceOn('2026-04-01', -1).position < 2);
  assert.equal(allowanceOn('2026-04-30', 101).position, 100);
  assert.equal(allowanceOn('2026-04-16', null), null);
  assert.equal(monthlyAllowance({ remaining: 100, unlimited: true }), null);
});

test('pacing follows UTC calendar days, leap years and the provider reset', () => {
  assert.equal(allowanceOn('2024-02-15').expected, (15 / 29) * 100);
  assert.equal(allowanceOn('2026-02-15').expected, (15 / 28) * 100);
  assert.equal(allowanceOn('2026-01-16').expected, (16 / 31) * 100);
  const reset = Date.parse('2026-05-10T00:00:00Z');
  assert.ok(allowanceOn('2026-04-10', 0, reset).position < 2);
  assert.equal(allowanceOn('2026-05-09', 100, reset).position, 100);
  assert.equal(allowanceOn('2026-04-24T23:59:59Z', 35, reset).expected, 50);
  assert.equal(allowanceOn('2026-06-15', 35, reset).expected, 50, 'stale reset falls back to the current calendar month');
});

test('Copilot usage keeps Coding first and does not report a completion allowance', () => {
  const results = usageWindows('copilot', { quota_reset_date_utc: '2026-05-01T00:00:00Z', quota_snapshots: {
    completions: { entitlement: 100, remaining: 90 }, chat: { unlimited: true }, premium_interactions: { percent_remaining: 35 }
  } });
  assert.deepEqual(results, [
    { label: 'Coding', remaining: 35, reset: Date.UTC(2026, 4, 1) },
    { label: 'chat', remaining: 100, reset: Date.UTC(2026, 4, 1), unlimited: true }
  ]);
});
