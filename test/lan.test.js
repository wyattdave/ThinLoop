import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { networkInterfaces, tmpdir } from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { runInNewContext } from 'node:vm';
import QRCode from 'qrcode';
import { startWeb } from '../web/server.js';

// Execute the pairing page’s inline handoff as if a phone opened the QR URL.
async function openPairingQr(pair, open = fetch) {
  const url = new URL(pair.url);
  const preview = await open(url, { redirect: 'manual' });
  assert.equal(preview.status, 200);
  const html = await preview.text();
  const [, action] = html.match(/<form[^>]+action="([^"]+)"/);
  assert.equal(action, url.pathname);
  const code = { value: '' };
  let submission;
  const controls = { code, hint: {}, pairForm: { submit: () => {
    submission = open(new URL(action, url), { method: 'POST', redirect: 'manual',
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
  const { server, url } = await startWeb({ home, port: 0, updateStatus: async () => null });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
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
  assert.notEqual(new URL(remote).hostname, '127.0.0.1');
  assert.equal((await fetch(remote, { redirect: 'manual' })).headers.get('location'), '/pair');
  assert.equal((await fetch(`${remote}/mobile`, { redirect: 'manual' })).headers.get('location'), '/pair');
  assert.equal((await fetch(`${remote}/mobile-worker.js`)).status, 401);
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
  const pair = await manage('lan-pair', { pairingMode: 'browser' });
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
  assert.equal((await post(local, 'lan-pair', { pairingMode: 'invalid' })).status, 400);
  const insecureApp = await post(local, 'lan-pair', { pairingMode: 'app' });
  assert.equal(insecureApp.status, 400);
  assert.match(await insecureApp.text(), /trusted HTTPS/);
  assert.equal((await manage('lan-disable')).enabled, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'devices.json'))), []);
  await assert.rejects(fetch(`${remote}/pair`));
  assert.equal((await post(local, 'state')).status, 200);
});

// Use a temporary certificate and trust just that certificate for these requests.
const hasOpenSsl = spawnSync('openssl', ['version']).status === 0;
test('HTTPS app QR pairs and the standalone shell can open without a browser cookie', { skip: !hasLan || !hasOpenSsl, timeout: 20000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-pwa-tls-'));
  let workbench;
  t.after(async () => {
    await workbench?.shutdown();
    await rm(home, { recursive: true, force: true });
  });
  const ip = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal).address;
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=ThinLoop test',
    '-addext', `subjectAltName=IP:${ip}`, '-keyout', 'test-key.pem', '-out', 'test-cert.pem'], { cwd: home });
  assert.equal(generated.status, 0, generated.stderr?.toString());
  const cert = await readFile(path.join(home, 'test-cert.pem'));
  const key = await readFile(path.join(home, 'test-key.pem'));
  workbench = await startWeb({ home, port: 0, lan: true, lanTls: { cert, key }, updateStatus: async () => null });
  const local = new URL(workbench.url).origin;
  const pair = await fetch(`${local}/api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'lan-pair', pairingMode: 'app' }) }).then(response => response.json());
  const remote = new URL(pair.url).origin;
  assert.equal(new URL(remote).hostname, ip);
  assert.equal(new URL(remote).protocol, 'https:');
  assert.equal(pair.url, `${remote}/mobile/pair?code=${pair.code}`);
  assert.equal(pair.svg, await QRCode.toString(pair.url, { type: 'svg', margin: 4 }));
  const open = (url, { body, method, headers } = {}) => new Promise((resolve, reject) => {
    const payload = body?.toString();
    if (payload) headers = { ...headers, 'Content-Length': Buffer.byteLength(payload) };
    const req = httpsRequest(url, { ca: cert, method, headers }, res => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject);
    req.end(payload);
  });
  const paired = await openPairingQr(pair, open);
  assert.equal(paired.status, 303);
  assert.equal(paired.headers.get('location'), '/mobile');
  const setCookie = paired.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure/);
  for (const route of ['/mobile', '/mobile-worker.js', '/mobile-site.webmanifest', '/app.js']) {
    assert.equal((await open(remote + route)).status, 200);
  }
  assert.match(await (await open(`${remote}/mobile`)).text(), /id="mobileInstallDialog"/);
  assert.equal((await open(`${remote}/events`)).status, 401);
  const state = headers => open(`${remote}/api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ action: 'state' }) });
  assert.equal((await state()).status, 401);
  assert.equal((await state({ Cookie: setCookie.split(';')[0] })).status, 200);
});
