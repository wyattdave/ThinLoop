import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessHome } from '../core/trust.js';

const sIssuer = 'https://auth.openai.com';
const sClient = 'app_EMoamEEZ73f0CkXaXp7hrann';
const exec = promisify(execFile);
const oAuthCache = new Map();

async function post(sPath, oBody, bForm = false) {
  return fetch(sIssuer + sPath, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': bForm ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: bForm ? new URLSearchParams(oBody) : JSON.stringify(oBody)
  });
}

async function tokenGrant(oBody, oPrevious = {}) {
  const oResponse = await post('/oauth/token', { client_id: sClient, ...oBody }, true);
  if (!oResponse.ok) throw new Error(`Codex token exchange: HTTP ${oResponse.status}. Run thinloop login to sign in again.`);
  const oGrant = await oResponse.json();
  const sRefresh = oGrant.refresh_token || oPrevious.refreshToken;
  if (!oGrant.access_token || !sRefresh) throw new Error('Incomplete OAuth grant.');
  const claims = sToken => JSON.parse(Buffer.from(sToken.split('.')[1], 'base64url').toString());
  const oClaims = claims(oGrant.access_token);
  const oIdentity = oGrant.id_token ? claims(oGrant.id_token) : oClaims;
  return {
    accessToken: oGrant.access_token, refreshToken: sRefresh,
    expiresAt: oClaims.exp * 1000 || Date.now() + Number(oGrant.expires_in) * 1000,
    accountId: oIdentity['https://api.openai.com/auth']?.chatgpt_account_id || oPrevious.accountId
  };
}

// ACL-restrict the file to the current Windows user before any secret lands in
// it, then atomically swap it into place. Shared by every auth entry.
export async function writeAuthJson(sHome, oData) {
  await mkdir(sHome, { recursive: true });
  const sTemp = path.join(sHome, `auth-${randomUUID()}.tmp`);
  await writeFile(sTemp, '', { flag: 'wx' });
  try {
    const sSystem = path.join(process.env.SystemRoot, 'System32');
    const { stdout } = await exec(path.join(sSystem, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
    const sSid = stdout.match(/"(S-\d+(?:-\d+)+)"\s*$/i)?.[1];
    if (!sSid) throw new Error('Could not identify Windows user for credential ACL.');
    await exec(path.join(sSystem, 'icacls.exe'), [sTemp, '/inheritance:r', '/grant:r', `*${sSid}:F`]);
    await writeFile(sTemp, JSON.stringify(oData));
    await rename(sTemp, path.join(sHome, 'auth.json'));
    oAuthCache.delete(sHome);
  } finally {
    await rm(sTemp, { force: true });
  }
}

// Codex credentials stay at the top level of auth.json; other providers keep
// their entries under a namespaced key, so a login never drops a sibling entry.
export async function saveCredentials(oCredentials, sHome = harnessHome) {
  const oExisting = await readFile(path.join(sHome, 'auth.json'), 'utf8')
    .then(sText => JSON.parse(sText), () => ({}));
  await writeAuthJson(sHome, { ...oExisting, ...oCredentials });
}

async function withLock(sHome, fn) {
  await mkdir(sHome, { recursive: true });
  const sLock = path.join(sHome, 'auth.lock');
  const oLock = await open(sLock, 'wx').catch(oError => {
    if (oError.code === 'EEXIST') throw new Error('Credential update in progress. Retry after it completes.');
    throw oError;
  });
  try { return await fn(); } finally { await oLock.close(); await rm(sLock); }
}

export async function login(sHome = harnessHome, onCode = ({ url, code }) => console.log(`Open ${url} and enter ${code}.`)) {
  const oCode = await post('/api/accounts/deviceauth/usercode', { client_id: sClient });
  if (!oCode.ok) throw new Error(`Device sign-in unavailable: HTTP ${oCode.status}`);
  const { user_code, device_auth_id, interval } = await oCode.json();
  onCode({ url: `${sIssuer}/codex/device`, code: user_code });
  const iDeadline = Date.now() + 900000;
  while (Date.now() < iDeadline) {
    await delay(Math.max(1, Number(interval) || 5) * 1000);
    const oPoll = await post('/api/accounts/deviceauth/token', { user_code, device_auth_id });
    if ([403, 404].includes(oPoll.status)) continue;
    if (!oPoll.ok) throw new Error(`Device sign-in failed: HTTP ${oPoll.status}`);
    const { authorization_code, code_verifier } = await oPoll.json();
    await withLock(sHome, async () => saveCredentials(await tokenGrant({
      grant_type: 'authorization_code', code: authorization_code, code_verifier,
      redirect_uri: `${sIssuer}/deviceauth/callback`
    }), sHome));
    console.log('Codex sign-in saved.');
    return;
  }
  throw new Error('Device sign-in expired. Run thinloop login again.');
}

export async function credentials(sHome = harnessHome) {
  const read = async () => {
    try { return JSON.parse(await readFile(path.join(sHome, 'auth.json'), 'utf8')); }
    catch (oError) {
      if (oError.code === 'ENOENT') throw new Error('Run thinloop login before using Codex.');
      throw oError;
    }
  };
  const valid = oAuth => oAuth && oAuth.expiresAt > Date.now() + 60000;
  const oCached = oAuthCache.get(sHome);
  if (valid(oCached)) return oCached;
  const oAuth = await read();
  if (valid(oAuth)) { oAuthCache.set(sHome, oAuth); return oAuth; }
  return withLock(sHome, async () => {
    const oCurrent = await read();
    if (valid(oCurrent)) { oAuthCache.set(sHome, oCurrent); return oCurrent; }
    const oNew = await tokenGrant({ grant_type: 'refresh_token', refresh_token: oCurrent.refreshToken }, oCurrent);
    await saveCredentials(oNew, sHome);
    oAuthCache.set(sHome, oNew);
    return oNew;
  });
}
