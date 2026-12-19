import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { providerRegistry } from '../providers/registry.js';

const exec = promisify(execFile);
const sCli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('Windows CLI: trusted skill, Node CLI via Git Bash, headless continue/resume and undo', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-phase5-'));
  t.after(() => rm(sRoot, { recursive: true, force: true }));
  const sWorkspace = path.join(sRoot, 'project');
  const sSkill = path.join(sWorkspace, '.agents', 'skills', 'check-version');
  await mkdir(sSkill, { recursive: true });
  await writeFile(path.join(sSkill, 'SKILL.md'), '---\nname: check-version\ndescription: Report the Node CLI version.\n---\nRun node --version in Git Bash.');
  const aRequests = [];
  const oServer = createServer(async (req, res) => {
    let sBody = '';
    for await (const oChunk of req) sBody += oChunk;
    aRequests.push(JSON.parse(sBody));
    const bTool = aRequests.length === 1;
    const delta = bTool ? { tool_calls: [{ index: 0, type: 'function', id: 'version',
      function: { name: 'shell', arguments: JSON.stringify({ command: 'node --version', timeoutMs: 45000 }) } }] } : { content: 'Verified.' };
    const sEvent = JSON.stringify({ choices: [{ delta, finish_reason: bTool ? 'tool_calls' : 'stop' }] });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${sEvent}\n\ndata: [DONE]\n\n`);
  });
  oServer.listen(0, '127.0.0.1'); await once(oServer, 'listening');
  t.after(() => oServer.close());
  const oOptions = { cwd: sWorkspace, env: { ...process.env, USERPROFILE: sRoot,
    THINLOOP_PROVIDER: 'compatible', THINLOOP_API_BASE: `http://127.0.0.1:${oServer.address().port}/v1`, OPENAI_API_KEY: '' } };
  const cli = (...args) => exec(process.execPath, [sCli, ...args], oOptions);
  await cli('trust', sWorkspace);
  const { stdout, stderr } = await cli('-p', '/check-version');
  assert.equal(stdout.trim(), 'Verified.');
  assert.match(stderr, /\[shell\] node --version/);
  assert.deepEqual(aRequests[0].tools.map(o => o.function.name), ['shell']);
  assert.match(aRequests[0].messages[1].content, /check-version \| Report the Node CLI version/);
  assert.doesNotMatch(aRequests[0].messages[1].content, /Run node --version/);
  assert.match(aRequests[0].messages.at(-1).content, /Run node --version/);
  assert.equal(JSON.parse(aRequests[1].messages.at(-1).content).stdout.trim(), process.version);
  const sSessions = path.join(sRoot, '.myharness', 'sessions');
  const [id] = await readdir(sSessions);
  const sTranscript = path.join(sSessions, id, 'transcript.json');
  const sBefore = await readFile(sTranscript, 'utf8');
  await cli('-c', '-p', 'Follow up');
  assert.equal(aRequests.at(-1).messages.at(-1).content, 'Follow up');
  await cli('--resume', id, '-p', '/undo');
  assert.deepEqual(JSON.parse(await readFile(sTranscript)), JSON.parse(sBefore));
  assert.deepEqual(await readdir(sSessions), [id]);
  await assert.rejects(cli('--resume', '../outside', '-p', 'test'), /Invalid session ID/);
});

test('one-shot skills inject for a single CLI turn and stay out of later ones', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-once-cli-'));
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  const sWorkspace = path.join(sRoot, 'project');
  const sSkill = path.join(sWorkspace, '.agents', 'skills', 'once-skill');
  await mkdir(sSkill, { recursive: true });
  await writeFile(path.join(sSkill, 'SKILL.md'),
    '---\nname: once-skill\ndescription: One-shot check.\nmode: once\n---\nONE-SHOT BODY MARKER');
  const aRequests = [];
  const oServer = createServer(async (req, res) => {
    let sBody = '';
    for await (const oChunk of req) sBody += oChunk;
    aRequests.push(JSON.parse(sBody));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end('data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  oServer.listen(0, '127.0.0.1'); await once(oServer, 'listening');
  t.after(() => oServer.close());
  const oOptions = { cwd: sWorkspace, env: { ...process.env, USERPROFILE: sRoot,
    THINLOOP_PROVIDER: 'compatible', THINLOOP_API_BASE: `http://127.0.0.1:${oServer.address().port}/v1`, OPENAI_API_KEY: '' } };
  const cli = (...args) => exec(process.execPath, [sCli, ...args], oOptions);
  await cli('trust', sWorkspace);
  await cli('-p', '/once-skill check');
  const sFirst = aRequests[0].messages.at(-1).content;
  assert.match(sFirst, /\/once-skill check/);
  assert.match(sFirst, /ONE-SHOT BODY MARKER/); // The invoking turn sees the body.
  await cli('-c', '-p', 'Follow up');
  assert.ok(aRequests.at(-1).messages.every(oMessage => !String(oMessage.content ?? '').includes('ONE-SHOT BODY MARKER')),
    'later turns must not carry the one-shot body');
  assert.match(aRequests.at(-1).messages.at(-1).content, /Follow up/);
});

test('picker connects to the configured compatible endpoint, discovers models and routes the selected ID', async t => {
  const oRegistry = providerRegistry({ provider: 'compatible', 'api-base': 'http://127.0.0.1:9999/v1', model: 'initial' });
  oRegistry.setKey('compatible', 'fixture-endpoint-key');
  assert.doesNotMatch(JSON.stringify(oRegistry.list()), /fixture-endpoint-key/);
  t.mock.method(globalThis, 'fetch', async (oUrl, oInit) => {
    assert.equal(oUrl.origin, 'http://127.0.0.1:9999');
    assert.equal(oInit.headers.Authorization, 'Bearer fixture-endpoint-key');
    if (oUrl.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'second' }] });
    assert.equal(JSON.parse(oInit.body).model, 'second');
    return new Response('data: {"choices":[{"delta":{"content":"yes"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  assert.deepEqual(await oRegistry.models('compatible'), ['second']);
  assert.deepEqual(oRegistry.list().find(o => o.id === 'compatible').models, ['second']);
  const oProvider = oRegistry.build(oRegistry.selection('compatible', 'second'));
  assert.deepEqual(await Array.fromAsync(oProvider.stream({ messages: [], tools: [] })), [{ textDelta: 'yes' }]);
});
