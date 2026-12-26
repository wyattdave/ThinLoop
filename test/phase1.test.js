import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compatibleProvider } from '../providers/compatible.js';
import { createSession } from '../core/session.js';
import { runTurn } from '../core/loop.js';
import { runShell } from '../tools/shell.js';
import { resolveShell } from '../tools/shell-backend.js';

test('Git Bash override, quoted PowerShell heredoc, and native fallback', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "thinloop shell's test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = { directory: root, workspace: root };
  const bash = await resolveShell();
  assert.equal(bash.kind, 'bash');
  assert.deepEqual(await resolveShell({ gitBashPath: bash.executable }, {}), bash);
  await assert.rejects(resolveShell({ gitBashPath: path.join(root, 'missing.exe') }), /gitBashPath/);
  const legacyDir = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const modernDir = path.join(process.env.ProgramFiles, 'PowerShell', '7');
  const fallback = await resolveShell({}, { PATH: [modernDir, legacyDir].join(path.delimiter) });
  assert.equal(fallback.kind, 'powershell');
  const result = await runShell({ command: "ps=$(command -v pwsh.exe || command -v powershell.exe)\n\"$ps\" -NoProfile -Command - <<'EOF'\nWrite-Output ('native:' + (2 + 2))\nEOF", timeoutMs: 20000 }, session, bash);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /native:4/);
  const native = await runShell({ command: "Write-Output 'héllo'; exit 9", timeoutMs: 20000 }, session, fallback);
  assert.equal(native.stdout.trim(), 'héllo');
  assert.equal(native.exitCode, 9);
});

test('Windows streaming tool round trip, transcript edits, usage and detached timeout', {
  skip: process.platform !== 'win32', timeout: 90000
}, async oTest => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-test-'));
  oTest.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sRoot, sRoot);
  const aRequests = [];
  const oServer = createServer(async (oReq, oRes) => {
    let sBody = '';
    for await (const oChunk of oReq) sBody += oChunk;
    aRequests.push(JSON.parse(sBody));
    oRes.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function send(oPayload) { oRes.write(`data: ${JSON.stringify(oPayload)}\r\n\r\n`); }
    function delta(oDelta, sFinish = null) {
      send({ choices: [{ delta: oDelta, finish_reason: sFinish }] });
    }
    if (aRequests.length === 1) {
      const sArgs = JSON.stringify({
        command: "printf '%s\\n' 'héllo'; printf diagnostic >&2; exit 7", timeoutMs: 45000
      });
      delta({ tool_calls: [{ index: 0, id: 'job-one', function: { name: 'shell', arguments: sArgs.slice(0, 8) } }] });
      await oSession.append([{ role: 'user', content: 'edit during inference' }]);
      delta({ tool_calls: [{ index: 0, function: { arguments: sArgs.slice(8) } }] }, 'tool_calls');
    } else delta({ content: 'Finished.' }, 'stop');
    send({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    oRes.end('data: [DONE]\r\n\r\n');
  });
  oServer.listen(0, '127.0.0.1');
  await once(oServer, 'listening');
  oTest.after(() => new Promise(resolve => oServer.close(resolve)));
  const oProvider = compatibleProvider({
    apiBase: `http://127.0.0.1:${oServer.address().port}/v1`, model: 'fixture', apiKeyEnv: 'THINLOOP_FIXTURE_KEY'
  });
  await runTurn({
    session: oSession, provider: oProvider, task: 'Check output', prices: { input: 1, output: 2 },
    onText() {}, onTool() {}, onMeter() {}
  });
  assert.equal(aRequests.length, 2);
  for (const oRequest of aRequests) assert.deepEqual(oRequest.tools.map(oTool => oTool.function.name), ['shell']);
  assert.ok(aRequests[1].messages.some(oMessage => oMessage.content === 'edit during inference'));
  const oResult = JSON.parse(aRequests[1].messages.at(-1).content);
  assert.equal(oResult.timedOut, false, JSON.stringify(oResult));
  assert.equal(oResult.stdout.trim(), 'héllo');
  assert.equal(oResult.stderr.trim(), 'diagnostic');
  assert.equal(oResult.exitCode, 7);
  assert.equal((await oSession.read()).at(-1).content, 'Finished.');
  const oMeter = JSON.parse(await readFile(path.join(oSession.directory, 'meters.jsonl'), 'utf8'));
  assert.equal(oMeter.inputTokens, 40);
  assert.equal(oMeter.outputTokens, 10);
  assert.equal(oMeter.estimatedUsd, 0.00006);
  const oJob = await runShell({ command: 'sleep 60', background: true, timeoutMs: 500 }, oSession);
  const sStatus = path.join(oJob.jobDirectory, 'status.json');
  for (let iAttempt = 0; iAttempt < 100; iAttempt++) {
    try {
      assert.equal(JSON.parse(await readFile(sStatus, 'utf8')).timedOut, true);
      return;
    } catch (oError) {
      if (oError.code !== 'ENOENT') throw oError;
      await delay(100);
    }
  }
  assert.fail('Detached job did not report its timeout');
});

