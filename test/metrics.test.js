import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSession } from '../core/session.js';
import { startWeb } from '../web/server.js';

async function recordChanges(session, job, time, statuses) {
  const directory = path.join(session.directory, 'jobs', job);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'changes.json'), JSON.stringify({ time,
    changes: statuses.map((status, index) => ({ file: `file-${index}`, status, patch: 'Never returned by the API' })) }));
}

test('usage metrics preserve turn attribution across model switches and keep legacy data unattributed', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-metrics-'));
  const sessions = path.join(home, 'sessions');
  const project = path.join(home, 'project');
  await mkdir(project);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: '@example/workbench' }));
  const mixed = await createSession(project, sessions);
  const legacy = await createSession(home, sessions);
  await createSession(project, sessions); // An empty thread is not usage.
  await mixed.recordTurn({ provider: 'copilot', model: 'first', startedAt: 100, finishedAt: 300, inputTokens: 20, outputTokens: 5, elapsedMs: 200 });
  await mixed.recordTurn({ provider: 'openai-responses', model: 'second', startedAt: 110, executionStartedAt: 310, finishedAt: 430, elapsedMs: 120 });
  await mixed.recordMeter({ inputTokens: 20, outputTokens: 5, elapsedMs: 200 }); // No double counting.
  await legacy.recordMeter({ inputTokens: 10, outputTokens: 8, elapsedMs: 45 });
  await recordChanges(mixed, 'first', 250, ['Added', 'Modified']);
  await recordChanges(mixed, 'second', 420, ['Deleted', 'Modified']);
  await recordChanges(legacy, 'older', 90, ['Added']);
  const app = await startWeb({ home, cwd: project, port: 0, updateStatus: async () => null });
  t.after(async () => {
    await app.shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const url = new URL(app.url);
  const response = await fetch(new URL('/api', url), { method: 'POST', headers: {
    Authorization: `Bearer ${url.hash.slice(1)}`, 'Content-Type': 'application/json'
  }, body: JSON.stringify({ action: 'usage-metrics' }) });
  assert.equal(response.status, 200);
  const { rows, projectNames } = await response.json();
  assert.deepEqual(projectNames, { [project]: '@example/workbench' });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find(row => row.model === 'first'), {
    conversation: path.basename(mixed.directory), project, provider: 'copilot', model: 'first', turns: 1,
    inputTokens: 20, outputTokens: 5, elapsedMs: 200, created: 1, edited: 1, deleted: 0
  });
  const second = rows.find(row => row.model === 'second');
  assert.equal(second.conversation, path.basename(mixed.directory));
  assert.equal(second.inputTokens, null);
  assert.equal(second.created, 0);
  assert.equal(second.edited, 1);
  assert.equal(second.deleted, 1);
  assert.deepEqual(rows.find(row => row.provider === null), {
    conversation: path.basename(legacy.directory), project: home, provider: null, model: null, turns: 1,
    inputTokens: 10, outputTokens: 8, elapsedMs: 45, created: 1, edited: 0, deleted: 0
  });
});

test('findProjectName reads PWA manifests and <link rel="manifest"> when package.json is absent', async t => {
  const { findProjectName } = await import('../web/workspace.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'thinloop-pwa-name-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const pwaRoot = path.join(root, 'pwa-root');
  await mkdir(pwaRoot);
  await writeFile(path.join(pwaRoot, 'manifest.webmanifest'), JSON.stringify({ name: 'InkScape', short_name: 'Ink' }));
  assert.equal(await findProjectName(pwaRoot), 'InkScape');

  const pwaShort = path.join(root, 'pwa-short');
  await mkdir(pwaShort);
  await writeFile(path.join(pwaShort, 'manifest.json'), JSON.stringify({ short_name: 'PP:UNDOC' }));
  assert.equal(await findProjectName(pwaShort), 'PP:UNDOC');

  const pwaLinked = path.join(root, 'pwa-linked');
  await mkdir(path.join(pwaLinked, 'app'), { recursive: true });
  await writeFile(path.join(pwaLinked, 'index.html'), '<html><head><link rel="manifest" href="app/app.webmanifest"></head></html>');
  await writeFile(path.join(pwaLinked, 'app', 'app.webmanifest'), JSON.stringify({ name: 'Linked App' }));
  assert.equal(await findProjectName(pwaLinked), 'Linked App');

  // package.json still takes precedence when both exist.
  await writeFile(path.join(pwaRoot, 'package.json'), JSON.stringify({ name: 'pkg-wins' }));
  assert.equal(await findProjectName(pwaRoot), 'pkg-wins');
});
