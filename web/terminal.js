import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const exec = promisify(execFile);

async function firstFile(aPaths) {
  for (const sPath of aPaths) {
    if (await stat(sPath).then(o => o.isFile(), () => false)) return sPath;
  }
}

let sResolver;
function resolvePowershell() {
  sResolver ??= (async () => {
    const aDirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)
      .map(s => s.replace(/^"(.*)"$/, '$1')).filter(s => path.isAbsolute(s));
    const sExe = await firstFile([...new Set(['pwsh.exe', 'powershell.exe'].flatMap(s => aDirs.map(d => path.join(d, s))))]);
    if (!sExe) throw new Error('No PowerShell on PATH. Install PowerShell 7, or check Windows PowerShell.');
    return sExe;
  })();
  return sResolver;
}

const psString = sValue => `'${sValue.replaceAll("'", "''")}'`;

// One PowerShell invocation per submitted line. A per-request sentinel written
// after the command reports the working directory, so `Set-Location` persists
// between lines even though each runs in its own process.
export async function runTerminalCommand(sCommand, sCwd, { timeoutMs = 30000, run = exec, resolve = resolvePowershell } = {}) {
  if (typeof sCommand !== 'string' || !sCommand.trim()) throw new Error('Enter a PowerShell command.');
  const sExe = await resolve();
  const sSentinel = `__THINLOOP_${randomUUID().replaceAll('-', '').toUpperCase()}__`;
  const sScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ErrorActionPreference = 'Continue'",
    `Set-Location -LiteralPath ${psString(sCwd)}`,
    sCommand,
    `[Console]::Out.Write("${sSentinel}$($PWD.Path)")`
  ].join('\n');
  try {
    const { stdout, stderr } = await run(sExe, ['-NoProfile', '-Command', sScript],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    const iSentinel = stdout.indexOf(sSentinel);
    if (iSentinel === -1) return { cwd: sCwd, stdout, stderr, exitCode: 0 };
    return { cwd: stdout.slice(iSentinel + sSentinel.length) || sCwd, stdout: stdout.slice(0, iSentinel), stderr, exitCode: 0 };
  } catch (oError) {
    const bTimedOut = Boolean(oError.killed);
    return {
      cwd: sCwd,
      stdout: oError.stdout ?? '',
      stderr: `${oError.stderr ?? ''}${bTimedOut ? `\n[terminal] timed out after ${timeoutMs / 1000}s` : ''}`,
      exitCode: typeof oError.code === 'number' ? oError.code : null,
      timedOut: bTimedOut
    };
  }
}
