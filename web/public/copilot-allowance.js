const dayMs = 86_400_000;
const clampPercent = value => Math.max(0, Math.min(100, value));
const utcDay = date => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

// Billing dates are UTC. Treat the reset day as the first day of the next cycle.
function monthlyCycle(now, reset) {
  const today = utcDay(now);
  if (Number.isFinite(reset)) {
    const date = new Date(reset);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const previousMonthDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const start = Date.UTC(year, month - 1, Math.min(date.getUTCDate(), previousMonthDays));
    const end = utcDay(date);
    if (today >= start && today < end) return { today, start, end };
  }
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return { today, start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
}

export function monthlyAllowance({ remaining, reset, unlimited }, now = new Date()) {
  if (unlimited || !Number.isFinite(remaining)) return null;
  const { today, start, end } = monthlyCycle(now, reset);
  const daysElapsed = (today - start) / dayMs;
  const daysInBillingCycle = (end - start) / dayMs;
  const expected = (daysElapsed / daysInBillingCycle) * 100;
  const actual = 100 - clampPercent(remaining);
  return { actual, expected, green: Math.min(actual, expected), red: Math.max(0, actual - expected),
    grey: 100 - actual };
}
