import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSession } from '../core/session.js';
import { executeTurn } from '../core/loop.js';
import { pruneToolOutputs } from '../core/compaction.js';
import { runShell, savedJobResult } from '../tools/shell.js';
import { resolveShell } from '../tools/shell-backend.js';
import { iPreviewBytes, iPreviewLines, iShellResultBytes, serializeShellResult } from '../tools/shell-result.js';

// Use Git for Windows even when PowerShell's PATH does not expose bash.exe.
const oBackend = process.platform === 'win32' ? await resolveShell() : { kind: 'bash', executable: 'bash' };
assert.equal(oBackend.kind, 'bash', 'These tests require Git Bash on Windows.');
const oCallbacks = { onText() {}, onTool() {}, onMeter() {} };

async function tempDirectory(t) {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-shell-result-'));
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  return sRoot;
}

async function writeJob(sJob, stdout, stderr, status = { exitCode: 7, timedOut: false }) {
  await mkdir(sJob, { recursive: true });
  await Promise.all([
    writeFile(path.join(sJob, 'stdout.txt'), stdout), writeFile(path.join(sJob, 'stderr.txt'), stderr),
    writeFile(path.join(sJob, 'status.json'), JSON.stringify(status))
  ]);
}

function parseBounded(sContent) {
  assert.ok(Buffer.byteLength(JSON.stringify(sContent)) <= iShellResultBytes);
  return JSON.parse(sContent);
}

test('live small output stays intact, with raw pointers and measured duration', async t => {
  const directory = await tempDirectory(t);
  const oLive = await runShell({ command: "printf 'héllo\\n'; printf 'diagnostic\\n' >&2; exit 7", timeoutMs: 10000 },
    { directory, workspace: directory }, oBackend, undefined, undefined, { trackChanges: false });
  assert.deepEqual(await savedJobResult(oLive.jobDirectory), oLive);
  assert.deepEqual(parseBounded(serializeShellResult(oLive)), oLive);
  assert.equal(oLive.exitCode, 7);
  assert.equal(oLive.stdout, 'héllo\n');
  assert.equal(oLive.stderr, 'diagnostic\n');
  assert.ok(oLive.durationMs >= 0);
  assert.deepEqual(oLive.stdoutMeta, { file: 'stdout.txt', bytes: 7, truncated: false });
  assert.deepEqual(oLive.stderrMeta, { file: 'stderr.txt', bytes: 11, truncated: false });
});

test('preview caps long UTF-8 lines and many short lines independently, without touching logs', async t => {
  const sJob = await tempDirectory(t);
  const sOut = 'head:' + '🦊é€'.repeat(2000) + ':tail';
  const sErr = 'start\n' + '.\n'.repeat(1000) + 'finish\n';
  await writeJob(sJob, sOut, sErr);
  const oResult = await savedJobResult(sJob);
  assert.match(oResult.stdout, /^head:[\s\S]*:tail$/);
  assert.match(oResult.stderr, /^start\n[\s\S]*finish\n$/);
  assert.ok(!oResult.stdout.includes('\uFFFD'));
  assert.ok(Buffer.byteLength(oResult.stdout) <= iPreviewBytes);
  assert.ok(oResult.stderr.trimEnd().split('\n').length <= iPreviewLines);
  assert.deepEqual(oResult.stdoutMeta, { file: 'stdout.txt', bytes: Buffer.byteLength(sOut), truncated: true });
  assert.deepEqual(oResult.stderrMeta, { file: 'stderr.txt', bytes: Buffer.byteLength(sErr), truncated: true });
  assert.equal(await readFile(path.join(sJob, 'stdout.txt'), 'utf8'), sOut);
  assert.equal(await readFile(path.join(sJob, 'stderr.txt'), 'utf8'), sErr);
});

test('JSON escape overhead is charged and failure favors stderr without losing stdout', async t => {
  const sJob = await tempDirectory(t);
  const sEscaped = '\u0000\\"'.repeat(1300);
  await writeJob(sJob, 'out-head' + sEscaped + 'out-tail', 'err-head' + sEscaped + 'err-tail');
  const oResult = parseBounded(serializeShellResult(await savedJobResult(sJob)));
  assert.match(oResult.stdout, /^out-head[\s\S]*out-tail$/);
  assert.match(oResult.stderr, /^err-head[\s\S]*err-tail$/);
  assert.ok(oResult.stderr.length > 2 * oResult.stdout.length);
  assert.ok(oResult.stdoutMeta.truncated && oResult.stderrMeta.truncated);
});

test('legacy recovery appends a bounded tool result without inventing duration', async t => {
  const sRoot = await tempDirectory(t);
  const oSession = await createSession(sRoot, sRoot);
  const oTask = { task: 'Check' };
  const sJob = path.join(oSession.directory, 'jobs', 'legacy');
  await writeJob(sJob, '\u0000'.repeat(10000), 'old diagnostic');
  await assert.rejects(oSession.workbenchTurn(oTask, null, async ({ beforeShell }) => {
    await oSession.append([{ role: 'user', content: 'Check' }]);
    const aBatch = [{ role: 'assistant', content: null, tool_calls: [{ id: 'legacy', function: { name: 'shell', arguments: '{}' } }] }];
    await beforeShell('legacy command', 'legacy', aBatch);
    throw Object.assign(new Error('interrupted'), { code: 'RETRY_LATER' });
  }), /interrupted/);
  const oMarker = await oSession.activeTurn();
  await oSession.workbenchTurn(oTask, oMarker.id, async ({ resume }) => assert.ok(resume));
  const oResult = parseBounded((await oSession.read()).at(-1).content);
  assert.equal(oResult.jobDirectory, sJob);
  assert.equal(oResult.exitCode, 7);
  assert.equal(oResult.stderr, 'old diagnostic');
  assert.equal(oResult.stdoutMeta.bytes, 10000);
  assert.ok(!('durationMs' in oResult));
});

