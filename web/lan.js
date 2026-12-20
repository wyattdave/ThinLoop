import { createServer } from 'node:http';
import { createServer as createLock } from 'node:net';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import QRCode from 'qrcode';

const digest = sValue => createHash('sha256').update(sValue).digest();
const sForm = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with ThinLoop</title><h1>Pair with ThinLoop</h1><form method="post" action="/pair"><label>Pairing code <input name="code" required autocomplete="off"></label> <button>Pair device</button></form>';

export function createLan(home, handle, now = () => Date.now(), upgrade) {
  const sFile = path.join(home, 'devices.json');
  const sPipe = `\\\\.\\pipe\\thinloop-lan-${digest(path.resolve(home).toLowerCase()).toString('hex')}`;
  let server, lock, pairing, host;
  let devices = [];
  const streams = new Map();
  let pending = Promise.resolve();
  function serialize(fn) {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  }
  async function save(rows) {
    const temp = `${sFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(rows, null, 2), { flag: 'wx', mode: 0o600 });
      await rename(temp, sFile);
      devices = rows;
    } finally { await rm(temp, { force: true }); }
  }
  function status() {
    return { enabled: Boolean(host), url: host && `http://${host}`, devices: devices.map(({ id, label, created }) => ({ id, label, created })) };
  }
  function close() {
    host = pairing = null;
    for (const stream of streams.keys()) stream.destroy();
    if (server?.listening) server.close();
    server?.closeAllConnections();
    if (lock?.listening) lock.close();
    server = lock = null;
    devices = [];
  }
  async function enable() {
    if (host) return status();
    const ip = Object.values(networkInterfaces()).flat().find(o => o?.family === 'IPv4' && !o.internal)?.address;
    if (!ip) throw new Error('No active IPv4 network interface.');
    try {
      lock = createLock(socket => socket.destroy());
      lock.listen(sPipe);
      await once(lock, 'listening').catch(() => { throw new Error('LAN access is already active in another workbench.'); });
      try { devices = JSON.parse(await readFile(sFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!Array.isArray(devices)) throw new Error('Invalid devices.json.');
      server = createServer(handle);
      if (upgrade) server.on('upgrade', upgrade);
      for (let port = 4322; ; port++) {
        server.listen(port, '0.0.0.0');
        try { await once(server, 'listening'); break; }
        catch (error) { if (error.code !== 'EADDRINUSE' || port >= 4341) throw error; }
      }
      host = `${ip}:${server.address().port}`;
      return status();
    } catch (error) { close(); throw error; }
  }
  async function manage(action, id) {
    if (action === 'lan-enable') return enable();
    if (action === 'lan-status') return status();
    if (!host) throw new Error('LAN access is disabled.');
    if (action === 'lan-pair') {
      const code = randomBytes(12).toString('base64url');
      pairing = { hash: digest(code), expires: now() + 300000 };
      const url = `http://${host}/pair?code=${code}`;
      return { code, url, expires: pairing.expires, svg: await QRCode.toString(url, { type: 'svg', margin: 4 }) };
    }
    if (action === 'lan-disable') {
      host = pairing = null;
      server.closeAllConnections();
      try { await save([]); } finally { close(); }
    } else if (action === 'lan-revoke') {
      await save(devices.filter(o => o.id !== id));
      for (const [res, device] of streams) if (device === id) res.destroy();
    } else throw new Error('Unknown LAN action.');
    return status();
  }
  function device(req) {
    const token = /(?:^|;\s*)thinloop_device=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    if (!host || !token) return null;
    const hash = digest(token).toString('hex');
    return devices.find(o => o.hash === hash && now() < Date.parse(o.created) + 2592000000)?.id;
  }
  async function pair(req, res) {
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname !== '/pair') return false;
    let code = url.searchParams.get('code');
    if (req.method === 'GET' && code === null) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(sForm);
      return true;
    }
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) { res.writeHead(413).end(); return true; }
      }
      code = new URLSearchParams(body).get('code');
    } else if (req.method !== 'GET') { res.writeHead(405).end(); return true; }
    await serialize(async () => {
      if (!host || !pairing || now() >= pairing.expires || !timingSafeEqual(digest(code ?? ''), pairing.hash)) {
        res.writeHead(401).end('Invalid or expired pairing code.'); return;
      }
      pairing = null;
      const token = randomBytes(32).toString('base64url');
      await save([...devices, { id: randomUUID(), hash: digest(token).toString('hex'),
        label: (req.headers['user-agent'] || 'Unknown device').slice(0, 200), created: new Date(now()).toISOString() }]);
      res.writeHead(303, { Location: '/', 'Set-Cookie': `thinloop_device=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` }).end();
    });
    return true;
  }
  return { status, device, pair, close, manage: (action, id) => serialize(() => manage(action, id)),
    track(res, id) { streams.set(res, id); res.once('close', () => streams.delete(res)); },
    get host() { return host; } };
}
