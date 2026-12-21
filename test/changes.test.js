import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { conversationChanges, recordChanges, snapshot } from '../core/changes.js';
import { discover, loadSkill, revealChildren, saveSkill } from '../core/discovery.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'thinloop-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('per-command patches include deletes and additions but exclude pre-existing and other chat edits', async t => {
  const root = await fixture(t);
  const put = (file, text) => writeFile(path.join(root, file), text);
  const session = { directory: path.join(root, 'sessions', 'first') };
  const other = { directory: path.join(root, 'sessions', 'second') };
  async function command(chat, id, run) {
    const job = path.join(chat.directory, 'jobs', id);
    await mkdir(job, { recursive: true });
    const before = await snapshot(root, job);
    await run();
    await recordChanges(root, job, before);
  }
  await put('dirty.txt', 'pre-existing');
  await put('remove.txt', 'old');
  await command(session, 'one', async () => {
    await put('new file.txt', 'hello');
    await rm(path.join(root, 'remove.txt'));
  });
  await command(other, 'two', () => put('dirty.txt', 'other chat'));
  await command(session, 'three', () => put('new file.txt', 'updated'));
  assert.deepEqual(await conversationChanges(session), ['new file.txt', 'remove.txt']);
  assert.deepEqual(await conversationChanges(other), ['dirty.txt']);
  const records = await conversationChanges(session, 'new file.txt');
  assert.deepEqual(records.map(r => r.status), ['Added', 'Modified']);
  assert.match(records[1].patch, /-hello[\s\S]*\+updated/);
  assert.match((await conversationChanges(session, 'remove.txt'))[0].patch, /-old/);
  assert.deepEqual(await conversationChanges(session, '../secret'), []);
});

test('children are disclosed one level at a time by slash invocation or a successful parent read', async t => {
  const root = await fixture(t);
  const add = (name, parent) => saveSkill(root, root, { name, parent, description: `Use ${name}`, body: `Body ${name}` });
  const file = await add('parent');
  await add('child', 'parent');
  await add('leaf', 'child');
  const { skills, context } = await discover(root, root);
  assert.match(context, /parent/);
  assert.doesNotMatch(context, /child|leaf/);
  const body = await loadSkill(skills.get('parent'));
  assert.match(body, /child \| Use child/);
  assert.doesNotMatch(body, /leaf|Body child/);
  const result = { stdout: await readFile(file, 'utf8'), exitCode: 1 };
  revealChildren(result, skills);
  assert.doesNotMatch(result.stdout, /child/);
  result.exitCode = 0;
  revealChildren(result, skills);
  assert.equal(result.stdout, body);
  await assert.rejects(saveSkill(root, root, { file, parent: 'leaf', description: 'parent', body: 'x' }), /cycle/);
  await assert.rejects(add('orphan', 'missing'), /available parent/);
});
