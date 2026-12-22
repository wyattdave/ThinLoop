import { stat } from 'node:fs/promises';
import path from 'node:path';

async function firstFile(aPaths) {
  for (const sPath of aPaths) {
    if (await stat(sPath).then(o => o.isFile(), () => false)) return sPath;
  }
}

export async function resolveShell(oConfig = {}, oEnv = process.env) {
  const aDirs = (oEnv.PATH ?? oEnv.Path ?? '').split(path.delimiter)
    .map(s => s.replace(/^"(.*)"$/, '$1')).filter(s => path.isAbsolute(s));
  const aPowerShell = ['pwsh.exe', 'powershell.exe'].flatMap(s => aDirs.map(d => path.join(d, s)));
  const sPowerShell = await firstFile(aPowerShell);
  const sPowerShellCommand = sPowerShell ? path.basename(sPowerShell) : 'powershell.exe';
  if (oConfig.gitBashPath !== undefined) {
    const sPath = oConfig.gitBashPath;
    if (typeof sPath !== 'string' || !path.isAbsolute(sPath) || !await firstFile([sPath])) {
      throw new Error('gitBashPath must be an absolute path to the Git Bash executable.');
    }
    return { kind: 'bash', executable: sPath, powershell: sPowerShellCommand };
  }
  const aInstalls = [oEnv.ProgramW6432, oEnv.ProgramFiles, oEnv['ProgramFiles(x86)'],
    oEnv.LOCALAPPDATA && path.join(oEnv.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const aBash = aDirs.map(s => path.join(s, 'bash.exe')).filter(s => !/[\\/]Windows[\\/](System32|SysWOW64)[\\/]bash\.exe$/i.test(s));
  const sBash = await firstFile([...new Set([...aInstalls.map(s => path.join(s, 'Git', 'bin', 'bash.exe')), ...aBash])]);
  if (sBash) return { kind: 'bash', executable: sBash, powershell: sPowerShellCommand };
  if (sPowerShell) return { kind: 'powershell', executable: sPowerShell, powershell: sPowerShellCommand };
  throw new Error('Install Git for Windows, set gitBashPath in config.json, or put pwsh.exe on PATH.');
}
