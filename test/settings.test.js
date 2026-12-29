import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { providerRegistry } from '../providers/registry.js';
import { responsesProvider, codexModels } from '../providers/responses.js';
import { startWeb } from '../web/server.js';
import { shellTool } from '../tools/shell.js';

test('reasoning effort is sent to each API shape and limited to the catalog levels', async t => {
  const aBodies = [];
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    const oBody = JSON.parse(oInit.body);
    const sPath = new URL(sUrl).pathname;
    aBodies.push([sPath, oBody]);
    if (sPath.endsWith('/responses')) return new Response('data: {"type":"response.completed","response":{}}\n\n');
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const oRegistry = providerRegistry({ provider: 'compatible', 'api-base': 'http://127.0.0.1:9999/v1', model: 'one' });
  oRegistry.setKey('compatible', 'k');
  const oProfile = oRegistry.list().find(o => o.id === 'compatible');
  assert.equal(oProfile.hidden, true); // CLI-only profile: never a web provider option.
  oProfile.levels.two = ['low', 'high'];
  oRegistry.selection('compatible', 'two', 'high');
  assert.throws(() => oRegistry.selection('compatible', 'two', 'xhigh'), /does not support/);
  assert.throws(() => oRegistry.selection('compatible', 'two', 'max'), /does not support/);
  assert.throws(() => oRegistry.selection('compatible', 'one', 'extreme'), /Unknown reasoning effort/);
  await Array.fromAsync(oRegistry.build(oRegistry.selection('compatible', 'one', 'medium')).stream({ messages: [], tools: [shellTool] }));
  assert.equal(aBodies.at(-1)[1].reasoning_effort, 'medium');
  await Array.fromAsync(oRegistry.build(oRegistry.selection('compatible', 'one')).stream({ messages: [], tools: [] }));
  assert.equal(aBodies.at(-1)[1].reasoning_effort, undefined);
  await Array.fromAsync(responsesProvider('m', async () => ({ accessToken: 'x' }), { url: 'https://example.test/responses', effort: 'high' })
    .stream({ messages: [], tools: [shellTool] }));
  assert.deepEqual(aBodies.at(-1)[1].reasoning, { effort: 'high' });
});

test('Codex catalog keeps listed models with their reasoning levels', async t => {
  t.mock.method(globalThis, 'fetch', async sUrl => {
    assert.match(sUrl, /client_version=0\.\d+\.0/);
    return Response.json({ models: [
      { slug: 'visible-a', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }, { effort: 'ultra' }], default_reasoning_level: 'high' },
      { slug: 'hidden', visibility: 'hide', supported_reasoning_levels: [{ effort: 'low' }] }
    ] });
  });
  assert.deepEqual(await codexModels({ accessToken: 'x' }), [{ id: 'visible-a', efforts: ['low', 'high', 'max'], default: 'high' }]);
});

