import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { networkInterfaces, tmpdir } from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import QRCode from 'qrcode';
import { startWeb } from '../web/server.js';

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
  assert.match(await (await fetch(`${remote}/pair`)).text(), /<form/);
  for (const route of ['/events', '/app.js', '/api']) {
    assert.equal((await fetch(remote + route, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 401);
  }
  assert.equal((await post(remote, 'terminal')).status, 401);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expired = await manage('lan-pair');
  assert.equal(expired.expires - Date.now(), 300000);
  t.mock.timers.tick(300000);
  assert.equal((await fetch(expired.url)).status, 401);
  const pair = await manage('lan-pair');
  assert.equal(pair.svg, await QRCode.toString(pair.url, { type: 'svg', margin: 4 }));
  assert.match(pair.svg, /shape-rendering="crispEdges"/);
  const results = await Promise.all([1, 2].map(() => fetch(pair.url, { redirect: 'manual' })));
  assert.deepEqual(results.map(r => r.status).sort(), [303, 401]);
  const setCookie = results.find(r => r.status === 303).headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Path=\//);
  const cookie = setCookie.split(';')[0];
  const token = cookie.split('=')[1];
  const [device] = JSON.parse(await readFile(path.join(home, 'devices.json'), 'utf8'));
  assert.equal(device.hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(device).includes(token));
  assert.equal((await post(remote, 'state', {}, cookie)).status, 200);
  assert.equal((await post(remote, 'lan-pair', {}, cookie)).status, 403);
  const stream = await fetch(`${remote}/events`, { headers: { cookie } });
  const reader = stream.body.getReader();
  await reader.read();
  await manage('lan-revoke', { deviceId: device.id });
  await assert.rejects(reader.read());
  assert.equal((await post(remote, 'state', {}, cookie)).status, 401);
  const manual = await manage('lan-pair');
  const redeemed = await fetch(`${remote}/pair`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ code: manual.code }) });
  assert.equal(redeemed.status, 303);
  assert.equal((await manage('lan-disable')).enabled, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'devices.json'))), []);
  await assert.rejects(fetch(`${remote}/pair`));
  assert.equal((await post(local, 'state')).status, 200);
});
