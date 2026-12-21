import { snapshot, recordChanges, flushPendingChanges, scheduleRecordChanges } from '../core/changes.js';
import { spawn, execFile } from 'node:child_process';
import { open, rename, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function executeJob(sJob, iTimeout, sWorkspace, oBackend, signal, { trackChanges = true, deferChanges = false } = {}) {
  let before = null;
  if (trackChanges) {
    await flushPendingChanges(sWorkspace);
    before = await snapshot(sWorkspace, sJob).catch(() => null);
  }
  const oOut = await open(path.join(sJob, 'stdout.txt'), 'w');
  const oErr = await open(path.join(sJob, 'stderr.txt'), 'w');
  let oTimer;
  let oStatus;
  let bTimedOut = false;
  let terminate;
  try {
    const bBash = oBackend.kind === 'bash';
    const sFile = path.join(sJob, 'command.ps1').replaceAll("'", "''");
    const sCommand = `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & '${sFile}'; $ok = $?; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$ok) { exit 1 }`;
    const aArgs = bBash ? ['--noprofile', '--norc', '--', path.join(sJob, 'command.sh').replaceAll('\\', '/')] :
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', sCommand];
    signal?.throwIfAborted();
    const oChild = spawn(oBackend.executable, aArgs, { cwd: sWorkspace, windowsHide: true, stdio: ['ignore', oOut.fd, oErr.fd],
      env: bBash ? { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } : process.env });
    terminate = () => {
      if (oChild.pid && oChild.exitCode === null) execFile(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(oChild.pid), '/T', '/F'],
        { windowsHide: true }, oError => { if (oError && oChild.exitCode === null) oChild.kill(); });
    };
    signal?.addEventListener('abort', terminate, { once: true });
    oTimer = setTimeout(() => { bTimedOut = true; terminate(); }, iTimeout);
    const [iExitCode] = await once(oChild, 'close');
    oStatus = { exitCode: iExitCode, timedOut: bTimedOut };
  } catch (oError) {
    oStatus = { exitCode: null, timedOut: bTimedOut, error: oError.message };
  } finally {
    clearTimeout(oTimer);
    if (terminate) signal?.removeEventListener('abort', terminate);
    await Promise.all([oOut.close(), oErr.close()]);
  }
  if (signal?.aborted) oStatus.stopped = true;
  await writeFile(path.join(sJob, 'status.tmp'), JSON.stringify(oStatus));
  await rename(path.join(sJob, 'status.tmp'), path.join(sJob, 'status.json'));
  if (before) {
    if (deferChanges) scheduleRecordChanges(sWorkspace, sJob, before);
    else await recordChanges(sWorkspace, sJob, before).catch(error => console.warn(`Change tracking: ${error.message}`));
  }
  return oStatus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await executeJob(process.argv[2], Number(process.argv[3]), process.cwd(), { kind: process.argv[4], executable: process.argv[5] });
}
