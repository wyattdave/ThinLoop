import { execFile, spawn } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { harnessHome } from '../core/trust.js';
import { ensureGh, findGh } from '../tools/setup-gh.js';
import { aEfforts, compatibleProvider } from './compatible.js';
import { responsesProvider } from './responses.js';

const exec = promisify(execFile);
const sBase = 'https://api.githubcopilot.com';
const oHeaders = { 'User-Agent': 'thinloop', 'Copilot-Integration-Id': 'copilot-developer-cli' };
const iTokenTtlMs = 5 * 60 * 1000;
const oTokenCache = new Map();
const oGhCache = new Map();

export function clearCopilotTokenCache(sHome) {
  if (sHome) {
    oTokenCache.delete(sHome);
    oGhCache.delete(sHome);
  } else {
    oTokenCache.clear();
    oGhCache.clear();
  }
}

// Use GitHub CLI's browser flow and OS-backed account store, installing gh on
// demand into %LOCALAPPDATA%\thinloop\gh if it is not already available.
// Pin the chosen account; a later switch of gh's active account must not switch Thinloop.
function ghOptions(sHome) {
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  for (const sName of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_FORCE_TTY']) delete env[sName];
  return { cwd: sHome, env, windowsHide: true };
}

export async function copilotLogin(sHome = harnessHome, onCode = ({ url, code, message }) => console.log(message ?? `Open ${url} and enter ${code}.`),
  { start = spawn, run = exec, resolveGh } = {}) {
  await mkdir(sHome, { recursive: true });
  const sGh = resolveGh
    ? await resolveGh(sHome)
    : (start === spawn ? await ensureGh(sHome, { log: s => onCode({ message: s }) }) : 'gh.exe');
  const oOptions = ghOptions(sHome);
  const oChild = start(sGh, ['auth', 'login', '--hostname', 'github.com', '--web', '--skip-ssh-key'], {
    ...oOptions, timeout: 900000, stdio: ['ignore', 'pipe', 'pipe']
  });
  let sOutput = '';
  let bSent = false;
  function capture(oChunk) {
    sOutput = stripVTControlCharacters(sOutput + oChunk.toString()).slice(-8192);
    const sCode = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(sOutput)?.[0];
    if (!bSent && sCode) {
      bSent = true;
      onCode({ url: 'https://github.com/login/device', code: sCode });
    }
  }
  oChild.stdout.on('data', capture);
  oChild.stderr.on('data', capture);
  const [iExit] = await once(oChild, 'close').catch(oError => {
    if (oError.code === 'ENOENT') throw new Error('GitHub CLI (gh) could not be started.');
    throw new Error('Unable to start GitHub sign-in.');
  });
  if (iExit !== 0) throw new Error('GitHub sign-in was cancelled, expired or failed. Please try again.');
  const { stdout } = await run(sGh, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], oOptions)
    .catch(() => { throw new Error('GitHub account lookup failed. Please retry sign-in.'); });
  const sLogin = stdout.trim();
  if (!/^[a-z0-9_-]+$/i.test(sLogin)) throw new Error('GitHub did not return an account name.');
  await writeFile(path.join(sHome, 'copilot-account.json'), JSON.stringify({ login: sLogin }));
  clearCopilotTokenCache(sHome);
}

export async function copilotAccount(sHome) {
  try {
    const { login } = JSON.parse(await readFile(path.join(sHome, 'copilot-account.json'), 'utf8'));
    return typeof login === 'string' && /^[a-z0-9_-]+$/i.test(login) ? login : null;
  } catch (oError) {
    if (oError.code === 'ENOENT') return null;
    throw oError;
  }
}

export async function accountToken(sHome, { run = exec, resolveGh, fresh = false } = {}) {
  const bDefault = run === exec && !resolveGh;
  const sLogin = await copilotAccount(sHome);
  if (!sLogin) throw new Error('Choose Sign in with GitHub in Settings first.');
  if (bDefault && !fresh) {
    const oCached = oTokenCache.get(sHome);
    if (oCached && oCached.login === sLogin && oCached.expiresAt > Date.now()) return oCached.token;
  }
  let sGh;
  if (resolveGh) {
    sGh = (await resolveGh(sHome)) ?? 'gh.exe';
  } else {
    sGh = (!fresh && oGhCache.get(sHome)) || (await findGh(sHome)) || 'gh.exe';
    if (sGh !== 'gh.exe') oGhCache.set(sHome, sGh);
  }
  const { stdout } = await run(sGh, ['auth', 'token', '--hostname', 'github.com', '--user', sLogin], ghOptions(sHome))
    .catch(() => {
      oGhCache.delete(sHome);
      oTokenCache.delete(sHome);
      throw new Error('GitHub login unavailable. Sign in again in Settings.');
    });
  const sToken = stdout.trim();
  if (!sToken) {
    oTokenCache.delete(sHome);
    throw new Error('GitHub login expired. Sign in again.');
  }
  if (bDefault) oTokenCache.set(sHome, { login: sLogin, token: sToken, expiresAt: Date.now() + iTokenTtlMs });
  return sToken;
}

