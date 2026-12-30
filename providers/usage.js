import { access } from 'node:fs/promises';
import path from 'node:path';
import { credentials } from './codex-auth.js';
import { accountToken, copilotAccount } from './copilot.js';
import { readGoAuth } from './opencode-go.js';

const endpoints = {
  'openai-responses': ['Codex', 'https://chatgpt.com/backend-api/wham/usage'],
  copilot: ['Copilot', 'https://api.github.com/copilot_internal/user'],
  'opencode-go': ['OpenCode Go', 'https://opencode.ai/zen/go/v1/usage']
};

function windowData(label, remaining, reset) {
  const date = new Date(typeof reset === 'number' && reset < 1e11 ? reset * 1000 : reset);
  return { label, remaining: Number.isFinite(remaining) ? Math.max(0, Math.min(100, remaining)) : null,
    reset: reset && Number.isFinite(+date) ? +date : null };
}

export function usageWindows(id, data) {
  if (id === 'copilot') {
    const aWindows = Object.entries(data.quota_snapshots ?? {}).filter(([key]) => key !== 'completions').map(([key, quota]) => {
      const left = quota.remaining ?? quota.quota_remaining;
      const percent = quota.percent_remaining ?? (Number.isFinite(left) && quota.entitlement > 0 ? 100 * left / quota.entitlement : null);
      const window = windowData(key === 'premium_interactions' ? 'Coding' : key.replaceAll('_', ' '), quota.unlimited ? 100 : percent, data.quota_reset_date_utc ?? data.quota_reset_date);
      return quota.unlimited ? { ...window, unlimited: true } : window;
    });
    // Premium interactions are the headline allowance; keep the rest in API order.
    const headline = w => w.label === 'Coding' || w.label.startsWith('premium');
    return aWindows.sort((a, b) => Number(headline(b)) - Number(headline(a)));
  }
  const entries = id === 'opencode-go' ? Object.entries(data.usage ?? {}) :
    [['5 hour', data.rate_limit?.primary_window], ['Weekly', data.rate_limit?.secondary_window]];
  return entries.filter(([, value]) => value).map(([label, value]) => {
    const used = value.percent ?? value.used_percent;
    return windowData(label, Number.isFinite(used) ? 100 - used : null, value.resetsAt ?? value.reset_at ??
      (Number.isFinite(value.reset_after_seconds) ? Date.now() + value.reset_after_seconds * 1000 : null));
  });
}

export function usageReader(home) {
  let cached;
  let expires = 0;
  async function load(id) {
    const [label, url] = endpoints[id];
    if (id === 'copilot' && !await copilotAccount(home)) return;
    if (id === 'openai-responses' && !await access(path.join(home, 'auth.json')).then(() => true, () => false)) return;
    const oGoAuth = id === 'opencode-go' ? await readGoAuth(home) : null;
    if (id === 'opencode-go' && !oGoAuth) return;
    try {
      const headers = { Accept: 'application/json' };
      if (id === 'openai-responses') {
        const auth = await credentials(home);
        headers.Authorization = `Bearer ${auth.accessToken}`;
        if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
      } else if (id === 'copilot') {
        headers.Authorization = `token ${await accountToken(home)}`;
        headers['Editor-Version'] = 'vscode/1.96.2';
      } else if (id === 'opencode-go') {
        headers.Authorization = `Bearer ${oGoAuth.method === 'api-key' ? oGoAuth.apiKey : oGoAuth.accessToken}`;
      }
      const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (response.status === 401) return;
      if (!response.ok) throw new Error('Usage unavailable');
      return { id, label, windows: usageWindows(id, await response.json()) };
    } catch { return { id, label, windows: [] }; }
  }
  return (fresh = false) => {
    if (fresh || !cached || expires <= Date.now()) {
      expires = Date.now() + 60000;
      cached = Promise.all(Object.keys(endpoints).map(load)).then(rows => rows.filter(Boolean));
    }
    return cached;
  };
}
