// ThinLoop Tailscale bridge.
// The LAN server (web/lan.js) pins request Host/Origin to the exact host it
// bound at enable() time (anti DNS-rebinding), so a tailscale serve proxy
// fronting it gets 403 unless headers are rewritten. Which interface the
// server pinned depends on runtime interface order and flags, so this bridge
// probes candidates instead of guessing: a cookieless `GET /` answered by the
// bare host-gate 403 means "rejected", any other status means "accepted".
// Also serves PWA branding routes itself until the workbench restart picks up
// the native routes in web/server.js. No dependencies.
import net from 'node:net';
import os from 'node:os';
import { readFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Persistent log so silent deaths are diagnosable after the fact.
const log = sMessage => { try { appendFileSync(fileURLToPath(new URL('./bridge.log', import.meta.url)), `${new Date().toISOString()} ${sMessage}\n`); } catch {} };

const HEADER_END = '\r\n\r\n';
const MAX_HEADER_BYTES = 32 * 1024;

const iBridgePort = Number(process.argv[2]) || 4323;
const iTargetPort = Number(process.argv[3]) || 4322;
const sForcedPin = process.argv[4] || null;

// Site-local addresses first so the probe preference mirrors the fixed
// web/lan.js selection (Tailscale's 100.64.0.0/10 range ranked last).
const aCandidates = () => Object.values(os.networkInterfaces()).flat()
  .filter(oAddress => oAddress?.family === 'IPv4' && !oAddress.internal)
  .map(oAddress => oAddress.address)
  .sort((a, b) => Number(/^100\./.test(a)) - Number(/^100\./.test(b)))
  .map(sAddress => `${sAddress}:${iTargetPort}`);

const probeOnce = sCandidate => new Promise(resolve => {
  let bSettled = false;
  const oSocket = net.connect(iTargetPort, '127.0.0.1');
  const settle = sResult => { if (!bSettled) { bSettled = true; oSocket.destroy(); resolve(sResult); } };
  oSocket.setTimeout(2000, () => settle('timeout'));
  oSocket.on('error', () => settle('error'));
  oSocket.on('connect', () => oSocket.end(`GET / HTTP/1.1\r\nHost: ${sCandidate}\r\nUser-Agent: thinloop-bridge-probe\r\nConnection: close\r\n\r\n`));
  let sBuffer = Buffer.alloc(0);
  oSocket.on('data', oChunk => {
    sBuffer = Buffer.concat([sBuffer, oChunk]);
    const iLineEnd = sBuffer.indexOf('\r\n');
    if (iLineEnd !== -1) settle(/^HTTP\/1\.1 403/.test(sBuffer.subarray(0, iLineEnd).toString('latin1')) ? 'rejected' : 'accepted');
  });
  oSocket.on('close', () => settle(sBuffer.length ? 'closed' : 'error'));
});

let sPinned = sForcedPin;
let bProbing = false;
const discoverPin = async () => {
  if (bProbing) return;
  bProbing = true;
  try {
    for (const sCandidate of aCandidates()) {
      if (await probeOnce(sCandidate) === 'accepted') { sPinned = sCandidate; break; }
    }
    log(`pinned host -> ${sPinned ?? 'none accepted (LAN disabled?)'}`);
  } finally { bProbing = false; }
};

const rewriteHeaders = (sHeaderBlock, sPinnedHost) => {
  if (!sPinnedHost) return sHeaderBlock;
  const aLines = sHeaderBlock.split('\r\n');
  const bHasHost = aLines.some(sLine => /^host:/i.test(sLine));
  const aRewritten = aLines.map(sLine => {
    if (/^host:/i.test(sLine)) return `Host: ${sPinnedHost}`;
    if (/^origin:/i.test(sLine)) return `Origin: http://${sPinnedHost}`;
    return sLine;
  });
  if (!bHasHost) aRewritten.splice(1, 0, `Host: ${sPinnedHost}`);
  return aRewritten.join('\r\n');
};

// Served by the bridge itself: the running workbench only knows /pair and
// pre-existing asset routes, and the manifest/icon must be reachable for
// unpaired devices (Chrome fetches them without a device cookie).
const oPathRewrites = new Map([
  ['/manifest.json', ['manifest-tailscale.json', 'application/manifest+json']],
  ['/icon-256.png', ['icon-256.png', 'image/png']]
]);

net.createServer(oClient => {
  const oUpstream = net.connect(iTargetPort, '127.0.0.1');
  let sBuffer = Buffer.alloc(0);
  let iPendingBody = 0;
  let bTunnel = false;
  let bServed = false;
  let bFirstUpstreamChunk = true;

  const oDestroy = () => { oUpstream.destroy(); oClient.destroy(); };
  oClient.on('error', oDestroy);
  oUpstream.on('error', () => { if (!bServed) oDestroy(); });
  oClient.on('close', () => oUpstream.destroy());
  oUpstream.on('close', () => { if (!bServed) oClient.destroy(); });

  // Server -> client: detect a stale pin (bare host-gate 403) and re-probe.
  oUpstream.on('data', oChunk => {
    if (bFirstUpstreamChunk) {
      bFirstUpstreamChunk = false;
      if (oChunk.subarray(0, 12).toString('latin1') === 'HTTP/1.1 403') discoverPin();
    }
    oClient.write(oChunk);
  });

  // Client -> server: rewrite each request's Host/Origin, then forward.
  oClient.on('data', oChunk => {
    if (bServed) return;
    if (bTunnel) { oUpstream.write(oChunk); return; }
    let iOffset = 0;
    while (iOffset < oChunk.length) {
      if (iPendingBody > 0) {
        const iTake = Math.min(iPendingBody, oChunk.length - iOffset);
        oUpstream.write(oChunk.subarray(iOffset, iOffset + iTake));
        iPendingBody -= iTake;
        iOffset += iTake;
        continue;
      }
      sBuffer = Buffer.concat([sBuffer, oChunk.subarray(iOffset)]);
      iOffset = oChunk.length;
      const iHeaderEnd = sBuffer.indexOf(HEADER_END);
      if (iHeaderEnd === -1) {
        if (sBuffer.length > MAX_HEADER_BYTES) oDestroy();
        return;
      }
      const sHead = rewriteHeaders(sBuffer.subarray(0, iHeaderEnd).toString('latin1'), sPinned);
      const oBody = sBuffer.subarray(iHeaderEnd + HEADER_END.length);
      sBuffer = Buffer.alloc(0);
      const oRequest = /^([A-Za-z]+) (\S+) HTTP\//.exec(sHead.split('\r\n')[0]);
      const sPath = oRequest?.[2]?.split('?')[0] ?? '';
      if (oRequest?.[1] === 'GET' && oPathRewrites.has(sPath)) {
        bServed = true;
        oUpstream.removeAllListeners('error');
        oUpstream.removeAllListeners('close');
        oUpstream.destroy();
        const [sFile, sType] = oPathRewrites.get(sPath);
        try {
          const oBytes = readFileSync(new URL(sFile, import.meta.url));
          const oHead = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: ${sType}; charset=utf-8\r\nContent-Length: ${oBytes.length}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n`);
          oClient.end(Buffer.concat([oHead, oBytes]));
        } catch {
          oClient.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        }
        continue;
      }
      oUpstream.write(`${sHead}\r\n\r\n`);
      oUpstream.write(oBody);
      if (/^upgrade:/im.test(sHead)) bTunnel = true;
      const aContentLength = /content-length:\s*(\d+)/i.exec(sHead);
      iPendingBody = aContentLength ? Math.max(0, Number(aContentLength[1]) - oBody.length) : 0;
    }
  });
}).listen(iBridgePort, '127.0.0.1', () => {
  log(`listening 127.0.0.1:${iBridgePort} -> 127.0.0.1:${iTargetPort}`);
});

discoverPin();
setInterval(discoverPin, 300_000).unref();
