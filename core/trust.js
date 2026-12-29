import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

export const harnessHome = path.join(homedir(), '.myharness');

export function containsPath(sRoot, sPath) {
  const sRelative = path.relative(sRoot, sPath);
  return sRelative !== '..' && !sRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(sRelative);
}

export async function readConfig(sHome) {
  let sText;
  try {
    sText = await readFile(path.join(sHome, 'config.json'), 'utf8');
  } catch (oError) {
    if (oError.code === 'ENOENT') return { trustedFolders: [] };
    throw oError;
  }
  const oConfig = JSON.parse(sText.replace(/^\uFEFF/, ''));
  if (oConfig && typeof oConfig === 'object' && !Array.isArray(oConfig) && !Object.hasOwn(oConfig, 'trustedFolders')) {
    oConfig.trustedFolders = [];
  }
  if (!Array.isArray(oConfig?.trustedFolders) ||
      !oConfig.trustedFolders.every(sFolder => typeof sFolder === 'string' && path.isAbsolute(sFolder))) {
    throw new Error('Invalid trustedFolders in config.json; expected an array of absolute paths.');
  }
  return oConfig;
}

export async function updateConfig(sHome, update) {
  await mkdir(sHome, { recursive: true });
  const sLock = path.join(sHome, 'config.lock');
  const sTemp = path.join(sHome, `config-${randomUUID()}.tmp`);
  const oLock = await open(sLock, 'wx');
  try {
    const oConfig = await readConfig(sHome);
    update(oConfig);
    await writeFile(sTemp, JSON.stringify(oConfig, null, 2));
    // On Windows an overlapping read can briefly deny replacement of config.json.
    for (let attempt = 0; ; attempt++) {
      try { await rename(sTemp, path.join(sHome, 'config.json')); break; }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 4) throw error;
        await delay(20 * (attempt + 1));
      }
    }
  } finally {
    await oLock.close();
    await rm(sLock);
    await rm(sTemp, { force: true });
  }
}

export async function changeTrust(sFolder, bTrust, sHome = harnessHome) {
  const sRoot = await realpath(sFolder);
  if (!(await stat(sRoot)).isDirectory()) throw new Error('Trust applies to directories only.');
  await updateConfig(sHome, oConfig => {
    oConfig.trustedFolders = oConfig.trustedFolders.filter(sEntry => path.relative(sRoot, sEntry) !== '');
    if (bTrust) oConfig.trustedFolders.push(sRoot);
  });
  return sRoot;
}

// Stop at the nearest repository boundary, including worktree .git files.
export async function trustedChain(sWorkspace, aTrusted) {
  const aChain = [];
  for (let sDir = sWorkspace; ; sDir = path.dirname(sDir)) {
    aChain.unshift(sDir);
    if (aTrusted.some(sRoot => !path.relative(sRoot, sDir))) return aChain;
    try {
      await stat(path.join(sDir, '.git'));
      return [];
    } catch (oError) {
      if (oError.code !== 'ENOENT') throw oError;
    }
    if (path.dirname(sDir) === sDir) return [];
  }
}