test('skills can be created, edited, imported, listed and deleted from Settings', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-skills-'));
  t.after(() => rm(sTemp, { recursive: true, force: true, maxRetries: 5 }));
  const sHome = path.join(sTemp, 'home');
  const sProject = path.join(sTemp, 'project');
  const sSource = path.join(sTemp, 'downloaded-skill');
  await Promise.all([mkdir(sProject), mkdir(path.join(sSource, 'reference'), { recursive: true })]);
  await writeFile(path.join(sSource, 'SKILL.md'), '---\nname: imported-skill\ndescription: Comes from a folder.\n---\nUse the reference file.');
  await writeFile(path.join(sSource, 'reference', 'notes.md'), 'notes');
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject,
    pickFolder: async (sStart, sDescription) => { assert.match(sDescription, /skill folder/); return sSource; } });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  async function call(action, oFields = {}, iStatus = 200) {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action, project: sProject, ...oFields }) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, iStatus, JSON.stringify(oData));
    return oData;
  }
  const names = async () => (await call('skills-list')).skills.map(o => `${o.scope}:${o.name}`);
  assert.deepEqual(await names(), ['global:playwright', 'global:web-search', 'global:windows-shell']);
  const { file } = await call('skills-save', { scope: 'global', name: 'release-check', description: 'Verify a release: "quoted" & safe', body: 'Run the tests.' });
  assert.equal(file, path.join(sHome, 'skills', 'release-check', 'SKILL.md'));
  assert.equal(await readFile(file, 'utf8'), '---\nname: release-check\ndescription: "Verify a release: \\"quoted\\" & safe"\n---\n\nRun the tests.\n');
  await call('skills-save', { scope: 'global', name: 'release-check', description: 'dup', body: 'x' }, 400);
  await call('skills-save', { scope: 'global', name: '../escape', description: 'd', body: 'b' }, 400);
  await call('skills-save', { scope: 'global', name: 'quit', description: 'd', body: 'b' }, 400);
  await call('skills-save', { scope: 'project', name: 'local', description: 'd', body: 'b' }, 400);
  await call('skills-import', { scope: 'global', folder: sSource });
  assert.deepEqual(await names(), ['global:imported-skill', 'global:playwright', 'global:release-check', 'global:web-search', 'global:windows-shell']);
  assert.equal(await readFile(path.join(sHome, 'skills', 'imported-skill', 'reference', 'notes.md'), 'utf8'), 'notes');
  await call('skills-save', { file, description: 'Updated description', body: 'Run the tests twice.' });
  const oListed = (await call('skills-list')).skills.find(o => o.name === 'release-check');
  assert.equal(oListed.description, 'Updated description');
  assert.match(oListed.content, /Run the tests twice\./);
  const skillBody = { file, description: 'Updated description', body: 'Run the tests twice.' };
  await call('skills-save', { ...skillBody, mode: 'manual' });
  assert.equal((await call('skill-index')).find(o => o.name === 'release-check').mode, 'manual');
  await call('skills-save', { ...skillBody, mode: '' });
  assert.equal((await call('skill-index')).find(o => o.name === 'release-check').mode, undefined);
  await call('trust', { value: true });
  const { file: sLocal } = await call('skills-save', { scope: 'project', name: 'local', description: 'd', body: 'b' });
  assert.equal(sLocal, path.join(sProject, '.agents', 'skills', 'local', 'SKILL.md'));
  await call('skills-delete', { file: sLocal });
  await call('skills-delete', { file: path.join(sProject, 'package.json') }, 400);
  await call('skills-delete', { file });
  assert.deepEqual(await names(), ['global:imported-skill', 'global:playwright', 'global:web-search', 'global:windows-shell']);
  await delay(10);
});

