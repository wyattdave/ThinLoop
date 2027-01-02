import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { AWAKE_MODES, awakeController, awakeSupported } from '../web/awake.js';

function fakeAwakeController() {
  const aCalls = [];
  const scripts = [];
  return { calls: aCalls, scripts, ...awakeController({
    spawnAwake: script => {
      aCalls.push('spawn');
      scripts.push(script);
      const oFake = { on: () => {}, kill: () => aCalls.push('kill'), unref: () => {} };
      return oFake;
    }
  }) };
}

test('awake controller spawns and stops a single helper process', () => {
  const oAwake = fakeAwakeController();
  assert.equal(oAwake.isAwake(), false);
  oAwake.setAwake(true);
  assert.equal(oAwake.isAwake(), true);
  oAwake.setAwake(true); // idempotent while already awake
  oAwake.setAwake(false);
  assert.equal(oAwake.isAwake(), false);
  oAwake.setAwake(false); // idempotent while already asleep
  assert.deepEqual(oAwake.calls, ['spawn', 'kill']);
});

test('awake controller clears a dead helper so the next request can spawn one', () => {
  let oCurrent = null;
  const oAwake = awakeController({
    spawnAwake: () => {
      const oFake = { exitHandler: null, on(sEvent, fn) { if (sEvent === 'exit') this.exitHandler = fn; }, kill() {}, unref() {} };
      oCurrent = oFake;
      return oFake;
    }
  });
  oAwake.setAwake(true);
  assert.equal(oAwake.isAwake(), true);
  oCurrent.exitHandler(); // helper process died unexpectedly
  assert.equal(oAwake.isAwake(), false);
  oAwake.setAwake(true);
  assert.equal(oAwake.isAwake(), true);
});

test('Windows awake helper requests system idle prevention only while plugged in', () => {
  const awake = fakeAwakeController();
  awake.setAwake(true);
  assert.match(awake.scripts[0], /GetSystemPowerStatus\(out status\) && status\.ACLineStatus == 1/);
  assert.match(awake.scripts[0], /Continuous \| \(pluggedIn \? SystemRequired : 0u\)/);
  assert.match(awake.scripts[0], /SystemRequired = 0x00000001/);
  assert.match(awake.scripts[0], /finally \{\s*if \(holding\) SetThreadExecutionState\(Continuous\);/);
});

test('awake mode setting persists, validates, and drives keep-awake with conversation activity and schedules', { timeout: 12_000 }, async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-awake-'));
  t.after(() => rm(sTemp, { recursive: true, force: true, maxRetries: 5 }));
  const sHome = path.join(sTemp, 'home');
  const sProject = path.join(sTemp, 'project');
  await mkdir(sProject, { recursive: true });

  const aStates = [];
  let entered, finish;
  const prepareTurn = () => new Promise(resolve => { entered = resolve; });
  const provider = { async *stream() {
    await new Promise(resolve => {
      finish = resolve;
      entered();
    });
    yield { textDelta: 'done' };
  } };
  const oAwake = fakeAwakeController();

  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, model: 'fixture', provider,
    updateStatus: async () => null, makeAwakeController: () => oAwake });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  async function call(action, oFields = {}, iStatus = 200) {
    const oRes = await fetch(`${oUrl.origin}/api`, { method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...oFields }) });
    const oData = await oRes.json();
    assert.equal(oRes.status, iStatus, JSON.stringify(oData));
    return oData;
  }

  // Default mode: never awake, even while a turn is streaming.
  const oState = await call('state');
  assert.equal(oState.awakeMode, 'normal');
  assert.deepEqual(oState.awakeSupported, awakeSupported());
  const firstStream = prepareTurn();
  const { id } = await call('send', { task: 'first' });
  await firstStream;
  finish();
  assert.equal(oAwake.isAwake(), false, 'normal mode must not keep the computer awake');
  await untilIdle(call, id);

  // Invalid modes are rejected.
  await call('awake-mode', { mode: 'always' }, 400);
  assert.equal((await call('state')).awakeMode, 'normal');

  // Active mode: awake while a conversation is running, released when idle.
  assert.equal((await call('awake-mode', { mode: 'active' })).awakeMode, 'active');
  assert.equal(oAwake.isAwake(), false, 'active mode stays asleep when no conversation is running');
  const secondStream = prepareTurn();
  const oTurn = await call('send', { task: 'second' });
  await secondStream;
  finish();
  assert.equal(oAwake.isAwake(), true, 'active mode keeps the computer awake while a turn is streaming');
  await untilIdle(call, oTurn.id);
  assert.equal(oAwake.isAwake(), false, 'awake is released once the conversation goes idle');

  // Open mode: awake with no conversation running.
  assert.equal((await call('awake-mode', { mode: 'open' })).awakeMode, 'open');
  assert.equal(oAwake.isAwake(), true, 'open mode keeps the computer awake while the server runs');

  // Back to normal releases it again.
  await call('awake-mode', { mode: 'normal' });
  assert.equal(oAwake.isAwake(), false);

  // Scheduled mode ignores manual turns and unscheduled drafts.
  assert.equal((await call('awake-mode', { mode: 'scheduled' })).awakeMode, 'scheduled');
  const manualStream = prepareTurn();
  await call('send', { id, task: 'manual turn' });
  await manualStream;
  assert.equal(oAwake.isAwake(), false);
  finish();
  await untilIdle(call, id);
  await call('draft', { task: 'not scheduled' });
  assert.equal(oAwake.isAwake(), false);

  // A pending schedule acquires the request, and cancellation releases it.
  const pendingDraft = await call('draft', { task: 'cancel me', runAt: Date.now() + 60_000 });
  assert.equal(oAwake.isAwake(), true);
  await call('discard-draft', { key: pendingDraft.key });
  assert.equal(oAwake.isAwake(), false);

  // Keep the same helper from scheduling through execution, then release it.
  const scheduledStream = prepareTurn();
  const callCount = oAwake.calls.length;
  await call('draft', { id, task: 'scheduled turn', runAt: Date.now() + 150 });
  assert.equal(oAwake.isAwake(), true);
  await scheduledStream;
  assert.equal(oAwake.isAwake(), true);
  assert.deepEqual(oAwake.calls.slice(callCount), ['spawn']);
  finish();
  await untilIdle(call, id);
  assert.deepEqual(oAwake.calls.slice(callCount), ['spawn', 'kill']);

  const oConfig = JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8'));
  assert.equal(oConfig.awakeMode, 'scheduled');
  assert.deepEqual(AWAKE_MODES, ['normal', 'active', 'scheduled', 'open']);
});

async function untilIdle(call, id) {
  for (let i = 0; i < 100; i++) {
    const chat = await call('detail', { id });
    if (!chat.busy) return chat;
    await delay(50);
  }
  assert.fail('Timed out waiting for the conversation to go idle');
}
