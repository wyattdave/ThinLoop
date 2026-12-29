import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { AWAKE_MODES, awakeController, awakeSupported } from '../web/awake.js';

function fakeAwakeController() {
  const aCalls = [];
  return { calls: aCalls, ...awakeController({
    spawnAwake: () => {
      aCalls.push('spawn');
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

test('keep-awake requests system idle prevention only, and ignores exits from an old helper', () => {
  const children = [];
  const awake = awakeController({ spawnAwake: script => {
    assert.match(script, /SetThreadExecutionState\(2147483649\)/); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    const child = new EventEmitter();
    child.kill = () => {};
    children.push(child);
    return child;
  } });
  awake.setAwake(true);
  awake.setAwake(false);
  awake.setAwake(true);
  children[0].emit('exit');
  assert.equal(awake.isAwake(), true);
  children[1].emit('exit');
  assert.equal(awake.isAwake(), false);
});

test('awake mode setting persists, validates, and drives keep-awake with conversation activity', async t => {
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

  // The choice persists in config.json.
  await call('awake-mode', { mode: 'active' });
  const oConfig = JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8'));
  assert.equal(oConfig.awakeMode, 'active');
  assert.deepEqual(AWAKE_MODES, ['normal', 'active', 'open']);
});

async function untilIdle(call, id) {
  for (let i = 0; i < 100; i++) {
    const chat = await call('detail', { id });
    if (!chat.busy) return chat;
    await delay(50);
  }
  assert.fail('Timed out waiting for the conversation to go idle');
}
