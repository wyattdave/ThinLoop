import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { updateConfig } from '../core/trust.js';

const exec = promisify(execFile);

// Git for Windows is not bundled in the npm package (PortableGit is ~300 MB and
// GPL-licensed). Instead it installs on demand, per-user and without admin
// rights, from the official PortableGit release; the harness then pins it via
// gitBashPath in config.json.
const sReleases = 'https://api.github.com/repos/git-for-windows/git/releases/latest';

export function gitBashTarget() {
  return path.join(process.env.LOCALAPPDATA ?? '.', 'thinloop', 'PortableGit');
}

export async function installGitBash(sHome, { fetchImpl = fetch, run = exec, target = gitBashTarget(), log = () => {} } = {}) {
  const oRelease = await fetchImpl(sReleases, { headers: { 'User-Agent': 'thinloop', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000) });
  if (!oRelease.ok) throw new Error(`Git for Windows release lookup failed: HTTP ${oRelease.status}.`);
  const oAsset = (await oRelease.json()).assets?.find(o => /^PortableGit-[\d.]+(?:-\d+)?-64-bit\.7z\.exe$/.test(o.name));
  if (!oAsset?.browser_download_url) throw new Error('The latest Git for Windows release has no 64-bit PortableGit download.');
  await rm(path.join(sHome, 'gitbash-download.tmp'), { force: true });
  log(`Downloading ${oAsset.name}…`);
  const oDownload = await fetchImpl(oAsset.browser_download_url, { redirect: 'follow', signal: AbortSignal.timeout(600000) });
  if (!oDownload.ok) throw new Error(`PortableGit download failed: HTTP ${oDownload.status}.`);
  const sInstaller = path.join(sHome, 'gitbash-download.tmp');
  await writeFile(sInstaller, Buffer.from(await oDownload.arrayBuffer()));
  try {
    log('Extracting Git for Windows…');
    // PortableGit is a self-extracting 7-Zip archive; -o sets the output
    // directory and -y answers every prompt.
    await run(sInstaller, [`-o${target}`, '-y'], { timeout: 900000, windowsHide: true });
    const sBash = path.join(target, 'bin', 'bash.exe');
    if (!await access(sBash).then(() => true, () => false)) {
      throw new Error('PortableGit extraction finished without bin/bash.exe.');
    }
    await updateConfig(sHome, config => { config.gitBashPath = sBash; });
    return { bashPath: sBash, download: oAsset.name };
  } finally {
    await rm(sInstaller, { force: true });
  }
}
