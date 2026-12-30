import assert from 'node:assert/strict';
import test from 'node:test';
import { monthlyAllowance } from '../web/public/copilot-allowance.js';
import { usageWindows } from '../providers/usage.js';

const allowanceOn = (date, remaining = 35, reset = null) => monthlyAllowance({ remaining, reset }, new Date(date));

test('Copilot allowance separates in-pace, excess and remaining usage', () => {
  assert.deepEqual(allowanceOn('2026-04-16T12:30Z'), { actual: 65, expected: 50, green: 50, red: 15, grey: 35 });
  assert.deepEqual(allowanceOn('2026-04-16T12:30Z', 65), { actual: 35, expected: 50, green: 35, red: 0, grey: 65 });
  assert.equal(allowanceOn('2026-04-16', -1).grey, 0);
  assert.equal(allowanceOn('2026-04-16', 101).actual, 0);
  assert.equal(allowanceOn('2026-04-16', null), null);
  assert.equal(monthlyAllowance({ remaining: 100, unlimited: true }), null);
});

test('pacing follows UTC calendar days, leap years and the provider reset', () => {
  assert.equal(allowanceOn('2024-02-15').expected, (14 / 29) * 100);
  assert.equal(allowanceOn('2026-02-15').expected, 50);
  assert.equal(allowanceOn('2026-01-16').expected, (15 / 31) * 100);
  assert.equal(allowanceOn('2026-04-01').expected, 0);
  const reset = Date.parse('2026-05-10T00:00:00Z');
  assert.equal(allowanceOn('2026-04-25', 35, reset).expected, 50);
  assert.equal(allowanceOn('2026-04-24T23:59:59Z', 35, reset).expected, (14 / 30) * 100);
  assert.equal(allowanceOn('2026-06-16', 35, reset).expected, 50, 'stale reset falls back to the current calendar month');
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
