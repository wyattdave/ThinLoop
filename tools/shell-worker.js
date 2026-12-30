import { snapshot, recordChanges, flushPendingChanges, scheduleRecordChanges } from '../core/changes.js';
import { spawn, execFile } from 'node:child_process';
import { open, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const iTerminationGraceMs = 2000;

function shellEnvironment(bBash) {
  const oEnv = { ...process.env };
  for (const [sName, sDefault] of Object.entries({ NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' })) {
    // Node's copied environment is case-sensitive even on Windows.
    if (!Object.keys(oEnv).some(sKey => process.platform === 'win32' ? sKey.toUpperCase() === sName : sKey === sName)) {
      oEnv[sName] = sDefault;
    }
  }
  return bBash ? { ...oEnv, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } : oEnv;
}

function processExited(oChild) {
  return oChild.exitCode !== null || oChild.signalCode !== null;
}

function requestTermination(oChild) {
  const killChild = () => {
    if (!processExited(oChild)) {
      // A rejected kill may emit an error or return false. Either way the close
      // event, not the return value of kill(), confirms the shell went away.
      try { oChild.kill('SIGKILL'); } catch { /* Wait for exit or the grace limit. */ }
    }
  };
  if (process.platform === 'win32' && oChild.pid && process.env.SystemRoot) {
    execFile(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(oChild.pid), '/T', '/F'],
      { windowsHide: true, timeout: iTerminationGraceMs }, oError => { if (oError) killChild(); });
  } else killChild();
}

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
  let sInterruption;
  let onAbort;
  let oGraceTimer;
  let iStarted;
  try {
    const bBash = oBackend.kind === 'bash';
    const sFile = path.join(sJob, 'command.ps1').replaceAll("'", "''");
    const sCommand = `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & '${sFile}'; $ok = $?; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$ok) { exit 1 }`;
    const aArgs = bBash ? ['--noprofile', '--norc', '--', path.join(sJob, 'command.sh').replaceAll('\\', '/')] :
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', sCommand];
    signal?.throwIfAborted();
    iStarted = performance.now();
    const oChild = spawn(oBackend.executable, aArgs, { cwd: sWorkspace, windowsHide: true, stdio: ['ignore', oOut.fd, oErr.fd],
      env: shellEnvironment(bBash) });
    let resolveUnconfirmed;
    const oUnconfirmed = new Promise(resolve => { resolveUnconfirmed = resolve; });
    const interrupt = sReason => {
      if (sInterruption || processExited(oChild)) return;
      sInterruption = sReason;
      clearTimeout(oTimer);
      oGraceTimer = setTimeout(() => resolveUnconfirmed(null), iTerminationGraceMs * 2);
      requestTermination(oChild);
    };
    // Ignore kill errors after interruption; they don't tell us whether the
    // process actually exited. Keep listening for close until the grace ends.
    const oClosed = new Promise((resolve, reject) => {
      oChild.once('close', (iExitCode, sSignal) => resolve({ exitCode: iExitCode, ...(sSignal && { signal: sSignal }) }));
      oChild.on('error', error => { if (!sInterruption || !oChild.pid) reject(error); });
    });
    onAbort = () => interrupt('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    // Covers the spawned shell until exit, not setup, tracking, or preview formatting.
    oTimer = setTimeout(() => interrupt('timeout'), iTimeout);
    oStatus = await Promise.race([oClosed, oUnconfirmed]);
    if (!oStatus) {
      oChild.unref();
      oStatus = processExited(oChild) ? { exitCode: oChild.exitCode } : { exitCode: null, terminationFailed: true };
    }
  } catch (oError) {
    if (!sInterruption && signal?.aborted) sInterruption = 'cancelled';
    oStatus = { exitCode: null, ...(sInterruption !== 'cancelled' && { error: oError.message }) };
  } finally {
    if (iStarted !== undefined) oStatus.durationMs = Math.round(performance.now() - iStarted);
    clearTimeout(oTimer);
    clearTimeout(oGraceTimer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    await Promise.all([oOut.close(), oErr.close()]);
  }
  oStatus.timedOut = sInterruption === 'timeout';
  if (sInterruption === 'cancelled') oStatus.stopped = true;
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