test('ephemeral skill instructions stay pinned to the turn user message across tool iterations and never enter the transcript', async oTest => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-ephemeral-'));
  oTest.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sRoot, sRoot);
  const aSeen = [];
  let oMeter = null;
  const provider = { async *stream({ messages }) {
    aSeen.push(messages);
    if (aSeen.length === 1) {
      yield { toolCall: { type: 'function', id: 'ephem-1', function: { name: 'shell', arguments: JSON.stringify({ command: 'echo ok', timeoutMs: 10000 }) } } };
      yield { usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 60 } };
    } else {
      yield { textDelta: 'done' };
      yield { usage: { prompt_tokens: 150, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 120 } } };
    }
  } };
  const sEphemeral = 'C:\\skills\\deploy-setup\\SKILL.md\nEPHEMERAL ONE-SHOT BODY';
  await runTurn({ session: oSession, provider, task: '/deploy-setup check the deploy tools',
    ephemeral: sEphemeral, onText() {}, onTool() {}, onMeter(m) { oMeter = m; } });
  assert.equal(aSeen.length, 2);
  const oFirstUser = aSeen[0].find(oMessage => oMessage.role === 'user');
  const oSecondUser = aSeen[1].find(oMessage => oMessage.role === 'user');
  const oSecondLast = aSeen[1].at(-1);
  assert.match(oFirstUser.content, /\/deploy-setup check the deploy tools/);
  assert.match(oFirstUser.content, /EPHEMERAL ONE-SHOT BODY/);
  assert.equal(oSecondUser.content, oFirstUser.content, 'ephemeral body must stay pinned to the user message for prefix caching');
  assert.equal(oSecondLast.role, 'tool');
  assert.ok(!String(oSecondLast.content ?? '').includes('EPHEMERAL ONE-SHOT BODY'), 'ephemeral body must not move onto tool results');
  assert.equal(oMeter.inputTokens, 250);
  assert.equal(oMeter.outputTokens, 30);
  assert.equal(oMeter.cachedInputTokens, 180);
  const aTranscript = await oSession.read();
  assert.ok(aTranscript.every(oMessage => !String(oMessage.content ?? '').includes('EPHEMERAL ONE-SHOT BODY')),
    'the one-shot body must not persist in the conversation');
  assert.match(aTranscript.find(oMessage => oMessage.role === 'user').content, /\/deploy-setup check the deploy tools/);
});

test('system prompt adapts PowerShell executable to the detected shell backend', async oTest => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-ps-prompt-'));
  oTest.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sRoot, sRoot);
  const aPrompts = [];
  const oProvider = {
    async *stream({ messages }) {
      aPrompts.push(messages[0].content);
      yield { type: 'text', text: 'ok' };
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 };
    }
  };
  const noop = () => {};
  await runTurn({ session: oSession, provider: oProvider, task: 'hi', backend: { kind: 'bash', executable: 'bash.exe', powershell: 'powershell.exe' }, onText: noop, onTool: noop, onResult: noop, onMeter: noop });
  await runTurn({ session: oSession, provider: oProvider, task: 'hi again', backend: { kind: 'bash', executable: 'bash.exe', powershell: 'pwsh.exe' }, onText: noop, onTool: noop, onResult: noop, onMeter: noop });
  assert.match(aPrompts[0], /use `powershell\.exe -NoProfile -Command - <<'EOF'` with a closing EOF on its own line\./);
  assert.doesNotMatch(aPrompts[0], /pwsh\.exe/);
  assert.match(aPrompts[1], /use `pwsh\.exe -NoProfile -Command - <<'EOF'` with a closing EOF on its own line\./);
});
