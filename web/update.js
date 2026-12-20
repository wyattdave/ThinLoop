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
  npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop'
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

export async function updateStatus(sCurrent, { fetchImpl = fetch, selfUrl = import.meta.url, inspect = stat } = {}) {
  let sLatest = null;
  try {
    const oResponse = await fetchImpl(oPackageInfo.registry, { headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000) });
    if (oResponse.ok) sLatest = (await oResponse.json())['dist-tags']?.latest ?? null;
  } catch { /* Offline or blocked: the card offers a manual retry. */ }
  return { current: sCurrent, latest: sLatest,
    upToDate: sLatest === null ? null : !isNewer(sLatest, sCurrent),
    install: await installPrefix(selfUrl, inspect) ? 'global' : /\/_npx\//i.test(selfUrl) ? 'npx' : 'source', npmUrl: oPackageInfo.npmUrl };
}

export async function runGlobalUpdate(run = exec, selfUrl = import.meta.url, inspect = stat) {
  const sPrefix = await installPrefix(selfUrl, inspect);
  if (!sPrefix) throw new Error('This copy is not a global installation.');
  // npm is a .cmd shim; Windows Node refuses to spawn .cmd files directly
  // (spawn EINVAL since the CVE-2024-27980 hardening), so npm runs through
  // cmd.exe, which resolves npm.cmd from the PATH.
  const { stdout } = await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/s', '/c', `npm install --global ${oPackageInfo.name}@latest`],
    { timeout: 600000, windowsHide: true, env: { ...process.env, npm_config_prefix: sPrefix } });
  return stdout;
}
