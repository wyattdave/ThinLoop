import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';

test('web workbench streams, steers the current turn and queues a separate metered turn', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-web-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const aRequests = [];
  const oGate = Promise.withResolvers();
  const oStarted = Promise.withResolvers();
  const provider = { async *stream({ messages, tools }) {
    assert.equal(tools[0].function.name, 'shell');
    aRequests.push(messages.at(-1).content);
    if (aRequests.length === 1) { oStarted.resolve(); await oGate.promise; }
    yield { textDelta: 'Fixture reply.' };
    yield { usage: { prompt_tokens: 2, completion_tokens: 1 } };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: process.cwd(), model: 'fixture' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify(oBody) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  assert.equal((await fetch(`${oUrl.origin}/api`, { method: 'POST' })).status, 403);
  const oOther = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' } });
  assert.equal(oOther.status, 403);
  const oState = await call({ action: 'state' });
  const project = oState.projects[0];
  const oAbort = new AbortController();
  t.after(() => oAbort.abort());
  const oStream = await fetch(`${oUrl.origin}/events`, { headers, signal: oAbort.signal });
  const oReader = oStream.body.getReader();
  await oReader.read();
  const { id } = await call({ action: 'send', project, task: 'start' });
  await oStarted.promise;
  await call({ action: 'send', id, task: 'steer' });
  await call({ action: 'send', id, task: 'queued', queue: true });
  oGate.resolve();
  let oDetail;
  for (let i = 0; i < 200; i++) {
    oDetail = await call({ action: 'detail', id });
    if (!oDetail.busy) break;
    await delay(20);
  }
  assert.deepEqual(aRequests, ['start', 'steer', 'queued']);
  assert.equal(oDetail.messages.at(-1).content, 'Fixture reply.');
  const sMeters = await readFile(path.join(sHome, 'sessions', id, 'meters.jsonl'), 'utf8');
  assert.equal(sMeters.trim().split('\n').length, 2);
  assert.match(new TextDecoder().decode((await oReader.read()).value), /data:/);
  await oReader.cancel();
  const aFiles = await call({ action: 'files', project });
  assert.ok(aFiles.some(o => o.name === 'cli.js'));
});

test('folder selection remembers projects without trusting them; accounts are always available', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-projects-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'Workspace α & beta');
  await mkdir(sProject);
  const aChoices = [null, sProject];
  const { server, url } = await startWeb({ port: 0, home: sHome, pickFolder: async () => aChoices.shift() });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  async function call(action, oFields = {}) {
    const r = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action, ...oFields }) });
    assert.equal(r.status, 200);
    return r.json();
  }
  const oState = await call('state');
  assert.deepEqual(oState.providers.map(o => o.id), ['openai-responses', 'copilot', 'opencode-go']);
  assert.equal(oState.codexLoginSaved, false);
  assert.equal(oState.opencodeGoConnected, false);
  assert.deepEqual(await call('choose-folder'), { project: null });
  assert.deepEqual((await call('state')).projects, oState.projects);
  const oChoice = await call('choose-folder');
  assert.equal(path.relative(oChoice.project, sProject), '');
  assert.ok((await call('state')).projects.includes(oChoice.project));
  assert.deepEqual(await call('files', oChoice), []);
  const oConfig = JSON.parse(await readFile(path.join(sHome, 'config.json')));
  assert.deepEqual(oConfig.projects, [oChoice.project]);
  assert.deepEqual(oConfig.trustedFolders, []);
});
