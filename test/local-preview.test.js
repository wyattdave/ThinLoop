import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { localPreviews } from '../web/local-preview.js';

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'thinloop-preview-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const project = path.join(home, 'project with spaces');
  await mkdir(project);
  return { home, project, write: (name, content) => writeFile(path.join(project, name), content) };
}

async function workbenchFixture(t) {
  const { home, project, write } = await fixture(t);
  const opened = [];
  const service = await startWeb({ home, cwd: project, port: 0, updateStatus: async () => null,
    openPreviewBrowser: url => opened.push(url) });
  t.after(() => service.shutdown());
  const token = new URL(service.url).hash.slice(1);
  const request = (action, fields = {}, auth = token, headers = {}) => fetch(new URL('/api', service.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: `Bearer ${auth}` }), ...headers },
    body: JSON.stringify({ action, project, ...fields })
  });
  const call = async (action, fields) => {
    const response = await request(action, fields);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  return { ...service, project, write, opened, call, request };
}

async function waitForState(read, statuses) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await read();
    if (statuses.includes(state.status)) return state;
    await delay(100);
  }
  assert.fail(`Timed out waiting for ${statuses.join(' or ')}`);
}

test('Launch local serves a static project and its assets; only the owner can manage it', { timeout: 18000 }, async t => {
  const { url, project, write, opened, call, request } = await workbenchFixture(t);
  await write('index.html', '<h1>Static fixture</h1><link rel="stylesheet" href="/app.css">');
  await write('app.css', 'h1 { color: red; }');
  await write('.env', 'PRIVATE=secret');
  await write('.thinloop-preview.json', '{"directory":"."}');
  for (const action of ['launch', 'status', 'shutdown', 'open']) {
    assert.equal((await request(`local-preview-${action}`, {}, '')).status, 403);
  }
  assert.equal((await request('local-preview-launch', { project: tmpdir() })).status, 400);
  assert.equal((await request('local-preview-launch', {}, undefined, { Origin: 'http://127.0.0.1:9999' })).status, 403);
  await call('local-preview-launch');
  const running = await waitForState(() => call('local-preview-status'), ['running', 'error']);
  assert.equal(running.status, 'running', running.error);
  assert.equal(running.project, project);
  assert.equal(new URL(running.url).hostname, '127.0.0.1');
  assert.equal((await call('local-preview-launch')).url, running.url);
  assert.match(await (await fetch(running.url)).text(), /Static fixture/);
  const sheet = await fetch(new URL('/app.css', running.url));
  assert.match(sheet.headers.get('content-type'), /text\/css/);
  assert.match(await sheet.text(), /color: red/);
  assert.equal((await fetch(new URL('/.env', running.url))).status, 404);
  assert.equal((await fetch(new URL('/.thinloop-preview.json', running.url))).status, 404);
  assert.equal((await fetch(new URL('/%2e%2e%2fconfig.json', running.url))).status, 404);
  await call('local-preview-open', { url: running.url });
  assert.deepEqual(opened, [running.url]);
  for (const invalid of ['https://example.com', 'http://user@localhost:5000', new URL('/', url).href]) {
    assert.equal((await request('local-preview-open', { url: invalid })).status, 400);
  }
  const stopped = await call('local-preview-shutdown');
  assert.equal(stopped.status, 'idle');
  assert.ok(stopped.revision > running.revision);
  await assert.rejects(fetch(running.url));
});

test('custom static directory supports a nested entry and workbench shutdown releases its port', { timeout: 18000 }, async t => {
  const { project, write, call, request, server } = await workbenchFixture(t);
  await mkdir(path.join(project, 'dist', 'pages'), { recursive: true });
  await write('.thinloop-preview.json', '{"directory":"dist","entry":"pages/app file.html"}');
  await write('dist/pages/app file.html', '<h1>Nested entry</h1>');
  await write('dist/pages/settings.json', '{"test":true}');
  await write('outside.txt', 'Not public');
  await call('local-preview-launch');
  const running = await waitForState(() => call('local-preview-status'), ['running', 'error']);
  assert.equal(running.status, 'running', running.error);
  assert.match(running.url, /\/pages\/app%20file\.html$/);
  assert.match(await (await fetch(running.url)).text(), /Nested entry/);
  assert.equal((await fetch(new URL('settings.json', running.url))).status, 200);
  assert.equal((await fetch(new URL('/outside.txt', running.url))).status, 404);
  const closed = once(server, 'close');
  assert.equal((await request('shutdown-app')).status, 200);
  await closed;
  await assert.rejects(fetch(running.url));
});

const fixtureServer = `
import { createServer } from 'node:http';
const server = createServer((request, response) => response.end('Dev script fixture'));
server.listen(process.env.FIXTURE_PORT ? 0 : Number(process.env.PORT), process.env.HOST,
  () => console.log('Local: http://127.0.0.1:' + server.address().port + '/app/'));
`;

test('npm dev runs in the workspace, uses a reported URL, and terminates its process tree on shutdown', { timeout: 18000 }, async t => {
  const { write, call, shutdown } = await workbenchFixture(t);
  await write('index.html', '<h1>Not the dev server</h1>');
  await write('package.json', '{"scripts":{"dev":"node dev.mjs"}}');
  await write('dev.mjs', fixtureServer.replace('process.env.FIXTURE_PORT ? 0 : Number(process.env.PORT)', '0'));
  await call('local-preview-launch');
  const running = await waitForState(() => call('local-preview-status'), ['running', 'error']);
  assert.equal(running.status, 'running', running.error);
  assert.equal(running.label, 'npm run dev');
  assert.equal(new URL(running.url).pathname, '/app/');
  assert.equal(await (await fetch(running.url)).text(), 'Dev script fixture');
  await shutdown();
  await assert.rejects(fetch(running.url));
});

test('custom commands receive HOST/PORT, can be shut down, and surface startup failures', { timeout: 18000 }, async t => {
  const { project, write } = await fixture(t);
  const previews = localPreviews({ workbenchPort: () => 4321, startupMs: 1800 });
  t.after(() => previews.close());
  const read = () => previews.status(project);
  await write('.thinloop-preview.json', '{"command":"node dev.mjs"}');
  await write('dev.mjs', fixtureServer.replace("() => console.log('Local: http://127.0.0.1:' + server.address().port + '/app/')", '() => {}'));
  assert.equal(previews.launch(project).status, 'starting');
  const running = await waitForState(read, ['running', 'error']);
  assert.equal(running.status, 'running', running.error);
  assert.equal(await (await fetch(running.url)).text(), 'Dev script fixture');
  assert.equal((await previews.stop(project)).status, 'idle');
  await assert.rejects(fetch(running.url));
  await write('dev.mjs', "console.error('Missing fixture dependency'); process.exit(2);");
  previews.launch(project);
  const failure = await waitForState(read, ['error']);
  assert.match(failure.error, /exited \(2\)/);
  assert.match(failure.error, /Missing fixture dependency/);
  await write('dev.mjs', 'setInterval(() => {}, 100);');
  previews.launch(project);
  assert.equal((await previews.stop(project)).status, 'idle');
  previews.launch(project);
  assert.match((await waitForState(read, ['error'])).error, /did not respond on localhost/);
});