test('instructions can be read and saved as Code standards and Setup sections via Settings API', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-inst-'));
  t.after(() => rm(sTemp, { recursive: true, force: true, maxRetries: 5 }));
  const sHome = path.join(sTemp, 'home');
  const sProject = path.join(sTemp, 'project');
  await mkdir(sProject, { recursive: true });
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  const call = async (action, fields = {}) => {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  const oInitial = await call('instructions-get');
  assert.equal(oInitial.codeStandards, '');
  assert.equal(oInitial.setup, '');
  assert.equal(oInitial.content, '');

  const oSaved = await call('instructions-save', {
    codeStandards: 'Use strict mode and write tests.',
    setup: 'Create src/ and package.json first.'
  });
  assert.equal(oSaved.codeStandards, 'Use strict mode and write tests.');
  assert.equal(oSaved.setup, 'Create src/ and package.json first.');

  const sFile = await readFile(path.join(sHome, 'instruction.md'), 'utf8');
  assert.match(sFile, /^## Code standards\n\nUse strict mode and write tests\.\n\n## Setup\n\nCreate src\/ and package\.json first\.\n$/);

  const oWithoutSetup = await call('system-prompt', { setup: false });
  assert.match(oWithoutSetup.prompt, /Use strict mode and write tests./);
  assert.doesNotMatch(oWithoutSetup.prompt, /Create src\/ and package\.json first\./);

  const oWithSetup = await call('system-prompt', { setup: true });
  assert.match(oWithSetup.prompt, /Use strict mode and write tests./);
  assert.match(oWithSetup.prompt, /Create src\/ and package\.json first\./);
});

test('model visibility migrates once per provider and follows the workbench across ports', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-model-visibility-'));
  const options = { home, cwd: home, port: 0, updateStatus: async () => null };
  let workbench = await startWeb(options);
  t.after(async () => {
    await workbench.shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (action, fields = {}, expected = 200) => {
    const url = new URL(workbench.url);
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: {
      Authorization: `Bearer ${url.hash.slice(1)}`, 'Content-Type': 'application/json'
    }, body: JSON.stringify({ action, ...fields }) });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const edit = (fields, expected) => call('model-visibility', fields, expected);
  const legacy = { 'openai-responses': ['old-model', 'old-model'], copilot: ['legacy-copilot'], compatible: ['cli-only'] };
  assert.deepEqual((await call('state')).hiddenModels, {});
  await edit({ mode: 'import', legacy });
  const migrated = { 'openai-responses': ['old-model'], copilot: ['legacy-copilot'] };
  assert.deepEqual((await call('state')).hiddenModels, migrated);

  await Promise.all([
    edit({ mode: 'toggle', provider: 'copilot', model: 'custom-model', visible: false }),
    edit({ mode: 'hide-listed', provider: 'openai-responses', models: ['current-model'] })
  ]);
  assert.deepEqual((await call('state')).hiddenModels, {
    'openai-responses': ['old-model', 'current-model'], copilot: ['legacy-copilot', 'custom-model']
  });
  await edit({ mode: 'toggle', provider: 'copilot', model: 'legacy-copilot', visible: true });
  await edit({ mode: 'show-all', provider: 'openai-responses' });
  await edit({ mode: 'import', legacy: { ...legacy, 'opencode-go': ['go-model'] } });
  await edit({ mode: 'toggle', provider: 'copilot', model: 'bad\nmodel', visible: false }, 400);
  await edit({ mode: 'show-all', provider: '__proto__' }, 400);
  const saved = { 'openai-responses': [], copilot: ['custom-model'], 'opencode-go': ['go-model'] };
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).hiddenModels, saved);

  const oldPort = Number(new URL(workbench.url).port);
  await workbench.shutdown();
  workbench = await startWeb({ ...options, port: oldPort === 4321 ? 4322 : 4321 });
  assert.notEqual(Number(new URL(workbench.url).port), oldPort);
  assert.deepEqual((await call('state')).hiddenModels, saved);
});

test('browser preferences migrate without overwriting saved choices and survive restarts', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-preferences-'));
  const options = { home, cwd: home, port: 0, updateStatus: async () => null };
  let workbench = await startWeb(options);
  t.after(async () => { await workbench.shutdown(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  const call = async (action, fields = {}) => {
    const response = await fetch(new URL('/api', workbench.url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...fields }) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  await call('preferences', { mode: 'update', preferences: { theme: 'dark', splitView: true } });
  await call('preferences', { mode: 'import', preferences: { theme: 'light', center: true, 'width.sidebar': 320,
    picker: { provider: 'copilot', models: { copilot: ['custom'] }, selected: { copilot: 'custom' }, hidden: ['ignored'] },
    unknown: 'ignored' } });
  const expected = { theme: 'dark', splitView: true, center: true, 'width.sidebar': 320,
    picker: { provider: 'copilot', models: { copilot: ['custom'] }, selected: { copilot: 'custom' }, effort: {} } };
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).preferences, expected);
  assert.deepEqual((await call('state')).preferences, expected);
  const oldPort = new URL(workbench.url).port;
  await workbench.shutdown();
  workbench = await startWeb({ ...options, port: oldPort === '4321' ? 4322 : 4321 });
  assert.notEqual(new URL(workbench.url).port, oldPort);
  assert.deepEqual((await call('state')).preferences, expected);
});
