import { spawn } from 'node:child_process';
import { open, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { resolveShell } from './shell-backend.js';
import { executeJob } from './shell-worker.js';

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
export const iPreviewBytes = 16384;
const iHeadBytes = 10240;
const iTailBytes = iPreviewBytes - iHeadBytes;

function decodeSafe(oBuf, bTrimStart = false, bTrimEnd = false) {
  let iStart = 0;
  let iEnd = oBuf.length;
  if (bTrimStart) {
    // Skip leading UTF-8 continuation bytes (0x80..0xBF) so a slice never splits a multi-byte char.
    while (iStart < iEnd && (oBuf[iStart] & 0xC0) === 0x80) iStart++;
  }
  if (bTrimEnd && iEnd > iStart) {
    // Drop trailing incomplete UTF-8 sequence if sliced mid-character.
    let i = iEnd - 1;
    while (i >= iStart && (oBuf[i] & 0xC0) === 0x80) i--;
    if (i >= iStart) {
      const b = oBuf[i];
      const iExpected = (b & 0x80) === 0 ? 1 : (b & 0xE0) === 0xC0 ? 2 : (b & 0xF0) === 0xE0 ? 3 : 4;
      if (iEnd - i < iExpected) iEnd = i;
    }
  }
  return oBuf.toString('utf8', iStart, iEnd);
}

export async function preview(sFile) {
  const oFile = await open(sFile, 'r');
  try {
    const { size } = await oFile.stat();
    if (size <= iPreviewBytes) {
      if (size === 0) return '';
      const oBuf = Buffer.allocUnsafe(size);
      const { bytesRead } = await oFile.read(oBuf, 0, size, 0);
      return oBuf.toString('utf8', 0, bytesRead);
    }
    const oHead = Buffer.allocUnsafe(iHeadBytes);
    const oTail = Buffer.allocUnsafe(iTailBytes);
    const [{ bytesRead: iHeadRead }, { bytesRead: iTailRead }] = await Promise.all([
      oFile.read(oHead, 0, iHeadBytes, 0),
      oFile.read(oTail, 0, iTailBytes, size - iTailBytes)
    ]);
    const iOmitted = size - iHeadRead - iTailRead;
    return decodeSafe(oHead.subarray(0, iHeadRead), false, true) +
      `\n[... ${iOmitted} bytes omitted; preview truncated; full output in job directory ...]\n` +
      decodeSafe(oTail.subarray(0, iTailRead), true, false);
  } finally {
    await oFile.close();
  }
}

export async function savedJobResult(sJob) {
  const status = JSON.parse(await readFile(path.join(sJob, 'status.json'), 'utf8'));
  const [stdout, stderr] = await Promise.all([
    preview(path.join(sJob, 'stdout.txt')),
    preview(path.join(sJob, 'stderr.txt'))
  ]);
  return { jobDirectory: sJob, ...status, stdout, stderr };
}

export async function runShell({ command, timeoutMs, background = false }, oSession, oBackend, signal, beforeLaunch, oExecOptions = {}) {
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
  const oStatus = await executeJob(sJob, timeoutMs, oSession.workspace, oBackend, signal, oExecOptions);
  const [stdout, stderr] = await Promise.all([
    preview(path.join(sJob, 'stdout.txt')),
    preview(path.join(sJob, 'stderr.txt'))
  ]);
  return { jobDirectory: sJob, ...oStatus, stdout, stderr };
}
