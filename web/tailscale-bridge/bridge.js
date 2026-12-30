// ThinLoop Tailscale bridge.
// The LAN server (web/lan.js, started by web/server.js) pins the request Host
// and Origin headers to the LAN IP it bound (anti DNS-rebinding), so a
// tailscale serve proxy fronting it gets 403. This bridge accepts plain HTTP
// (and WebSocket upgrades) on loopback, rewrites Host/Origin to the pinned
// host, and forwards everything else untouched. No dependencies.
//
//   node web/tailscale-bridge/bridge.js [bridgePort] [targetPort] [pinnedHost]
import net from 'node:net';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const HEADER_END = '\r\n\r\n';
const MAX_HEADER_BYTES = 32 * 1024;
// The running LAN server only knows /pair and pre-existing asset routes; map
// the PWA branding requests onto files this bridge can serve itself until the
// workbench restarts and web/server.js picks up the native routes.
const oPathRewrites = new Map([
  ['/manifest.json', ['manifest-tailscale.json', 'application/manifest+json']],
  ['/icon-256.png', ['icon-256.png', 'image/png']]
]);

const iBridgePort = Number(process.argv[2]) || 4323;
const iTargetPort = Number(process.argv[3]) || 4322;

// Pick the first site-local IPv4 (WiFi/Ethernet), skipping Tailscale's
// 100.64.0.0/10 CGNAT range and link-local, so the pinned host matches what
// web/lan.js bound even if the DHCP lease changes between restarts.
// Re-derived on every connection so a DHCP lease change heals without a restart.
const pinnedHost = () => {
  if (process.argv[4]) return process.argv[4];
  const sLanIp = Object.values(os.networkInterfaces()).flat()
    .filter(oAddress => oAddress?.family === 'IPv4' && !oAddress.internal)
    .map(oAddress => oAddress.address)
    .find(sAddress => !/^100\.|^169\.254\./.test(sAddress));
  return sLanIp ? `${sLanIp}:${iTargetPort}` : null;
};

const rewriteHeaders = (sHeaderBlock, sPinnedHost) => {
  if (!sPinnedHost) return sHeaderBlock;
  const aLines = sHeaderBlock.split('\r\n');
  const bHasHost = aLines.some(sLine => /^host:/i.test(sLine));
  const bHasOrigin = aLines.some(sLine => /^origin:/i.test(sLine));
  const aRewritten = aLines.map(sLine => {
    if (/^host:/i.test(sLine)) return `Host: ${sPinnedHost}`;
    if (/^origin:/i.test(sLine)) return `Origin: http://${sPinnedHost}`;
    return sLine;
  });
  if (!bHasHost) aRewritten.splice(1, 0, `Host: ${sPinnedHost}`);
  if (!bHasOrigin) aRewritten.splice(1, 0, `Origin: http://${sPinnedHost}`);
  return aRewritten.join('\r\n');
};

net.createServer(oClient => {
  const oUpstream = net.connect(iTargetPort, '127.0.0.1');
  let sBuffer = Buffer.alloc(0);
  let iPendingBody = 0;
  let bTunnel = false;
  let bServed = false;

  const oDestroy = () => { oUpstream.destroy(); oClient.destroy(); };
  oClient.on('error', oDestroy);
  oUpstream.on('error', oDestroy);
  oClient.on('close', () => oUpstream.destroy());
  oUpstream.on('close', () => { if (!bServed) oClient.destroy(); });

  // Server -> client: responses and WebSocket frames pass through untouched.
  oUpstream.on('data', oChunk => oClient.write(oChunk));

  // Client -> server: rewrite each request's Host/Origin, then forward.
  oClient.on('data', oChunk => {
    if (bServed) return;
    if (bTunnel) { oUpstream.write(oChunk); return; }
    const sPinnedHost = pinnedHost();
    if (!sPinnedHost) { oDestroy(); return; }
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
        return; // wait for the rest of the request head
      }
      const sHead = rewriteHeaders(sBuffer.subarray(0, iHeaderEnd).toString('latin1'), sPinnedHost);
      const oBody = sBuffer.subarray(iHeaderEnd + HEADER_END.length);
      sBuffer = Buffer.alloc(0);
      const oRequest = /^([A-Za-z]+) (\S+) HTTP\//.exec(sHead.split('\r\n')[0]);
      const sPath = oRequest?.[2]?.split('?')[0] ?? '';
      if (/^(?:GET|HEAD)$/.test(oRequest?.[1]) && oPathRewrites.has(sPath)) {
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
      if (/^upgrade:/im.test(sHead)) bTunnel = true; // WebSocket: raw frames from here on
      const aContentLength = /content-length:\s*(\d+)/i.exec(sHead);
      iPendingBody = aContentLength ? Math.max(0, Number(aContentLength[1]) - oBody.length) : 0;
    }
  });
}).listen(iBridgePort, '127.0.0.1', () => {
  console.log(`bridge: 127.0.0.1:${iBridgePort} -> 127.0.0.1:${iTargetPort} (Host/Origin -> auto)`);
});