test('parallel results are bounded after skill discovery enrichment', async t => {
  const sRoot = await tempDirectory(t);
  const oSession = await createSession(sRoot, sRoot);
  const aRequests = [];
  const sFrontmatter = '---\nname: fixture\ndescription: fixture description\n---\n';
  const skills = new Map([['fixture', { description: 'fixture description', children: '\u0000'.repeat(20000) }]]);
  const oProvider = { async *stream({ messages }) {
    aRequests.push(messages);
    if (aRequests.length > 1) { yield { textDelta: 'done' }; return; }
    for (const id of ['first', 'second']) {
      yield { toolCall: { id, type: 'function', function: { name: 'shell', arguments: JSON.stringify({
        command: `printf '%s' '${sFrontmatter}'; printf '${id}'`, timeoutMs: 10000
      }) } } };
    }
  } };
  await executeTurn({ session: oSession, provider: oProvider, task: 'Check both', backend: oBackend, skills, ...oCallbacks });
  const aTools = aRequests[1].filter(o => o.role === 'tool');
  assert.deepEqual(aTools.map(o => o.tool_call_id), ['first', 'second']);
  for (const oTool of aTools) {
    const oResult = parseBounded(oTool.content);
    assert.ok(oResult.stdoutMeta.truncated, oTool.content);
    assert.match(oResult.stdout, new RegExp(oTool.tool_call_id));
    assert.equal(oResult.stdoutMeta.bytes, Buffer.byteLength(sFrontmatter + oTool.tool_call_id));
  }
});

test('older tool and workbench shell results prune to log pointers without changing transcript', async t => {
  const sRoot = await tempDirectory(t);
  const oSession = await createSession(sRoot, sRoot);
  await writeJob(sRoot, '\u0000'.repeat(10000), 'diagnostic', { exitCode: null, timedOut: true });
  const oResult = await savedJobResult(sRoot);
  const sPretty = JSON.stringify(oResult, null, 2);
  await oSession.append([
    { role: 'user', content: 'Run' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'job', function: { name: 'shell' } }] },
    { role: 'tool', tool_call_id: 'job', content: serializeShellResult(oResult) },
    { role: 'user', content: '! command' },
    { role: 'assistant', content: sPretty }
  ]);
  let aWire;
  await executeTurn({ session: oSession, task: 'Check that output', backend: oBackend, ...oCallbacks,
    provider: { async *stream({ messages }) { aWire = messages; yield { textDelta: 'done' }; } } });
  const oWorkbench = aWire.findLast(o => o.role === 'assistant');
  assert.ok(parseBounded(oWorkbench.content).stdoutMeta.truncated);
  const aTranscript = await oSession.read();
  const oPruned = pruneToolOutputs(aTranscript, 0);
  assert.equal(oPruned.prunedCount, 2);
  const aPointers = oPruned.messages.filter(o => o.content?.startsWith('{"outputPruned"'));
  for (const { content } of aPointers) {
    assert.deepEqual(JSON.parse(content), { outputPruned: true, jobDirectory: sRoot, exitCode: null, timedOut: true,
      stdout: 'stdout.txt', stderr: 'stderr.txt' });
  }
  assert.equal(pruneToolOutputs(oPruned.messages, 0, { minPruneChars: 0 }).prunedCount, 0);
  assert.deepEqual(await oSession.read(), aTranscript);
  assert.ok(aTranscript.some(o => o.content === sPretty));
});

test('truncated build failure surfaces a middle stderr diagnostic before unique stdout matches', async t => {
  const sJob = await tempDirectory(t);
  const sDiagnostic = 'src/app.ts(14,3): error TS2322: Type string is not assignable to type number';
  const sColored = `\x1b[31m${sDiagnostic}\x1b[0m`;
  const sErr = 'Compiling module…\n'.repeat(150) + `${sColored}\n${sDiagnostic}\n` + 'Cleaning up build worker\n'.repeat(150);
  await writeJob(sJob, `${sDiagnostic}\nerror: build exited with 1\n`, sErr);
  const oResult = parseBounded(serializeShellResult(await savedJobResult(sJob)));
  assert.ok(oResult.stderrMeta.truncated);
  assert.ok(!oResult.stderr.includes(sDiagnostic), 'the head/tail preview alone hides the error');
  assert.deepEqual(oResult.errorHighlights, [
    { stream: 'stderr', line: 151, text: sDiagnostic },
    { stream: 'stdout', line: 2, text: 'error: build exited with 1' }
  ]);
  assert.equal(oResult.highlightsPartial, false);
  assert.equal(await readFile(path.join(sJob, 'stderr.txt'), 'utf8'), sErr);
});

test('highlight scans report partial coverage and bound diagnostic size', async t => {
  const sJob = await tempDirectory(t);
  await writeJob(sJob, 'fatal: unreachable with this scan budget', 'error: ' + '🦊'.repeat(400) + '\n' + '.\n'.repeat(40000));
  const oResult = parseBounded(serializeShellResult(await savedJobResult(sJob)));
  assert.equal(oResult.highlightsPartial, true);
  assert.equal(oResult.errorHighlights.length, 1);
  const [{ stream, line, text }] = oResult.errorHighlights;
  assert.equal(stream, 'stderr');
  assert.equal(line, 1);
  assert.ok(Buffer.byteLength(text) <= 240);
  assert.match(text, /^error: 🦊+…$/u);
});
