import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { accountToken, copilotAccount, copilotAdapter, copilotLogin } from '../providers/copilot.js';
import { providerRegistry } from '../providers/registry.js';
import { shellTool } from '../tools/shell.js';

test('GitHub sign-in handles split device codes, binds the account and loads models without localhost', async t => {
  const sHome = await mkdtemp(path.join(tmpdir(), 'thinloop-github-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const oRegistry = providerRegistry({ provider: 'copilot' }, sHome);
  assert.equal(oRegistry.list().find(o => o.id === 'copilot').endpoint, 'https://github.com');
  assert.equal(await copilotAccount(sHome), null);
  const aCodes = [];
  await copilotLogin(sHome, o => aCodes.push(o), {
    start(sExe, aArgs, oOptions) {
      assert.equal(sExe, 'gh.exe');
      assert.ok(aArgs.includes('--web'));
      assert.equal(oOptions.env.GH_TOKEN, undefined);
      const oChild = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), stdout: new EventEmitter() });
      queueMicrotask(() => {
        oChild.stderr.emit('data', 'First copy your one-time code: TEST-');
        oChild.stderr.emit('data', '1234\n');
        oChild.emit('close', 0);
      });
      return oChild;
    },
    run: async () => ({ stdout: 'fixture-user\n' })
  });
  assert.deepEqual(aCodes, [{ url: 'https://github.com/login/device', code: 'TEST-1234' }]);
  assert.equal(await copilotAccount(sHome), 'fixture-user');
  t.mock.method(globalThis, 'fetch', async (url, oInit) => {
    const oUrl = new URL(url);
    assert.equal(oUrl.origin, 'https://api.githubcopilot.com');
    assert.equal(oInit.headers.Authorization, 'Bearer fixture');
    if (oUrl.pathname === '/models') return Response.json({ data: [
      { id: 'chat', supported_endpoints: ['/chat/completions'] },
      { id: 'responses', supported_endpoints: ['/responses'] },
      { id: 'disabled', policy: { state: 'disabled' } }
    ] });
    const oBody = JSON.parse(oInit.body);
    assert.equal(oBody.tools.length, 1);
    if (oUrl.pathname === '/responses') {
      assert.equal(oBody.tools[0].name, 'shell');
      return new Response('data: {"type":"response.output_text.delta","delta":"yes"}\n\ndata: {"type":"response.completed","response":{}}\n\n');
    }
    assert.equal(oUrl.pathname, '/chat/completions');
    assert.equal(oBody.tools[0].function.name, 'shell');
    return new Response('data: {"choices":[{"delta":{"content":"yes"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const oAdapter = copilotAdapter(sHome, async () => 'fixture');
  assert.deepEqual((await oAdapter.models()).map(o => o.id), ['chat', 'responses']);
  for (const sModel of ['chat', 'responses']) {
    assert.deepEqual(await Array.fromAsync(oAdapter.build(sModel).stream({ messages: [], tools: [shellTool] })), [{ textDelta: 'yes' }]);
  }
});

test('GitHub sign-in and token lookup use resolved portable gh path', async t => {
  const sHome = await mkdtemp(path.join(tmpdir(), 'thinloop-github-portable-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sPortableGh = 'C:\\Users\\test\\AppData\\Local\\thinloop\\gh\\bin\\gh.exe';
  const aCalls = [];
  await copilotLogin(sHome, () => {}, {
    resolveGh: async () => sPortableGh,
    start(sExe) {
      aCalls.push(['start', sExe]);
      const oChild = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), stdout: new EventEmitter() });
      queueMicrotask(() => oChild.emit('close', 0));
      return oChild;
    },
    run: async sExe => { aCalls.push(['run', sExe]); return { stdout: 'portable-user\n' }; }
  });
  assert.deepEqual(aCalls, [['start', sPortableGh], ['run', sPortableGh]]);
  const sToken = await accountToken(sHome, {
    resolveGh: async () => sPortableGh,
    run: async sExe => { aCalls.push(['token', sExe]); return { stdout: 'tok-123\n' }; }
  });
  assert.equal(sToken, 'tok-123');
  assert.deepEqual(aCalls.at(-1), ['token', sPortableGh]);
});
