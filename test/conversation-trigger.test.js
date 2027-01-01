import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';

const deferred = () => Promise.withResolvers();

test('start-after waits for the source queue, dispatches once, and can reference the finished transcript', { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-trigger-'));
  const first = deferred();
  const followUp = deferred();
  const seen = [];
  const { url, shutdown } = await startWeb({ home, cwd: home, port: 0, model: 'fixture', updateStatus: async () => null,
    notify: async () => {}, usage: async () => [], provider: { async *stream({ messages }) {
      const prompt = messages.at(-1).content;
      seen.push(prompt);
      if (prompt === 'Source prompt') await first.promise;
      if (prompt === 'Source follow-up') await followUp.promise;
      yield { textDelta: prompt === 'Source follow-up' ? 'Final source response.' : 'Done.' };
    } } });
  t.after(async () => {
    first.resolve(); followUp.resolve();
    await shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const endpoint = new URL(url);
  async function call(action, fields = {}, status = 200) {
    const response = await fetch(`${endpoint.origin}/api`, { method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.hash.slice(1)}` },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function until(predicate) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const state = await call('state');
      if (predicate(state)) return state;
      await delay(50);
    }
    assert.fail('Timed out waiting for a conversation trigger');
  }
  const source = await call('send', { task: 'Source prompt' });
  await call('send', { id: source.id, task: 'Source follow-up', queue: true });
  const task = `Summarize conversation ${source.id}.`;
  const draft = await call('draft', { task, afterConversationId: source.id });
  assert.equal(draft.afterConversationId, source.id);
  assert.equal((await call('draft-detail', { key: draft.key })).afterConversationId, source.id);
  assert.match(await readFile(path.join(home, 'config.json'), 'utf8'), /afterConversationId/);
  await call('draft', { task, afterConversationId: 'invalid' }, 400);
  await call('draft', { id: source.id, task, afterConversationId: source.id }, 400);
  await call('draft', { task, runAt: Date.now() + 60000, afterConversationId: source.id }, 400);
  first.resolve();
  await until(() => seen.includes('Source follow-up'));
  await delay(2200);
  assert.equal(seen.length, 2);
  assert.equal((await call('state')).drafts[0].key, draft.key);
  followUp.resolve();
  const state = await until(value => !value.drafts.length && value.chats.length === 2 && value.chats.every(chat => !chat.busy));
  const started = state.chats.find(chat => chat.id !== source.id);
  assert.equal(started.title, task);
  assert.deepEqual(seen.slice(0, 2), ['Source prompt', 'Source follow-up']);
  assert.match(seen[2], /Referenced conversation excerpts/);
  assert.match(seen[2], /Final source response\./);
  const transcript = JSON.parse(await readFile(path.join(home, 'sessions', started.id, 'transcript.json'), 'utf8'));
  assert.equal(transcript.findLast(message => message.role === 'user').content, task);
  const cancelled = await call('draft', { task: 'Do not dispatch', afterConversationId: source.id });
  await call('draft', { key: cancelled.key, task: cancelled.task });
  await delay(2200);
  assert.equal(seen.length, 3);
});

test('start-after can target a scheduled or plain draft, preserves its ID, and rejects cycles', { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-draft-trigger-'));
  const firstGate = deferred();
  const seen = [];
  const { url, shutdown } = await startWeb({ home, cwd: home, port: 0, model: 'fixture', updateStatus: async () => null,
    notify: async () => {}, usage: async () => [], provider: { async *stream({ messages }) {
      const prompt = messages.at(-1).content;
      seen.push(prompt);
      if (prompt === 'Scheduled first draft') await firstGate.promise;
      yield { textDelta: prompt === 'Scheduled first draft' ? 'First draft completed.' : 'Second draft done.' };
    } } });
  t.after(async () => {
    firstGate.resolve();
    await shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const endpoint = new URL(url);
  async function call(action, fields = {}, status = 200) {
    const response = await fetch(`${endpoint.origin}/api`, { method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.hash.slice(1)}` },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function until(predicate) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const state = await call('state');
      if (predicate(state)) return state;
      await delay(50);
    }
    assert.fail('Timed out waiting for draft-chained conversation trigger');
  }
  const firstDraft = await call('draft', { task: 'Scheduled first draft', runAt: Date.now() + 2500 });
  await call('draft', { key: firstDraft.key, task: firstDraft.task, afterConversationId: firstDraft.key }, 400);
  const secondTask = `Follow up on ${firstDraft.key}.`;
  const secondDraft = await call('draft', { task: secondTask, afterConversationId: firstDraft.key });
  assert.equal(secondDraft.afterConversationId, firstDraft.key);
  await call('draft', { key: firstDraft.key, task: firstDraft.task, afterConversationId: secondDraft.key }, 400);
  // While firstDraft is still a scheduled draft, secondDraft waits and does not fail or fire.
  await delay(1200);
  assert.equal(seen.length, 0);
  assert.equal((await call('state')).drafts.find(row => row.key === secondDraft.key)?.error, undefined);
  // Wait for firstDraft to dispatch as a conversation using firstDraft.key as its ID.
  await until(state => state.chats.some(chat => chat.id === firstDraft.key && chat.busy));
  assert.equal((await call('state')).drafts.some(row => row.key === secondDraft.key), true);
  firstGate.resolve();
  const finalState = await until(state => !state.drafts.length && state.chats.length === 2 && seen.length === 2 && state.chats.every(chat => !chat.busy));
  const firstChat = finalState.chats.find(chat => chat.id === firstDraft.key);
  const secondChat = finalState.chats.find(chat => chat.id === secondDraft.key);
  assert.ok(firstChat, 'dispatched draft should preserve its key as the conversation ID');
  assert.ok(secondChat, 'chained draft should also preserve its key as the conversation ID');
  assert.equal(seen[0], 'Scheduled first draft');
  assert.match(seen[1], /Referenced conversation excerpts/);
  assert.match(seen[1], /First draft completed\./);
  // If a source draft is deleted before dispatching, a dependent draft fails cleanly instead of firing.
  const orphanSource = await call('draft', { task: 'Will be deleted' });
  const dependent = await call('draft', { task: 'Depends on deleted draft', afterConversationId: orphanSource.key });
  await call('discard-draft', { key: orphanSource.key });
  const failedState = await until(state => Boolean(state.drafts.find(row => row.key === dependent.key)?.error));
  assert.match(failedState.drafts.find(row => row.key === dependent.key).error, /no longer available/i);
});
