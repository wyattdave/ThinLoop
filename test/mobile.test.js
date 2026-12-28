import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { canShowPairingCamera, pairingTarget } from '../web/public/mobile.js';
import { startWeb } from '../web/server.js';

async function start(t, options = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-mobile-'));
  const workbench = await startWeb({ home, port: 0, updateStatus: async () => null, ...options });
  t.after(async () => { await workbench.shutdown(); await rm(home, { recursive: true, force: true }); });
  const origin = new URL(workbench.url).origin;
  const post = (action, fields = {}) => fetch(`${origin}/api`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...fields }) });
  return { origin, home, post, workbench };
}

test('mobile serves the same workbench and caches only its versioned shell', async t => {
  const { origin } = await start(t);
  const [regular, mobile] = await Promise.all(['/', '/mobile'].map(route => fetch(origin + route).then(response => response.text())));
  assert.match(regular, /id="mobileCamera" hidden/);
  assert.doesNotMatch(regular, /id="openMobileApp"/);
  assert.match(mobile, /<dialog id="mobileInstallDialog"/);
  assert.equal(regular, mobile.replace(' data-mobile-app', '').replace('/mobile-site.webmanifest', '/manifest.json')
    .replace('<link rel="apple-touch-icon" href="/mobile-icon-192.png">', ''));
  const manifest = await fetch(`${origin}/mobile-site.webmanifest`).then(response => response.json());
  assert.equal(manifest.start_url, '/mobile');
  assert.equal(manifest.display, 'standalone');
  const worker = await fetch(`${origin}/mobile-worker.js`).then(response => response.text());
  assert.match(worker, /thinloop-mobile-shell-[\da-f]{64}/);
  const handlers = new Map(), shell = new Map();
  const cache = { put: async (key, response) => shell.set(key, response), match: async key => shell.get(key) };
  let offline = false;
  let requests = 0;
  runInNewContext(worker, {
    URL, self: { location: { origin }, addEventListener: (name, handler) => handlers.set(name, handler), skipWaiting: async () => {} },
    caches: { open: async () => cache }, fetch: (request, options) => {
      requests++;
      return offline ? Promise.reject(Error('offline')) : fetch(origin + request, options);
    }
  });
  const install = new Promise(resolve => handlers.get('install')({ waitUntil: resolve }));
  await install;
  for (const route of ['/mobile', '/app.js', '/style.css', '/mobile-qr.js', ...manifest.icons.map(icon => icon.src)]) assert.ok(shell.has(route));
  for (const route of ['/', '/api', '/events', '/pair', '/mobile/pair']) assert.ok(!shell.has(route));
  offline = true;
  const requestsBeforeLaunch = requests;
  const respond = (route, method = 'GET') => {
    let result;
    handlers.get('fetch')({ request: { url: origin + route, method, mode: 'navigate' }, respondWith: value => { result = value; } });
    return result;
  };
  assert.equal(await respond('/mobile'), shell.get('/mobile'));
  assert.equal(requests, requestsBeforeLaunch, 'offline launch does not wait for a network timeout');
  assert.equal(respond('/mobile/pair'), undefined);
  assert.equal(respond('/api', 'POST'), undefined);
});

test('mobile sync is idempotent across concurrent retries and never runs a prompt', async t => {
  const { post } = await start(t);
  const { projects } = await (await post('state')).json();
  const pending = { syncKey: randomUUID(), project: projects[0], task: 'Saved while offline', runAt: Date.now() - 1,
    images: [{ url: 'data:image/png;base64,aGVsbG8=' }] };
  const results = await Promise.all([post('mobile-draft', pending), post('mobile-draft', pending)]);
  for (const response of results) { assert.equal(response.status, 200); assert.deepEqual(await response.json(), { key: pending.syncKey }); }
  const state = await (await post('state')).json();
  assert.equal(state.chats.length, 0);
  assert.equal(state.drafts.length, 1);
  assert.equal(state.drafts[0].runAt, null);
  assert.equal(state.drafts[0].imageCount, 1);
  assert.match(state.drafts[0].error, /Missed schedule/);
  assert.equal((await post('mobile-draft', { ...pending, syncKey: randomUUID(), id: 'deleted' })).status, 400);
  assert.equal((await post('discard-draft', { project: projects[0], key: pending.syncKey })).status, 200);
  assert.equal((await post('mobile-draft', pending)).status, 200);
  assert.equal((await (await post('state')).json()).drafts.length, 0);
});

test('mobile sync retains future schedule times and rejects invalid or interactive schedules', async t => {
  const { post } = await start(t);
  const { projects } = await (await post('state')).json();
  const runAt = Date.now() + 3600000;
  const pending = { syncKey: randomUUID(), project: projects[0], task: 'Scheduled offline', runAt };
  const results = await Promise.all([post('mobile-draft', pending), post('mobile-draft', pending)]);
  for (const result of results) assert.deepEqual(await result.json(), { key: pending.syncKey });
  const state = await (await post('state')).json();
  assert.equal(state.chats.length, 0);
  assert.equal(state.drafts.length, 1);
  assert.equal(state.drafts[0].runAt, runAt);
  assert.equal((await post('mobile-draft', { ...pending, syncKey: randomUUID(), runAt: 'tomorrow' })).status, 400);
  assert.equal((await post('mobile-draft', { ...pending, syncKey: randomUUID(), task: '/help' })).status, 400);
});

test('scanner extracts the LAN origin and rewrites only standard ThinLoop pairing URLs', () => {
  const code = 'abcDEF0123_x-y89';
  const source = `https://192.168.1.2:4322/pair?code=${code}`;
  const { modules } = QRCode.create(source);
  const scale = 5, margin = 4, size = (modules.size + margin * 2) * scale;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  modules.data.forEach((dark, index) => {
    if (!dark) return;
    const x = (index % modules.size + margin) * scale;
    const y = (Math.floor(index / modules.size) + margin) * scale;
    for (let row = y; row < y + scale; row++) {
      for (let col = x; col < x + scale; col++) rgba.fill(0, (row * size + col) * 4, (row * size + col) * 4 + 3);
    }
  });
  const scan = jsQR(rgba, size, size);
  assert.equal(scan?.data, source);
  const target = { origin: 'https://192.168.1.2:4322', url: `https://192.168.1.2:4322/mobile/pair?code=${code}` };
  assert.deepEqual(pairingTarget(scan.data), target);
  assert.deepEqual(pairingTarget(target.url), target);
  for (const value of [source.replace('https:', 'http:'), 'https://example.com', `https://example.com:4322/pair?code=${code}`,
    `https://name:pass@192.168.1.2:4322/pair?code=${code}`, `https://192.168.1.2:4322/api?code=${code}`, 'javascript:void(0)']) {
    assert.equal(pairingTarget(value), null);
  }
});

test('the pairing camera is only visible in the mobile app over trusted HTTPS', () => {
  assert.equal(canShowPairingCamera(true, 'https:', true), true);
  assert.equal(canShowPairingCamera(false, 'https:', true), false);
  assert.equal(canShowPairingCamera(false, 'http:', true), false);
  assert.equal(canShowPairingCamera(true, 'http:', true), false); // Loopback can be a secure context without HTTPS.
  assert.equal(canShowPairingCamera(true, 'http:', false), false);
  assert.equal(canShowPairingCamera(true, 'https:', false), false);
});
