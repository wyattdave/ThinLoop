import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { createSession } from '../core/session.js';
import { eventData } from '../providers/compatible.js';

async function workbench(t, home, provider) {
  const { url, server } = await startWeb({ home, cwd: home, provider, model: 'fixture', port: 0, updateStatus: async () => null });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  async function call(action, fields = {}) {
    const response = await fetch(`${origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${hash.slice(1)}` },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  }
  async function finished(id) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const detail = await call('detail', { id });
      if (!detail.busy) return detail;
      await delay(50);
    }
    assert.fail('Turn did not finish');
  }
  return { call, finished };
}

test('dropped inference retries without Babysit; partial calls are discarded and quota is not retried', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-retry-'));
  let requests = 0;
  const { call, finished } = await workbench(t, home, { async *stream() {
    requests++;
    if (requests === 1) {
      yield { textDelta: 'Partial response' };
      yield { toolCall: { id: 'unconfirmed', function: { name: 'shell', arguments: '{}' } } };
      throw new Error('Responses stream interrupted.');
    }
    if (requests === 3) throw new Error('Provider HTTP 429: quota exceeded');
    yield { textDelta: 'Recovered.' };
  } });
  const { id } = await call('send', { task: 'Start', babysit: false });
  const detail = await finished(id);
  assert.equal(requests, 2);
  assert.equal(detail.messages.filter(m => m.content === 'Start').length, 1);
  assert.equal(detail.messages.at(-1).content, 'Recovered.');
  assert.ok(!detail.messages.some(m => m.tool_calls || m.content === 'Partial response'));
  await call('send', { id, task: 'Next' });
  assert.equal((await finished(id)).status, 'Failed');
  assert.equal(requests, 3);
  assert.deepEqual((await call('state')).drafts, []);
});

test('Stop during reconnect backoff cancels inference and clears the recovery checkpoint', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-stop-retry-'));
  let attempts = 0;
  const { call, finished } = await workbench(t, home, { async *stream() {
    attempts++;
    throw new Error('Responses stream interrupted.');
  } });
  const { id, runId } = await call('send', { task: 'Start' });
  let detail;
  do {
    detail = await call('detail', { id });
    if (detail.live.some(event => event.type === 'recovery')) break;
    assert.ok(detail.busy && attempts <= 1, 'expected the first backoff');
    await delay(10);
  } while (true);
  await call('stop', { id, runId });
  assert.equal((await finished(id)).status, 'Stopped');
  assert.equal(attempts, 1);
  await assert.rejects(access(path.join(home, 'sessions', id, 'active-turn.json')), { code: 'ENOENT' });
});

test('relaunch after process death resumes inference, preserves undo, and never repeats uncertain commands',
  { skip: process.platform !== 'win32' }, async t => {
    const home = await mkdtemp(path.join(tmpdir(), 'thinloop-relaunch-'));
    // Exit from inside the real turn lock; normal finally/cleanup must not run.
    const child = `
      import { createSession } from './core/session.js';
      import { runShell } from './tools/shell.js';
      import path from 'node:path';
      const [home, mode] = process.argv.slice(1);
      const session = await createSession(home, path.join(home, 'sessions'));
      await session.workbenchTurn({ task: 'Check', selection: { provider: 'openai-responses', model: 'fixture' } }, null, async ({ beforeShell }) => {
        await session.append([{role:'user', content:'Check'}]);
        const command = 'echo fixture';
        const batch = [{role:'assistant', content:null, tool_calls:[{id:'job', type:'function', function:{name:'shell', arguments:JSON.stringify({command,timeoutMs:5000})}}]}];
        if (mode === 'uncertain') await beforeShell(command, 'missing-job', batch);
        if (mode === 'finished-job') await runShell({command,timeoutMs:5000}, session, undefined, undefined, (cmd, id) => beforeShell(cmd, id, batch));
        if (mode === 'finished-turn') await session.append([{role:'assistant', content:'Already finished.'}]);
        process.exit(0);
      });`;
    for (const mode of ['inference', 'uncertain', 'finished-job', 'finished-turn']) {
      execFileSync(process.execPath, ['--input-type=module', '-e', child, home, mode], { windowsHide: true });
    }
    let requests = 0;
    const { call, finished } = await workbench(t, home, { async *stream({ messages }) {
      requests++;
      yield { textDelta: messages.at(-1).role === 'tool' ? 'Continued from job result.' : 'Recovered.' };
    } });
    const { chats } = await call('state');
    assert.equal(chats.length, 4);
    const details = await Promise.all(chats.map(chat => finished(chat.id)));
    assert.equal(requests, 2);
    assert.ok(details.every(d => d.messages.filter(m => m.content === 'Check').length === 1));
    const uncertain = details.find(d => d.uncertain);
    assert.equal(uncertain.status, 'Needs input');
    assert.match(uncertain.error, /echo fixture/);
    const job = details.find(d => d.messages.at(-1).content === 'Continued from job result.');
    assert.match(JSON.parse(job.messages.at(-2).content).stdout, /fixture/);
    assert.ok(details.some(d => d.messages.at(-1).content === 'Already finished.'));
    const resumed = details.find(d => d.messages.at(-1).content === 'Recovered.');
    await call('undo', { id: resumed.id });
    assert.equal((await call('detail', { id: resumed.id })).messages.length, 1);
  });

