import { createServer } from 'node:http';
import { createServer as createLock } from 'node:net';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import QRCode from 'qrcode';

const digest = sValue => createHash('sha256').update(sValue).digest();

// Self-contained pairing page sharing the ThinLoop palette; it can fetch /style.css
// only after a valid device cookie exists, so the theme falls back until then.
// A QR scanner's link preview fetches with GET and never runs scripts, so the page
// simply renders with the code prefilled; only the in-page POST can redeem it.
const sForm = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with thinloop</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'%3E%3Crect width='128' height='128' rx='24' fill='%23151617'/%3E%3Ctext x='64' y='92' font-size='76' text-anchor='middle' fill='%23b7e7c0' font-family='Georgia,serif'%3E%E2%88%9E%3C/text%3E%3C/svg%3E"><link rel="manifest" href="/manifest.json"><meta name="theme-color" content="#151617"><link rel="apple-touch-icon" href="/icon-256.png">
<style>
:root{color-scheme:dark;--bg:#151617;--rail:#101112;--surface:#1e2022;--line:#353739;--text:#eeefed;--muted:#a1a5a4;--accent:#b7e7c0;font:15px/1.5 "Segoe UI Variable","Segoe UI",sans-serif}
:root[data-theme=light]{color-scheme:light;--bg:#f7f8f5;--rail:#eeeeeb;--surface:#fff;--line:#cccfc9;--text:#202320;--muted:#60665f;--accent:#246c39}
body{margin:0;height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--text)}
button,input{box-sizing:border-box;font:inherit;color:inherit}
form:not([hidden]){display:grid;gap:14px}
main{box-sizing:border-box;width:min(420px,92vw);background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:28px;display:grid;gap:14px;text-align:center}
.brand{font-weight:650;letter-spacing:-.05em;font-size:26px}
.mark{font-family:Georgia,serif;font-weight:400;color:var(--accent)}
h1{margin:0;font-size:17px}
p{margin:0;color:var(--muted);font-size:13px}
input{background:var(--rail);border:1px solid var(--line);border-radius:8px;padding:12px;text-align:center;font:20px Consolas,monospace;letter-spacing:.08em;width:100%}
input:focus{outline:2px solid var(--accent);outline-offset:0}
button{cursor:pointer;border:0;border-radius:8px;padding:11px;background:var(--accent);color:var(--rail);font-weight:600;text-align:center}
button:disabled{opacity:.55;cursor:default}
.error{color:#e06c60}.done{color:var(--accent)}
</style></head><body><main>
<div class="brand"><span class="mark" aria-hidden="true">&#8734;</span> thinloop</div>
<h1>Pair this device</h1>
<p id="hint">On your PC, go to Settings → Remote / LAN and scan a pairing QR with this device. If you already have a code, enter it below.</p>
<form id="pairForm" method="post" action="/pair">
<input id="code" name="code" required autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="text" aria-label="Pairing code">
<button id="pairButton" type="submit">Pair device</button>
</form>
<p id="result" class="error" hidden></p>
</main>
<script>
try{const theme=localStorage.getItem('thinloop.theme');if(theme==='light')document.documentElement.dataset.theme='light';}catch{}
const params=new URLSearchParams(location.search);
if(params.get('code')){document.getElementById('code').value=params.get('code');
  document.getElementById('hint').textContent='Pairing code detected from the QR code.';
  document.getElementById('pairForm').hidden=true;
  document.getElementById('pairForm').submit();}
</script></body></html>`;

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
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
  }
  // Site-local addresses preferred so a Tailscale/VPN adapter (100.64.0.0/10)
  // can never become the pinned host; some driver updates flag it non-internal.
  // Tailscale is still a last-resort fallback so a VPN-only machine can enable.
  function pickLanIp() {
    const aAll = Object.values(networkInterfaces()).flat()
      .filter(o => o?.family === 'IPv4' && !o.internal).map(o => o.address);
    return aAll.find(sAddress => !/^100\.|^169\.254\./.test(sAddress)) ?? aAll[0] ?? null;
  }
  // The pinned host goes stale whenever interfaces change (DHCP renewal, WiFi
  // drop, adapter flags). Re-pin periodically instead of leaving the gate
  // rejecting every request until a manual toggle.
  let watchdog = null;
  function refreshPin() {
    if (!host) return;
    const oAddress = server?.address?.();
    if (!oAddress) return;
    const sIp = pickLanIp();
    if (sIp && `${sIp}:${oAddress.port}` !== host) host = `${sIp}:${oAddress.port}`;
  }
  async function enable() {
    if (host) return status();
    const ip = pickLanIp();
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
      watchdog = setInterval(refreshPin, 30_000);
      watchdog.unref?.();
      return status();
    } catch (error) { close(); throw error; }
  }
  async function manage(action, { deviceId } = {}) {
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
      await save(devices.filter(o => o.id !== deviceId));
      for (const [res, device] of streams) if (device === deviceId) res.destroy();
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
    // GET never redeems: QR-scanner link previews must not consume the code.
    if (req.method === 'GET') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(sForm);
      return true;
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return true; }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) { res.writeHead(413).end(); return true; }
    }
    const fields = new URLSearchParams(body);
    const code = fields.get('code');
    await serialize(async () => {
      // A wrong code keeps the pairing alive so a manual typo can be retried;
      // only a successful redemption (or expiry) consumes it.
      if (!host || !pairing || now() >= pairing.expires || !timingSafeEqual(digest(code ?? ''), pairing.hash)) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(sForm.replace('<h1>Pair this device</h1>', '<h1 class="error">Invalid or expired code</h1>')
          .replace('On your PC, go to Settings → Remote / LAN and scan a pairing QR with this device. If you already have a code, enter it below.',
            'Check the code and try again, or generate a fresh QR in Settings → Remote / LAN on your PC.'));
        return;
      }
      pairing = null;
      const token = randomBytes(32).toString('base64url');
      await save([...devices, { id: randomUUID(), hash: digest(token).toString('hex'),
        label: (req.headers['user-agent'] || 'Unknown device').slice(0, 200), created: new Date(now()).toISOString() }]);
      res.writeHead(303, { Location: '/', 'Set-Cookie': `thinloop_device=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` }).end();
    });
    return true;
  }
  return { status, device, pair, close, manage: (action, fields) => serialize(() => manage(action, fields)),
    track(res, id) { streams.set(res, id); res.once('close', () => streams.delete(res)); },
    get host() { return host; } };
}
