import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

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
async function installKind(run, sSelfUrl = import.meta.url) {
  // A copy running from the npx cache cannot update itself in place, even
  // when a global install also exists: restarting re-enters the same cache.
  if (sSelfUrl && /[/\\]_npx[/\\]/i.test(sSelfUrl)) return 'npx';
  try {
    const { stdout } = await run('where.exe', ['thinloop']);
    return stdout.trim().split(/\r?\n/).some(sLine => /\.(cmd|bat|exe)$/i.test(sLine)) ? 'global' : 'npx';
  } catch { return 'npx'; }
}

export async function updateStatus(sCurrent, { fetchImpl = fetch, run = exec, selfUrl = import.meta.url } = {}) {
  let sLatest = null;
  try {
    const oResponse = await fetchImpl(oPackageInfo.registry, { headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000) });
    if (oResponse.ok) sLatest = (await oResponse.json())['dist-tags']?.latest ?? null;
  } catch { /* Offline or blocked: the card offers a manual retry. */ }
  return { current: sCurrent, latest: sLatest,
    upToDate: sLatest === null ? null : !isNewer(sLatest, sCurrent),
    install: await installKind(run, selfUrl), npmUrl: oPackageInfo.npmUrl };
}

export async function runGlobalUpdate(run = exec) {
  // npm is a .cmd shim; Windows Node refuses to spawn .cmd files directly
  // (spawn EINVAL since the CVE-2024-27980 hardening), so npm runs through
  // cmd.exe, which resolves npm.cmd from the PATH.
  const { stdout } = await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/s', '/c', `npm install --global ${oPackageInfo.name}@latest`],
    { timeout: 600000, windowsHide: true });
  return stdout;
}