function copilotHeaders(oRequest) {
  const aMessages = oRequest?.messages ?? [];
  const oLast = aMessages.at(-1);
  const bAgent = Boolean(oLast && oLast.role === 'tool');
  return { ...oHeaders, 'X-Initiator': bAgent ? 'agent' : 'user' };
}

export function copilotAdapter(sHome, getToken) {
  const bCustomToken = typeof getToken === 'function';
  const fetchToken = fresh => (bCustomToken ? getToken(fresh) : accountToken(sHome, { fresh }));
  const oRoutes = new Map();
  async function models() {
    let oResponse = await fetch(`${sBase}/models`, { redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { ...oHeaders, Authorization: `Bearer ${await fetchToken(false)}` } });
    if ((oResponse.status === 401 || oResponse.status === 403) && !bCustomToken) {
      clearCopilotTokenCache(sHome);
      oResponse = await fetch(`${sBase}/models`, { redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { ...oHeaders, Authorization: `Bearer ${await fetchToken(true)}` } });
    }
    if (!oResponse.ok) throw new Error(`Copilot catalog HTTP ${oResponse.status}. Check your GitHub sign-in, Copilot subscription and organization policy.`);
    const { data } = await oResponse.json();
    if (!Array.isArray(data)) throw new Error('Copilot returned an invalid model catalog.');
    oRoutes.clear();
    for (const o of data) {
      if (!o.id || o.policy?.state === 'disabled' || o.capabilities?.supports?.tool_calls === false ||
          (o.capabilities?.type && o.capabilities.type !== 'chat')) continue;
      const aRoutes = o.supported_endpoints ?? ['/chat/completions'];
      if (aRoutes.includes('/responses')) oRoutes.set(o.id, 'responses');
      else if (aRoutes.includes('/chat/completions')) oRoutes.set(o.id, 'chat');
    }
    if (!oRoutes.size) throw new Error('This account returned no supported Copilot tool-calling models.');
    return data.filter(o => oRoutes.has(o.id)).map(o => ({
      id: o.id,
      efforts: (o.supported_reasoning_levels ?? o.capabilities?.supported_reasoning_levels ?? o.capabilities?.supports?.reasoning_effort ?? [])
        .map(oLevel => typeof oLevel === 'string' ? oLevel : oLevel?.effort).filter(s => aEfforts.includes(s)),
      default: aEfforts.includes(o.default_reasoning_level) ? o.default_reasoning_level
        : aEfforts.includes(o.capabilities?.default_reasoning_level) ? o.capabilities.default_reasoning_level : undefined
    }));
  }
  function build(model, effort) {
    return { async *stream(oRequest) {
      if (!oRoutes.size) await models();
      const sRoute = oRoutes.get(model);
      if (!sRoute) throw new Error('Select an available GitHub Copilot model.');
      const oReqHeaders = copilotHeaders(oRequest);
      const runWith = async bFresh => {
        const accessToken = await fetchToken(bFresh);
        return sRoute === 'responses'
          ? responsesProvider(model, async () => ({ accessToken }), { url: `${sBase}/responses`, headers: oReqHeaders, effort })
          : compatibleProvider({ apiBase: sBase, model, getKey: () => accessToken, headers: oReqHeaders, effort });
      };
      let bYielded = false;
      try {
        const oProvider = await runWith(false);
        for await (const oEvent of oProvider.stream(oRequest)) {
          bYielded = true;
          yield oEvent;
        }
      } catch (oError) {
        if (!bYielded && !bCustomToken && /HTTP (?:401|403)\b/.test(oError.message)) {
          clearCopilotTokenCache(sHome);
          const oProvider = await runWith(true);
          yield* oProvider.stream(oRequest);
          return;
        }
        throw oError;
      }
    } };
  }
  return { models, build };
}