test('a long connection outage survives restart separately from the Babysit credit queue', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-outage-'));
  const session = await createSession(home, path.join(home, 'sessions'));
  const id = path.basename(session.directory);
  const task = { task: 'Original task', selection: { provider: 'openai-responses', model: 'fixture' } };
  await assert.rejects(session.workbenchTurn(task, null, async () => {
    await session.append([{ role: 'user', content: task.task }]);
    throw Object.assign(new Error('Still offline'), { code: 'RETRY_LATER' });
  }), /Still offline/);
  let requests = 0;
  const { call, finished } = await workbench(t, home, { async *stream() {
    requests++;
    yield { textDelta: 'Done.' };
  } });
  const waiting = await call('detail', { id });
  assert.equal(waiting.status, 'Waiting for connection');
  assert.ok(waiting.retryAt > Date.now());
  assert.equal(requests, 0);
  assert.equal(waiting.babysit, false);
  assert.deepEqual((await call('state')).drafts, []);
  await call('send', { id, task: 'Next task', queue: true });
  const done = await finished(id);
  assert.equal(requests, 2);
  assert.deepEqual(done.messages.filter(m => m.role === 'user').map(m => m.content), ['Original task', 'Next task']);
  assert.equal(await session.activeTurn(), null);
});

test('eventData exits promptly when aborted on a stalled stream and steerPreview surfaces pending steer prompts', async t => {
  const controller = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    start(ctrl) { ctrl.enqueue(new TextEncoder().encode('data: hello\n\n')); },
    cancel() { cancelled = true; }
  });
  const seen = [];
  for await (const chunk of eventData(body, () => {}, controller.signal)) {
    seen.push(chunk);
    controller.abort(new Error('sleep timeout'));
  }
  assert.deepEqual(seen, ['hello']);
  assert.equal(cancelled, true);

  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-steer-preview-'));
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let turn = 0;
  const { call, finished } = await workbench(t, home, { async *stream() {
    turn++;
    if (turn === 1) { yield { summaryDelta: 'Thinking' }; started.resolve(); await gate.promise; }
    yield { textDelta: `Turn ${turn}` };
  } });
  t.after(() => gate.resolve());
  const { id } = await call('send', { task: 'First' });
  await started.promise;
  await call('send', { id, task: 'Steer prompt\nsecond line' });
  const busy = await call('detail', { id });
  assert.deepEqual(busy.steerPreview, ['Steer prompt']);
  gate.resolve();
  const done = await finished(id);
  assert.deepEqual(done.steerPreview, []);
});

test('setup is opt-in and first-turn only; message selections and errors stay off the wire', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-instructions-'));
  const requests = [];
  const { call, finished } = await workbench(t, home, { async *stream({ messages }) {
    requests.push(messages);
    if (requests.length === 1) throw new Error('Fixture provider failed');
    yield { textDelta: 'Done.' };
  } });
  const { id } = await call('send', { task: 'start', setup: true, effort: 'high' });
  const first = await finished(id);
  assert.equal(first.messages.at(-1).turnError, 'Fixture provider failed');
  await call('send', { id, task: 'again', setup: true, effort: 'low' });
  const second = await finished(id);
  assert.deepEqual(second.messages.filter(m => m.selection).map(m => m.selection.effort), ['high', 'low']);
  assert.equal(second.messages.at(-3).turnError, 'Fixture provider failed');
  await finished((await call('send', { task: 'ordinary' })).id);
  for (const [index, messages] of requests.entries()) {
    assert.equal(messages[0].role, 'system');
    assert.doesNotMatch(messages[0].content, /## Code standards|## Setup/);
    assert.ok(!messages.some(m => m.selection || m.turnError));
  }
  assert.equal(requests.length, 3);
});
