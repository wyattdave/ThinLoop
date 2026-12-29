import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { networkInterfaces, tmpdir } from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import QRCode from 'qrcode';
import { startWeb } from '../web/server.js';

// Execute the pairing page’s inline handoff as if a phone opened the QR URL.
async function openPairingQr(pair) {
  const url = new URL(pair.url);
  const preview = await fetch(url, { redirect: 'manual' });
  assert.equal(preview.status, 200);
  const html = await preview.text();
  const [, action] = html.match(/<form[^>]+action="([^"]+)"/);
  assert.equal(action, url.pathname);
  const code = { value: '' };
  let submission;
  const controls = { code, hint: {}, pairForm: { submit: () => {
    submission = fetch(new URL(action, url), { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ code: code.value }) });
  } } };
  runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
    URLSearchParams, location: url, document: { getElementById: id => controls[id] },
    localStorage: { getItem: () => null }
  });
  assert.equal(code.value, pair.code);
  assert.ok(submission, 'opening the QR link should submit the embedded code without user input');
  return submission;
}

const hasLan = Object.values(networkInterfaces()).flat().some(o => o?.family === 'IPv4' && !o.internal);
test('LAN pairing, expiry, access gates, live revocation and shutdown', { skip: !hasLan, timeout: 20000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-pair-'));
  const options = { home, port: 0, updateStatus: async () => null };
  const { server, url, shutdown } = await startWeb(options);
  let restarted;
  t.after(async () => {
    await shutdown();
    if (restarted) await restarted.shutdown();
    await rm(home, { recursive: true, force: true });
  });
  const local = new URL(url).origin;
  const post = (origin, action, fields = {}, cookie = '') => fetch(`${origin}/api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ action, ...fields })
  });
  const manage = async (action, fields) => {
    const response = await post(local, action, fields);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal((await manage('lan-status')).enabled, false);
  const { url: remote } = await manage('lan-enable');
  assert.equal(JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).lanEnabled, true);
  assert.notEqual(new URL(remote).hostname, '127.0.0.1');
  assert.equal((await fetch(remote, { redirect: 'manual' })).headers.get('location'), '/pair');
  const form = await fetch(`${remote}/pair`);
  assert.equal(form.status, 200);
  assert.match(await form.text(), /<form/); // The themed pairing page renders for manual entry.
  for (const route of ['/events', '/app.js', '/api']) {
    assert.equal((await fetch(remote + route, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 401);
  }
  assert.equal((await post(remote, 'terminal')).status, 401);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expired = await manage('lan-pair');
  assert.equal(expired.expires - Date.now(), 300000);
  t.mock.timers.tick(300000);
  // GET never redeems (QR-scanner previews are harmless), so an expired code's
  // POST is what surfaces the themed retry page.
  const expiredPage = await (await fetch(expired.url)).text();
  assert.match(expiredPage, /<form/);
  assert.doesNotMatch(expiredPage, /Invalid or expired/);
  assert.match(await (await fetch(`${remote}/pair`, { method: 'POST', body: new URLSearchParams({ code: expired.code }) })).text(), /expired/i);
  const pair = await manage('lan-pair');
  assert.equal(pair.url, `${remote}/pair?code=${pair.code}`);
  assert.equal(pair.svg, await QRCode.toString(pair.url, { type: 'svg', margin: 4 }));
  assert.match(pair.svg, /shape-rendering="crispEdges"/);
  // The scanner's preview GET must not consume the code: it still redeems after.
  const preview = await fetch(pair.url, { redirect: 'manual' });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /<form/);
  const redeemed = await openPairingQr(pair);
  assert.equal(redeemed.status, 303);
  assert.equal(redeemed.headers.get('location'), '/');
  const setCookie = redeemed.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Path=\//);
  const cookie = setCookie.split(';')[0];
  const token = cookie.split('=')[1];
  const [device] = JSON.parse(await readFile(path.join(home, 'devices.json'), 'utf8'));
  assert.equal(device.hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(device).includes(token));
  // The same code cannot redeem twice.
  assert.match(await (await fetch(`${remote}/pair`, { method: 'POST', body: new URLSearchParams({ code: pair.code }) })).text(), /expired/i);
  assert.equal((await post(remote, 'state', {}, cookie)).status, 200);
  for (const route of ['/mobile', '/mobile/pair', '/mobile-worker.js', '/mobile-site.webmanifest']) {
    const result = await fetch(`${remote}${route}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(result.status, 404, `${route} should no longer be served`);
  }
  assert.equal((await post(remote, 'lan-pair', {}, cookie)).status, 403);
  const stream = await fetch(`${remote}/events`, { headers: { cookie } });
  const reader = stream.body.getReader();
  await reader.read();
  await manage('lan-revoke', { deviceId: device.id });
  await assert.rejects(reader.read());
  assert.equal((await post(remote, 'state', {}, cookie)).status, 401);
  // Manual form entry still pairs after a revocation, returning to the app.
  const manual = await manage('lan-pair');
  const redeemed2 = await fetch(`${remote}/pair`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ code: manual.code }) });
  assert.equal(redeemed2.status, 303);
  assert.equal(redeemed2.headers.get('location'), '/');
  assert.equal((await manage('lan-disable')).enabled, false);
  assert.equal(JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).lanEnabled, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'devices.json'))), []);
  await assert.rejects(fetch(`${remote}/pair`));
  assert.equal((await post(local, 'state')).status, 200);
  await manage('lan-enable');
  await shutdown();
  restarted = await startWeb(options);
  assert.ok(restarted.lanUrl, 'Saved LAN access should be restored on restart');
});
