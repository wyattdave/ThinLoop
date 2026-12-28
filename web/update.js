import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';

const exec = promisify(execFile);

// All update-check wiring in one place: the published package, the registry
// document, and the human page for reading release notes.
export const oPackageInfo = {
  name: '@wyattdave/thinloop',
  registry: 'https://registry.npmjs.org/@wyattdave/thinloop',
  npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop',
  stableTag: 'latest',
  testTag: 'test'
};

export function isNewer(sLatest, sCurrent) {
  const aLatest = String(sLatest).split('.').map(Number);
  const aCurrent = String(sCurrent).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((aLatest[i] || 0) !== (aCurrent[i] || 0)) return (aLatest[i] || 0) > (aCurrent[i] || 0);
  }
  return false;
}

// How this instance was launched: a global `thinloop` install can update
// itself in place; an npx run always fetches fresh, so the "update" is simply
// relaunching with @latest.
async function installPrefix(sSelfUrl, inspect) {
  const sFile = fileURLToPath(sSelfUrl);
  if (/[/\\]_npx[/\\]/i.test(sFile)) return null;
  const sPrefix = sFile.replace(/[/\\]node_modules[/\\]@wyattdave[/\\]thinloop[/\\]web[/\\]update\.js$/i, '');
  if (sPrefix === sFile) return null;
  // Local dependencies have the same directory layout but no global npm shim.
  try { return (await inspect(path.join(sPrefix, 'thinloop.cmd'))).isFile() ? sPrefix : null; }
  catch { return null; }
}

export async function updateStatus(sCurrent, { channel = 'stable', fetchImpl = fetch, selfUrl = import.meta.url, inspect = stat } = {}) {
  // Early Release testers track the `test` dist-tag; everyone else tracks `latest`.
  const sTag = channel === 'test' ? oPackageInfo.testTag : oPackageInfo.stableTag;
  let sLatest = null;
  let sTarball = null;
  try {
    const oResponse = await fetchImpl(oPackageInfo.registry, { headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000) });
    if (oResponse.ok) {
      const oDoc = await oResponse.json();
      sLatest = oDoc['dist-tags']?.[sTag] ?? null;
      sTarball = (sLatest && oDoc.versions?.[sLatest]?.dist?.tarball) || null;
    }
  } catch { /* Offline or blocked: the card offers a manual retry. */ }
  return { current: sCurrent, channel,
    latest: sLatest,
    ...(sTarball && { tarball: sTarball }),
    upToDate: sLatest === null ? null : !isNewer(sLatest, sCurrent),
    install: await installPrefix(selfUrl, inspect) ? 'global' : /\/_npx\//i.test(selfUrl) ? 'npx' : 'source', npmUrl: oPackageInfo.npmUrl };
}

function formatUpdateError(oError) {
  const sText = [oError?.stderr, oError?.stdout, oError?.message].filter(Boolean).join('\n');
  if (/\bE404\b|404 Not Found/i.test(sText)) {
    return new Error('The new release tarball is still propagating on npm (HTTP 404). Wait a minute and click Update again.');
  }
  if (/\b(EPERM|EBUSY)\b/i.test(sText)) {
    return new Error('Windows blocked replacing files in the global install (EPERM/EBUSY). Close other Thinloop windows or run "npm install -g @wyattdave/thinloop@latest" from a terminal.');
  }
  const aErrors = sText.split(/\r?\n/).filter(sLine => /^npm (?:ERR!|error) /i.test(sLine));
  if (aErrors.length) return new Error(aErrors.slice(0, 6).join('\n'));
  return oError instanceof Error ? oError : new Error(String(oError));
}

async function waitForTarball(sTarball, { fetchImpl = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), attempts = 5, baseDelayMs = 1500 } = {}) {
  if (!sTarball) return;
  for (let i = 0; i < attempts; i++) {
    try {
      const oResponse = await fetchImpl(sTarball, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
      if (oResponse.ok) return;
      if (oResponse.status !== 404) return;
    } catch { return; }
    if (i < attempts - 1) await sleep(baseDelayMs * (i + 1));
  }
  throw new Error('The new release tarball is still propagating on npm (HTTP 404). Wait a minute and click Update again.');
}

export async function runGlobalUpdate(run = exec, selfUrl = import.meta.url, inspect = stat,
  { tag = oPackageInfo.stableTag, tarball = null, fetchImpl = fetch, sleep, retries = 3, baseDelayMs = 2000 } = {}) {
  const sPrefix = await installPrefix(selfUrl, inspect);
  if (!sPrefix) throw new Error('This copy is not a global installation.');
  // A newly published package can appear in the npm metadata before the CDN
  // serves its .tgz tarball, which makes npm fail mid-reify and leave EPERM
  // cleanup warnings on Windows. Probe the tarball first before touching disk.
  await waitForTarball(tarball, { fetchImpl, sleep, baseDelayMs });
  // npm is a .cmd shim; Windows Node refuses to spawn .cmd files directly
  // (spawn EINVAL since the CVE-2024-27980 hardening), so npm runs through
  // cmd.exe, which resolves npm.cmd from the PATH.
  const sCmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const oRunOptions = { timeout: 600000, windowsHide: true, env: { ...process.env, npm_config_prefix: sPrefix } };
  const pause = sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  for (let iAttempt = 0; ; iAttempt++) {
    try {
      const { stdout } = await run(sCmd, ['/d', '/s', '/c', `npm install --global ${oPackageInfo.name}@${tag}`], oRunOptions);
      return stdout;
    } catch (oError) {
      const sText = [oError?.stderr, oError?.stdout, oError?.message].filter(Boolean).join('\n');
      const bTransient = /\bE404\b|404 Not Found|\b(EPERM|EBUSY)\b/i.test(sText);
      if (bTransient && iAttempt < retries - 1) {
        await pause(baseDelayMs * (iAttempt + 1));
        continue;
      }
      throw formatUpdateError(oError);
    }
  }
}
