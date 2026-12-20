import { spawn } from 'node:child_process';
import { open, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { resolveShell } from './shell-backend.js';

export const shellTool = {
  type: 'function',
  function: {
    name: 'shell',
    description: 'Execute a Git Bash script in the Windows workspace. Background jobs return a job directory with stdout.txt, stderr.txt and (upon completion) status.json.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['command', 'timeoutMs'],
      properties: {
        command: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 2147483647 },
        background: { type: 'boolean', default: false }
      }
    }
  }
};

const sWorker = fileURLToPath(new URL('./shell-worker.js', import.meta.url));

async function preview(sFile) {
  const oFile = await open(sFile, 'r');
  try {
    const oBuffer = Buffer.alloc(32768);
    const { bytesRead } = await oFile.read(oBuffer);
    const bTruncated = (await oFile.stat()).size > bytesRead;
    return oBuffer.toString('utf8', 0, bytesRead) + (bTruncated ? '\n[preview truncated; full output in job directory]' : '');
  } finally {
    await oFile.close();
  }
}

export async function savedJobResult(sJob) {
  const status = JSON.parse(await readFile(path.join(sJob, 'status.json'), 'utf8'));
  return { jobDirectory: sJob, ...status, stdout: await preview(path.join(sJob, 'stdout.txt')),
    stderr: await preview(path.join(sJob, 'stderr.txt')) };
}

export async function runShell({ command, timeoutMs, background = false }, oSession, oBackend, signal, beforeLaunch) {
  signal?.throwIfAborted();
  if (typeof command !== 'string' || !command.trim() || typeof background !== 'boolean' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error('Expected command, timeoutMs (1..2147483647), and optional boolean background');
  }
  const sJob = path.join(oSession.directory, 'jobs', randomUUID());
  await mkdir(sJob, { recursive: true });
  oBackend ??= await resolveShell();
  const bBash = oBackend.kind === 'bash';
  await writeFile(path.join(sJob, bBash ? 'command.sh' : 'command.ps1'), bBash ? command.replace(/\r\n/g, '\n') : `\uFEFF${command}`);
  await beforeLaunch?.(command, path.basename(sJob));
  if (background) {
    signal?.throwIfAborted();
    const oChild = spawn(process.execPath, [sWorker, sJob, String(timeoutMs), oBackend.kind, oBackend.executable], {
      cwd: oSession.workspace, detached: true, windowsHide: true, stdio: 'ignore'
    });
    await once(oChild, 'spawn');
    oChild.unref();
    return { jobDirectory: sJob, workerPid: oChild.pid, background };
  }
  const { executeJob } = await import('./shell-worker.js');
  const oStatus = await executeJob(sJob, timeoutMs, oSession.workspace, oBackend, signal);
  return {
    jobDirectory: sJob, ...oStatus,
    stdout: await preview(path.join(sJob, 'stdout.txt')),
    stderr: await preview(path.join(sJob, 'stderr.txt'))
  };
}
