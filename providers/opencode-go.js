import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessHome } from '../core/trust.js';
import { aEfforts, compatibleProvider } from './compatible.js';
import { writeAuthJson } from './codex-auth.js';

// Every OpenCode Go endpoint and identifier in one place: if the Console moves
// its OAuth endpoints or the Go inference base changes, edit (or override via
// the environment / a call-site config) only this object.
export const oOpenCodeGo = {
  consoleBase: process.env.OPENCODE_GO_CONSOLE || 'https://opencode.ai/console',
  deviceCodePath: '/auth/device/code',
  tokenPath: '/auth/device/token',
  clientId: 'thinloop',
  apiBase: process.env.OPENCODE_GO_API_BASE || 'https://opencode.ai/zen/go/v1',
  keysUrl: 'https://opencode.ai/console/settings/account'
};

const sEntry = 'opencode-go';
const sDeviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';

function config(oOverride = {}) {
  return { ...oOpenCodeGo, ...oOverride };
}

async function readAuthFile(sHome) {
  try { return JSON.parse(await readFile(path.join(sHome, 'auth.json'), 'utf8')); }
  catch (oError) {
    if (oError.code === 'ENOENT') return null;
    throw oError;
  }
}

// The 'opencode-go' entry lives beside the Codex credentials in auth.json and
// is written through the same user-only ACL temporary-file swap.
export async function readGoAuth(sHome = harnessHome) {
  const oFile = await readAuthFile(sHome);
  const oEntry = oFile?.[sEntry];
  return oEntry && typeof oEntry === 'object' && (oEntry.accessToken || oEntry.apiKey) ? oEntry : null;
}

async function saveGoAuth(oEntry, sHome) {
  const oFile = (await readAuthFile(sHome)) ?? {};
  await writeAuthJson(sHome, { ...oFile, [sEntry]: oEntry });
}

export async function clearGoAuth(sHome = harnessHome) {
  const oFile = await readAuthFile(sHome);
  if (!oFile || !Object.hasOwn(oFile, sEntry)) return;
  delete oFile[sEntry];
  await writeAuthJson(sHome, oFile);
}

async function postConsole(sPath, oBody, oCfg) {
  const oResponse = await fetch(oCfg.consoleBase + sPath, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: oCfg.clientId, ...oBody })
  });
  const oPayload = await oResponse.json().catch(() => null);
  return { ok: oResponse.ok, status: oResponse.status, payload: oPayload };
}

// A live bearer token: API keys pass straight through, OAuth access tokens
// refresh on demand, and a refused refresh clears the entry so the next use
// prompts for sign-in instead of looping on a dead grant.
export async function goToken(sHome = harnessHome, oOverride = {}) {
  const oAuth = await readGoAuth(sHome);
  if (!oAuth) throw new Error('Connect OpenCode Go in Settings first.');
  if (oAuth.method === 'api-key') return oAuth.apiKey;
  if (oAuth.expiresAt && oAuth.expiresAt > Date.now() + 60000) return oAuth.accessToken;
  const oCfg = config(oOverride);
  try {
    const oGrant = await postConsole(oCfg.tokenPath, { grant_type: 'refresh_token', refresh_token: oAuth.refreshToken }, oCfg);
    if (!oGrant.ok) throw new Error(`OpenCode Go sign-in expired (${oGrant.payload?.error ?? `HTTP ${oGrant.status}`}). Sign in again in Settings.`);
    const oEntry = { method: 'oauth', accessToken: oGrant.payload.access_token,
      refreshToken: oGrant.payload.refresh_token || oAuth.refreshToken,
      expiresAt: Date.now() + (Number(oGrant.payload.expires_in) || 3600) * 1000 };
    await saveGoAuth(oEntry, sHome);
    return oEntry.accessToken;
  } catch (oError) {
    if (/sign-in expired/i.test(oError.message)) await clearGoAuth(sHome);
    throw oError;
  }
}

