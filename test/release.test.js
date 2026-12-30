import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { release } from '../scripts/release.js';

function fixture({ latest = '0.12.5', preview = '0.12.6', branch = 'main', dirty = '',
  approve = true, moveDuringReview = false, versions = ['0.12.5', '0.12.6'], failTests = false } = {}) {
  const calls = [];
  const messages = [];
  let directory;
  const dependencies = {
    runGit: async args => args[0] === 'branch' ? branch : dirty,
    runNpm: async args => {
      calls.push(args);
      if (args[0] === 'dist-tag' && args[1] === 'ls') return `latest: ${latest}\r\ntest: ${preview}`;
      if (args[0] === 'view') return JSON.stringify(versions);
      if (args[0] === 'test' && failTests) throw new Error('tests failed');
      if (args[0] === 'pack') directory = args[args.indexOf('--pack-destination') + 1];
      if (args[0] === 'publish') {
        assert.equal(args[1], path.join(directory, 'wyattdave-thinloop-99.0.0.tgz'));
        assert.deepEqual(args.slice(2, 4), ['--tag', 'test']);
        preview = '99.0.0';
      }
      if (args[0] === 'dist-tag' && args[1] === 'add') latest = args[2].split('@').at(-1);
    },
    ask: async message => {
      messages.push(message);
      if (moveDuringReview) preview = '0.12.7';
      return approve;
    },
    log: () => {},
    sleep: async () => {}
  };
  return { dependencies, calls, messages };
}

test('test release checks versions, runs tests, and publishes the reviewed tarball only to test', async () => {
  const { dependencies, calls, messages } = fixture();
  assert.match(await release(['test', '99.0.0'], dependencies), /latest=0\.12\.5, test=99\.0\.0/);
  assert.deepEqual(calls.map(([command]) => command), ['dist-tag', 'view', 'version', 'test', 'pack', 'dist-tag', 'publish', 'dist-tag']);
  assert.deepEqual(calls[2], ['version', '99.0.0', '--no-git-tag-version', '--ignore-scripts']);
  assert.match(messages[0], /latest stays 0\.12\.5/);
});

test('test release refuses dirty trees, other branches, and published versions', async () => {
  const dirty = fixture({ dirty: '?? file' });
  await assert.rejects(release(['test', '99.0.0'], dirty.dependencies), /working tree is not clean/);
  assert.equal(dirty.calls.length, 0);
  const branch = fixture({ branch: 'feature' });
  await assert.rejects(release(['test', '99.0.0'], branch.dependencies), /main branch/);
  assert.equal(branch.calls.length, 0);
  const published = fixture({ versions: ['99.0.0'] });
  await assert.rejects(release(['test', '99.0.0'], published.dependencies), /already published/);
  assert.deepEqual(published.calls.map(([command]) => command), ['dist-tag', 'view']);
});

test('test release writes nothing to npm if tests fail or review is declined', async () => {
  const failed = fixture({ failTests: true });
  await assert.rejects(release(['test', '99.0.0'], failed.dependencies), /tests failed/);
  assert.equal(failed.messages.length, 0);
  assert.equal(failed.calls.at(-1)[0], 'test');
  const declined = fixture({ approve: false });
  assert.match(await release(['test', '99.0.0'], declined.dependencies), /Nothing published/);
  assert.equal(declined.calls.at(-1)[0], 'pack');
});

test('stable promotion only moves latest to the exact tested artifact', async () => {
  const { dependencies, calls } = fixture();
  assert.match(await release(['stable', '0.12.6'], dependencies), /latest=0\.12\.6, test=0\.12\.6/);
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [
    ['dist-tag', 'ls'], ['dist-tag', 'ls'], ['dist-tag', 'add'], ['dist-tag', 'ls']
  ]);
  assert.deepEqual(calls[2].slice(2, 4), ['@wyattdave/thinloop@0.12.6', 'latest']);
});

test('stable promotion refuses a changed test tag, the wrong version, or a downgrade', async () => {
  const changed = fixture({ moveDuringReview: true });
  await assert.rejects(release(['stable', '0.12.6'], changed.dependencies), /tags changed/);
  assert.ok(changed.calls.every(([, action]) => action === 'ls'));
  const wrong = fixture();
  await assert.rejects(release(['stable', '0.12.7'], wrong.dependencies), /not 0\.12\.7/);
  const older = fixture({ latest: '0.12.7' });
  await assert.rejects(release(['stable', '0.12.6'], older.dependencies), /backward/);
  const same = fixture({ latest: '0.12.6' });
  assert.match(await release(['stable', '0.12.6'], same.dependencies), /already on latest/);
  assert.equal(same.calls.length, 1);
});

test('release commands require an exact plain version', async () => {
  const { dependencies, calls } = fixture();
  for (const version of [undefined, 'latest', 'v0.12.6', '0.12.6-test.0', '0.12.6+local']) {
    await assert.rejects(release(['test', version], dependencies), /exact version/);
  }
  assert.equal(calls.length, 0);
});
