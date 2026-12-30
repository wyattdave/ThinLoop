import test from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runShell, savedJobResult } from '../tools/shell.js';
import { resolveShell } from '../tools/shell-backend.js';

// Use Git for Windows even when PowerShell's PATH does not expose bash.exe.
const oBackend = process.platform === 'win32' ? await resolveShell() : { kind: 'bash', executable: 'bash' };
assert.equal(oBackend.kind, 'bash', 'These tests require Git Bash on Windows.');
const oOptions = { trackChanges: false };

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'thinloop-shell-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return { directory, workspace: directory };
}

async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    try { return await fn(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(25);
  }
  assert.fail('Shell did not produce the expected file');
}

function restoreEnvironment(t, aNames) {
  const oOriginal = Object.fromEntries(aNames.map(sName => [sName, process.env[sName]]));
  t.after(() => Object.entries(oOriginal).forEach(([sName, sValue]) => {
    if (sValue === undefined) delete process.env[sName];
    else process.env[sName] = sValue;
  }));
}

test('shell defaults and inherited/command overrides match for foreground and detached jobs', async t => {
  const oSession = await fixture(t);
  const aNames = ['NO_COLOR', 'PAGER', 'GIT_PAGER'];
  restoreEnvironment(t, aNames);
  aNames.forEach(sName => { delete process.env[sName]; });
  const sPrint = `printf '<%s>|<%s>|<%s>' "$NO_COLOR" "$PAGER" "$GIT_PAGER"`;
  for (const background of [false, true]) {
    for (const [command, expected] of [[sPrint, '<1>|<cat>|<cat>'], [`NO_COLOR=0; PAGER=custom; GIT_PAGER=; ${sPrint}`, '<0>|<custom>|<>']]) {
      const oLaunch = await runShell({ command, timeoutMs: 10000, background }, oSession, oBackend, undefined, undefined, oOptions);
      if (background) assert.deepEqual(Object.keys(oLaunch).sort(), ['background', 'jobDirectory', 'workerPid']);
      const oResult = background ? await waitFor(() => savedJobResult(oLaunch.jobDirectory)) : oLaunch;
      assert.equal(oResult.stdout, expected);
    }
  }
  process.env.NO_COLOR = '0';
  process.env.PAGER = '';
  process.env.GIT_PAGER = 'custom';
  for (const background of [false, true]) {
    const oLaunch = await runShell({ command: sPrint, timeoutMs: 10000, background }, oSession, oBackend, undefined, undefined, oOptions);
    const oResult = background ? await waitFor(() => savedJobResult(oLaunch.jobDirectory)) : oLaunch;
    assert.equal(oResult.stdout, '<0>|<>|<custom>');
  }
});

test('foreground and detached timeouts differ from user cancellation', async t => {
  const oSession = await fixture(t);
  const command = 'sleep 60';
  for (const background of [false, true]) {
    const oLaunch = await runShell({ command, timeoutMs: 300, background }, oSession, oBackend, undefined, undefined, oOptions);
    const oResult = background ? await waitFor(() => savedJobResult(oLaunch.jobDirectory)) : oLaunch;
    assert.equal(oResult.timedOut, true);
    assert.ok(!oResult.stopped && !oResult.terminationFailed, JSON.stringify(oResult));
    assert.ok(oResult.durationMs >= 290);
  }
  const oAbort = new AbortController();
  const oJob = runShell({ command: 'echo started > ready; sleep 60', timeoutMs: 2147483647 },
    oSession, oBackend, oAbort.signal, undefined, oOptions);
  await waitFor(() => access(path.join(oSession.workspace, 'ready')));
  oAbort.abort();
  const oResult = await oJob;
  assert.equal(oResult.timedOut, false);
  assert.equal(oResult.stopped, true);
  assert.ok(!oResult.terminationFailed, JSON.stringify(oResult));
  assert.deepEqual(await savedJobResult(oResult.jobDirectory), oResult);
});

test('failed termination is reported separately when the shell remains alive', { timeout: 10000 }, async t => {
  const oSession = await fixture(t);
  restoreEnvironment(t, ['SystemRoot']);
  delete process.env.SystemRoot; // Force the direct-child fallback instead of taskkill.
  const kill = ChildProcess.prototype.kill;
  let oChild;
  t.mock.method(ChildProcess.prototype, 'kill', function () { oChild = this; return false; });
  try {
    // Exec leaves no descendant to clean up in this simulated failure.
    const oResult = await runShell({ command: 'exec sleep 60', timeoutMs: 500 }, oSession, oBackend, undefined, undefined, oOptions);
    assert.equal(oResult.timedOut, true);
    assert.equal(oResult.terminationFailed, true);
    assert.equal(oResult.exitCode, null);
    assert.ok(!oResult.stopped);
    assert.deepEqual(await savedJobResult(oResult.jobDirectory), oResult);
  } finally {
    if (oChild) kill.call(oChild, 'SIGKILL');
  }
});
