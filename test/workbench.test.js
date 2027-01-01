import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { usageWindows } from '../providers/usage.js';
import { execFileSync } from 'node:child_process';
import { workspaceAction } from '../web/workspace.js';

test('source control stages a literal filename and switches existing local branches', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'thinloop-source-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true });
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const file = '[draft] notes.md';
  await writeFile(path.join(cwd, file), 'notes');
  const call = (action, fields = {}) => workspaceAction(cwd, { action, ...fields });
  assert.deepEqual((await call('source-control')).files, [{ status: '??', file }]);
  await call('stage-file', { file });
  assert.deepEqual((await call('source-control')).files, [{ status: 'A ', file }]);
  await call('commit', { message: 'Add notes\n\nTest multiline message' });
  git('branch', 'review');
  await call('branch', { branch: 'review' });
  assert.equal((await call('source-control')).current, 'review');
  await assert.rejects(call('branch', { branch: 'unknown' }), /local branch/);
});

test('main sync pushes and fast-forwards only main, rejecting divergent or wrong branches', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'thinloop-main-sync-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const origin = path.join(root, 'origin.git');
  const local = path.join(root, 'local');
  const contributor = path.join(root, 'contributor');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'init', '-b', 'main', local);
  const commit = (cwd, message) => git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', message);
  const call = action => workspaceAction(local, { action });
  commit(local, 'Initial commit');
  await assert.rejects(call('push-main'), /remote named origin/);
  git(local, 'remote', 'add', 'origin', origin);
  assert.equal((await call('source-control')).hasOrigin, true);
  assert.deepEqual(await call('main-sync-status'), { ahead: 1, behind: 0, remoteMissing: true });
  await call('push-main');
  assert.deepEqual(await call('main-sync-status'), { ahead: 0, behind: 0 });
  commit(local, 'Local change to publish');
  assert.deepEqual(await call('main-sync-status'), { ahead: 1, behind: 0 });
  await call('push-main');
  assert.equal(git(origin, 'rev-parse', 'main'), git(local, 'rev-parse', 'main'));
  git(root, 'clone', origin, contributor);
  commit(contributor, 'Remote change');
  git(contributor, 'push', 'origin', 'main');
  assert.deepEqual(await call('main-sync-status'), { ahead: 0, behind: 1 });
  await call('pull-main');
  assert.equal(git(local, 'rev-parse', 'main'), git(contributor, 'rev-parse', 'main'));
  git(local, 'switch', '-c', 'feature');
  await assert.rejects(call('main-sync-status'), /Switch to local main/);
  await assert.rejects(call('pull-main'), /Switch to local main/);
  await assert.rejects(call('push-main'), /Switch to local main/);
  git(local, 'switch', 'main');
  commit(local, 'Local change');
  const localHead = git(local, 'rev-parse', 'main');
  commit(contributor, 'Another remote change');
  git(contributor, 'push', 'origin', 'main');
  assert.deepEqual(await call('main-sync-status'), { ahead: 1, behind: 1 });
  await assert.rejects(call('pull-main'), /fast-forward/i);
  await assert.rejects(call('push-main'), /rejected/i);
  assert.equal(git(local, 'rev-parse', 'main'), localHead);
  assert.equal(git(origin, 'rev-parse', 'main'), git(contributor, 'rev-parse', 'main'));
});

test('open in editor and open folder validate the chosen path', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'thinloop-open-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = path.join(temp, 'project');
  const outside = path.join(temp, 'outside');
  await mkdir(cwd, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(cwd, 'notes.txt'), 'notes');
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  const call = (action, fields = {}) => workspaceAction(cwd, { action, ...fields });
  await assert.rejects(call('open-folder', { file: path.join(outside, 'secret.txt') }), /outside this project/);
  await assert.rejects(call('editor', { file: '.' }), /Choose a file first/);
});

test('allowance formats distinguish zero, unknown and reset times', () => {
  assert.deepEqual(usageWindows('openai-responses', { rate_limit: { primary_window: { used_percent: 100, reset_at: 1790000000 } } }),
    [{ label: '5 hour', remaining: 0, reset: 1790000000000 }]);
  const aCodex = usageWindows('openai-responses', { rate_limit: { primary_window: { used_percent: 10 },
    secondary_window: { used_percent: 77, reset_after_seconds: 3600 } } });
  assert.deepEqual(aCodex.map(w => w.label), ['5 hour', 'Weekly']);
  assert.deepEqual(aCodex.map(w => w.remaining), [90, 23]);
  assert.equal(usageWindows('opencode-go', { usage: { weekly: { percent: 20 } } })[0].remaining, 80);
  const windows = usageWindows('copilot', { quota_snapshots: { chat: {}, premium_interactions: { entitlement: 50, remaining: 5 } } });
  assert.deepEqual(windows.map(w => w.label), ['Coding', 'chat']);
  assert.deepEqual(windows.map(w => w.remaining), [10, null]);
});

