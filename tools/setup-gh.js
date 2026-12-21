import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readConfig, updateConfig } from '../core/trust.js';

const exec = promisify(execFile);

// GitHub CLI (gh) is installed on demand, per-user and without admin rights,
// from the official cli/cli Windows zip release into %LOCALAPPDATA%\thinloop\gh
// whenever gh.exe is not already available on PATH.
const sReleases = 'https://api.github.com/repos/cli/cli/releases/latest';
const oArchMap = { x64: 'amd64', arm64: 'arm64', ia32: '386' };

export function ghTarget() {
  return path.join(process.env.LOCALAPPDATA ?? '.', 'thinloop', 'gh');
}

export function ghBinaryPath(sTarget = ghTarget()) {
  return path.join(sTarget, 'bin', 'gh.exe');
}

async function exists(sPath) {
  return access(sPath).then(() => true, () => false);
}

// Find an existing gh.exe: pinned config path, our per-user install, or PATH.
export async function findGh(sHome, { target = ghTarget(), where = exec } = {}) {
  if (sHome) {
    const { ghPath } = await readConfig(sHome).catch(() => ({}));
    if (ghPath && await exists(ghPath)) return ghPath;
  }
  const sLocal = ghBinaryPath(target);
  if (await exists(sLocal)) return sLocal;
  try {
    const { stdout } = await where('where.exe', ['gh.exe'], { windowsHide: true });
    const sFound = stdout.trim().split(/\r?\n/).find(sLine => /\.exe$/i.test(sLine.trim()));
    if (sFound && await exists(sFound.trim())) return sFound.trim();
  } catch { /* Not on PATH. */ }
  return null;
}

export async function installGh(sHome, { fetchImpl = fetch, run = exec, target = ghTarget(), arch = process.arch, log = () => {} } = {}) {
  const sArch = oArchMap[arch];
  if (!sArch) throw new Error(`Unsupported Windows architecture for GitHub CLI: ${arch}.`);
  const oRelease = await fetchImpl(sReleases, {
    headers: { 'User-Agent': 'thinloop', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000)
  });
  if (!oRelease.ok) throw new Error(`GitHub CLI release lookup failed: HTTP ${oRelease.status}.`);
  const oPattern = new RegExp(`^gh_[\\d.]+_windows_${sArch}\\.zip$`);
  const oAsset = (await oRelease.json()).assets?.find(o => oPattern.test(o.name));
  if (!oAsset?.browser_download_url) throw new Error(`The latest GitHub CLI release has no Windows ${sArch} zip download.`);
  await mkdir(sHome, { recursive: true });
  const sArchive = path.join(sHome, 'gh-download.zip');
  await rm(sArchive, { force: true });
  log(`Downloading ${oAsset.name}…`);
  const oDownload = await fetchImpl(oAsset.browser_download_url, { redirect: 'follow', signal: AbortSignal.timeout(300000) });
  if (!oDownload.ok) throw new Error(`GitHub CLI download failed: HTTP ${oDownload.status}.`);
  await writeFile(sArchive, Buffer.from(await oDownload.arrayBuffer()));
  try {
    log('Extracting GitHub CLI…');
    await mkdir(target, { recursive: true });
    const sQuote = s => s.replaceAll("'", "''");
    const sCommand = `Expand-Archive -LiteralPath '${sQuote(sArchive)}' -DestinationPath '${sQuote(target)}' -Force`;
    await run('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(sCommand, 'utf16le').toString('base64')],
      { timeout: 300000, windowsHide: true });
    const sGh = ghBinaryPath(target);
    if (!await exists(sGh)) throw new Error('GitHub CLI extraction finished without bin/gh.exe.');
    await updateConfig(sHome, oConfig => { oConfig.ghPath = sGh; });
    return { ghPath: sGh, download: oAsset.name };
  } finally {
    await rm(sArchive, { force: true });
  }
}

export async function ensureGh(sHome, oDeps = {}) {
  const sFound = await findGh(sHome, oDeps);
  if (sFound) return sFound;
  const { ghPath } = await installGh(sHome, oDeps);
  return ghPath;
}