export async function goModels(sToken, oOverride = {}) {
  const oCfg = config(oOverride);
  const oResponse = await fetch(`${oCfg.apiBase}/models`, { redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${sToken}` } });
  if (!oResponse.ok) throw new Error(`OpenCode Go model discovery: HTTP ${oResponse.status}. Check your sign-in or API key.`);
  const { data } = await oResponse.json();
  if (!Array.isArray(data)) throw new Error('OpenCode Go returned an invalid model list.');
  // The catalog declares the reasoning levels each model accepts
  // (capabilities.reasoning.effort); keeping them lets the effort picker offer
  // exactly the levels a model supports.
  return data
    .filter(m => typeof m?.id === 'string' && m.id.trim())
    .map(m => ({ id: m.id, efforts: Array.isArray(m.capabilities?.reasoning?.effort)
      ? m.capabilities.reasoning.effort.filter(s => aEfforts.includes(s)) : [] }));
}

// Option A: native RFC 8628 device-code PIN flow, built-in fetch only.
export async function goLogin(sHome = harnessHome, onCode = ({ url, code }) => console.log(`Open ${url} and enter ${code}.`),
  oOverride = {}) {
  const oCfg = config(oOverride);
  const oCode = await postConsole(oCfg.deviceCodePath, { supports_org_scope: true }, oCfg);
  if (!oCode.ok || !oCode.payload?.device_code || !oCode.payload?.user_code) {
    throw new Error(`OpenCode Console device sign-in unavailable: HTTP ${oCode.status}.`);
  }
  const sUrl = new URL(oCode.payload.verification_uri_complete || oCode.payload.verification_uri, `${oCfg.consoleBase}/`).href;
  onCode({ url: sUrl, code: oCode.payload.user_code });
  let iInterval = Math.max(1, Number(oCode.payload.interval) || 5) * 1000;
  const iDeadline = Date.now() + (Number(oCode.payload.expires_in) || 900) * 1000;
  while (Date.now() < iDeadline) {
    await delay(iInterval);
    const oPoll = await postConsole(oCfg.tokenPath, { grant_type: sDeviceGrant, device_code: oCode.payload.device_code }, oCfg);
    if (oPoll.ok && oPoll.payload?.access_token) {
      const oEntry = { method: 'oauth', accessToken: oPoll.payload.access_token,
        refreshToken: oPoll.payload.refresh_token || '',
        expiresAt: Date.now() + (Number(oPoll.payload.expires_in) || 2592000) * 1000 };
      const aModels = await goModels(oEntry.accessToken, oOverride); // Verify connectivity before saving.
      await saveGoAuth(oEntry, sHome);
      return { models: aModels.map(m => m.id) };
    }
    const sError = oPoll.payload?.error ?? `HTTP ${oPoll.status}`;
    if (sError === 'authorization_pending') continue;
    if (sError === 'slow_down') { iInterval += 5000; continue; }
    if (sError === 'expired_token') throw new Error('The OpenCode Go device code expired. Sign in again.');
    if (sError === 'access_denied') throw new Error('OpenCode Go sign-in was denied. Sign in again.');
    if (sError === 'server_error' || sError === 'temporarily_unavailable' || oPoll.status >= 500) continue;
    throw new Error(`OpenCode Go sign-in failed: ${sError}`);
  }
  throw new Error('OpenCode Go sign-in timed out. Sign in again.');
}

// Option B: paste an API key; it is validated against /v1/models before saving.
export async function goSaveApiKey(sKey, sHome = harnessHome, oOverride = {}) {
  if (typeof sKey !== 'string' || !sKey.trim() || /[\r\n]/.test(sKey) || sKey.length > 4096) {
    throw new Error('Enter a valid OpenCode Go API key.');
  }
  const sTrimmed = sKey.trim();
  const aModels = await goModels(sTrimmed, oOverride);
  await saveGoAuth({ method: 'api-key', apiKey: sTrimmed }, sHome);
  return aModels.map(m => m.id);
}

// Standard provider adapter: implements stream({ messages, tools }) against the
// OpenAI-compatible Go endpoint with the harness session header attached.
export function opencodeGoAdapter(sHome = harnessHome, oOverride = {}) {
  const oCfg = config(oOverride);
  const sSession = process.env.OPENCODE_SESSION_ID || randomUUID();
  async function models() {
    return goModels(await goToken(sHome, oOverride), oOverride);
  }
  function build(model, effort) {
    return { async *stream(oRequest) {
      const sToken = await goToken(sHome, oOverride);
      const oProvider = compatibleProvider({ apiBase: oCfg.apiBase, model, effort,
        getKey: () => sToken, headers: { 'x-opencode-session': sSession } });
      yield* oProvider.stream(oRequest);
    } };
  }
  return { models, build, connected: async () => Boolean(await readGoAuth(sHome)) };
}