test('scheduled draft survives restart and resumes the same transcript once after credits reset', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-schedule-'));
  let calls = 0;
  let exhausted = true;
  const options = { home, cwd: home, port: 0, model: 'fixture', creditPollIntervalMs: 100,
    usage: async () => [{ id: 'openai-responses', windows: [{ remaining: exhausted ? 0 : 100, reset: Date.now() + 500 }] }],
    provider: { async *stream({ messages }) {
      calls++;
      if (calls === 1) throw new Error('HTTP 429 quota exceeded');
      assert.match(messages.at(-1).content, /fixture file contents/);
      yield { textDelta: 'Done.' };
    } } };
  let service = await startWeb(options);
  async function close() {
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
  }
  t.after(async () => { await close(); await rm(home, { recursive: true, force: true }); });
  async function call(action, fields = {}) {
    const url = new URL(service.url);
    const response = await fetch(`${url.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  async function until(predicate) {
    for (let i = 0; i < 100; i++) {
      const state = await call('state');
      if (predicate(state)) return state;
      await delay(100);
    }
    assert.fail('Timed out waiting for scheduled state');
  }
  await writeFile(path.join(home, 'note.txt'), 'fixture file contents');
  await call('draft', { task: 'Read @note.txt', runAt: Date.now() + 500, babysit: true, effort: 'low' });
  await close();
  service = await startWeb(options);
  const waiting = await until(s => s.drafts.some(d => d.waiting));
  assert.equal(waiting.drafts[0].effort, 'low');
  assert.equal(waiting.chats.length, 1);
  const original = { provider: 'openai-responses', model: 'fixture', effort: 'low' };
  assert.deepEqual(waiting.chats[0].selection, original);
  await delay(2100);
  assert.equal(calls, 1);
  exhausted = false;
  const done = await until(s => !s.drafts.length && !s.chats[0]?.busy);
  assert.equal(done.chats[0].status, 'Completed');
  assert.equal(calls, 2);
  const chat = await call('detail', { id: done.chats[0].id });
  assert.equal(chat.messages.filter(m => m.role === 'user' && !m.content.startsWith('Skills:\n')).length, 1);
  assert.equal(chat.messages.at(-1).content, 'Done.');
  const next = { provider: 'opencode-go', model: 'glm-4.7', effort: 'high' };
  await call('selection', { id: chat.id, ...next });
  await close();
  service = await startWeb(options);
  assert.deepEqual((await call('detail', { id: chat.id })).selection, next);
});

test('source control detects merge conflicts, lists unfetched PRs from remote, and fetches PR refs', async t => {
  const sTemp = await mkdtemp(path.join(tmpdir(), 'thinloop-pr-'));
  t.after(() => rm(sTemp, { recursive: true, force: true }));
  const sOrigin = path.join(sTemp, 'origin.git');
  const sOther = path.join(sTemp, 'other');
  const sLocal = path.join(sTemp, 'local');
  const git = (sCwd, ...aArgs) => execFileSync('git', aArgs, { cwd: sCwd, windowsHide: true });

  await mkdir(sOrigin, { recursive: true });
  git(sOrigin, 'init', '--bare', '--quiet', '-b', 'main');

  git(sTemp, 'clone', '--quiet', sOrigin, sOther);
  git(sOther, 'config', 'user.name', 'Author');
  git(sOther, 'config', 'user.email', 'author@example.invalid');
  await writeFile(path.join(sOther, 'app.txt'), 'line1\nshared\n');
  git(sOther, 'add', 'app.txt');
  git(sOther, 'commit', '--quiet', '-m', 'Initial commit');
  git(sOther, 'push', '--quiet', '-u', 'origin', 'main');

  git(sTemp, 'clone', '--quiet', sOrigin, sLocal);
  git(sLocal, 'config', 'user.name', 'Local');
  git(sLocal, 'config', 'user.email', 'local@example.invalid');

  // Create a remote PR ref (refs/pull/42/head) on origin that local has not fetched yet.
  git(sOther, 'checkout', '--quiet', '-b', 'feature-pr');
  await writeFile(path.join(sOther, 'app.txt'), 'line1\nfrom-pr\n');
  git(sOther, 'add', 'app.txt');
  git(sOther, 'commit', '--quiet', '-m', 'PR change');
  git(sOther, 'push', '--quiet', 'origin', 'HEAD:refs/pull/42/head');

  const call = (action, oFields = {}) => workspaceAction(sLocal, { action, ...oFields });
  const oBefore = await call('pull-requests');
  assert.equal(oBefore.available, true);
  assert.equal(oBefore.unfetchedCount, 1);
  assert.equal(oBefore.pulls[0].number, 42);
  assert.equal(oBefore.pulls[0].fetched, false);

  // Fetch PR #42 and verify it is now marked fetched.
  const oFetched = await call('fetch-pr', { number: 42 });
  assert.deepEqual(oFetched.fetched, [42]);
  const oAfter = await call('pull-requests');
  assert.equal(oAfter.unfetchedCount, 0);
  assert.equal(oAfter.pulls[0].fetched, true);

  // Make a conflicting local commit and merge the fetched PR ref to produce a merge conflict.
  await writeFile(path.join(sLocal, 'app.txt'), 'line1\nfrom-local\n');
  git(sLocal, 'add', 'app.txt');
  git(sLocal, 'commit', '--quiet', '-m', 'Local change');
  assert.throws(() => git(sLocal, 'merge', 'refs/remotes/origin/pr/42'));

  const oStatus = await call('source-control');
  assert.deepEqual(oStatus.conflicts, ['app.txt']);
});

test('Babysit polls past unavailable or exhausted usage, resumes before the predicted reset, then drains queued prompts', { timeout: 20_000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-queue-wait-'));
  let calls = 0;
  let remaining;
  let usageChecks = 0;
  const seen = [];
  const options = { home, cwd: home, port: 0, model: 'fixture',
    creditPollIntervalMs: 100,
    usage: async fresh => {
      if (fresh) usageChecks++;
      return [{ id: 'openai-responses', windows: remaining == null ? [] : [{ remaining, reset: Date.now() + 86_400_000 }] }];
    },
    provider: { async *stream({ messages }) {
      calls++;
      const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
      seen.push(lastUser);
      if (calls === 1) throw new Error('HTTP 429 quota exceeded');
      yield { textDelta: `Reply ${calls}` };
    } } };
  const service = await startWeb(options);
  t.after(async () => {
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  async function call(action, fields = {}) {
    const url = new URL(service.url);
    const response = await fetch(`${url.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }

  // 1) Queueing while waiting for credits keeps Waiting for credits active and runs queued prompt after resume.
  const started = await call('send', { task: 'Initial prompt', babysit: true });
  for (let i = 0; i < 40; i++) {
    const det = await call('detail', { id: started.id });
    if (det.status === 'Waiting for credits') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const queued = await call('send', { id: started.id, task: 'Queued after credits', queue: true });
  assert.equal(queued.status, 'Waiting for credits');
  assert.equal(queued.queued, 1);
  assert.equal(queued.lastResponseAt, null);
  assert.equal(calls, 1, 'queueing while waiting for credits must not start drain early');

  while (usageChecks < 1) await delay(50);
  assert.equal(calls, 1, 'unavailable usage must not restart the turn');
  remaining = 0;
  while (usageChecks < 2) await delay(50);
  assert.equal(calls, 1, 'exhausted credits must not restart the turn');
  remaining = 100;
  for (let i = 0; i < 60; i++) {
    const det = await call('detail', { id: started.id });
    if (!det.busy && det.status === 'Completed' && calls >= 3) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(calls, 3);
  assert.match(seen[1], /Initial prompt/);
  assert.match(seen[2], /Queued after credits/);
  assert.ok((await call('detail', { id: started.id })).lastResponseAt >= started.created);

  // 2) Queueing follow-up prompts onto a draft/scheduled draft dispatches them in order when the draft runs.
  const draft = await call('draft', { task: 'Draft first step', runAt: Date.now() + 60_000 });
  const withQueue = await call('draft-queue', { key: draft.key, task: 'Draft second step' });
  assert.equal(withQueue.queued, 1);
  assert.equal(withQueue.queuePreview[0].text, 'Draft second step');
  // Dropping and re-adding works via queue-drop with draftKey.
  const dropped = await call('queue-drop', { draftKey: draft.key, queueId: withQueue.queuePreview[0].id });
  assert.equal(dropped.prompt, 'Draft second step');
  await call('draft-queue', { key: draft.key, task: 'Draft second step final' });
  const sentDraft = await call('send', { key: draft.key, task: 'Draft first step' });
  for (let i = 0; i < 60; i++) {
    const det = await call('detail', { id: sentDraft.id });
    if (!det.busy && det.status === 'Completed' && calls >= 5) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(calls, 5);
  assert.match(seen[3], /Draft first step/);
  assert.match(seen[4], /Draft second step final/);
});
