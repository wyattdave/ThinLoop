import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createSession } from '../core/session.js';
import { executeTurn } from '../core/loop.js';
import { conversationChanges } from '../core/changes.js';
import { iPreviewBytes, preview } from '../tools/shell.js';
import { copilotAdapter } from '../providers/copilot.js';
import { responsesProvider } from '../providers/responses.js';
import { shellTool } from '../tools/shell.js';

test('preview preserves head and tail without splitting multi-byte UTF-8 characters', async t => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-preview-'));
  t.after(() => rm(sRoot, { recursive: true, force: true }));
  const sFile = path.join(sRoot, 'out.txt');
  const sHead = 'HEAD_MARKER_' + 'é'.repeat(8000);
  const sTail = '€'.repeat(4000) + '_TAIL_MARKER';
  await writeFile(sFile, sHead + sTail, 'utf8');
  const sResult = await preview(sFile);
  assert.ok(sResult.startsWith('HEAD_MARKER_'));
  assert.ok(sResult.endsWith('_TAIL_MARKER'));
  assert.match(sResult, /bytes omitted; preview truncated; full output in job directory/);
  assert.ok(!sResult.includes('\uFFFD'), 'preview must not introduce UTF-8 replacement characters');
  assert.equal(iPreviewBytes, 12288);
  assert.ok(Buffer.byteLength(sResult, 'utf8') < iPreviewBytes + 256);
});

test('session.read() caches transcript in memory while picking up external edits', async t => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-cache-'));
  t.after(() => rm(sRoot, { recursive: true, force: true }));
  const oSession = await createSession(sRoot, sRoot);
  const aFirst = await oSession.read();
  aFirst[0].content = 'mutated-caller-copy';
  const aSecond = await oSession.read();
  assert.notEqual(aSecond[0].content, 'mutated-caller-copy', 'caller mutation must not pollute cache');
  const sTranscript = path.join(oSession.directory, 'transcript.json');
  const aEdited = [...aSecond, { role: 'user', content: 'edited externally' }];
  await writeFile(sTranscript, JSON.stringify(aEdited, null, 2), 'utf8');
  const aThird = await oSession.read();
  assert.equal(aThird.at(-1).content, 'edited externally');
});

test('executeTurn runs parallel tool calls concurrently, preserves order, sends cacheKey, and records changes', {
  skip: process.platform !== 'win32', timeout: 30000
}, async t => {
  const sRoot = await mkdtemp(path.join(tmpdir(), 'thinloop-parallel-'));
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sRoot, sRoot);
  const aRequests = [];
  const oProvider = {
    async *stream(oReq) {
      aRequests.push(oReq);
      if (aRequests.length === 1) {
        yield { toolCall: { id: 'c1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'sleep 0.4; echo first > a.txt; echo one', timeoutMs: 15000 }) } } };
        yield { toolCall: { id: 'c2', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'sleep 0.4; echo second > b.txt; echo two', timeoutMs: 15000 }) } } };
        yield { usage: { prompt_tokens: 10, completion_tokens: 5 } };
      } else {
        yield { textDelta: 'All done.' };
        yield { usage: { prompt_tokens: 20, completion_tokens: 5 } };
      }
    }
  };
  const aResults = [];
  const sReply = await executeTurn({
    session: oSession, provider: oProvider, task: 'Run both',
    onText() {}, onTool() {}, onMeter() {}, onResult: o => aResults.push(o)
  });
  assert.equal(sReply, 'All done.');
  assert.equal(aRequests.length, 2);
  assert.equal(aRequests[0].cacheKey, `thinloop:${path.basename(oSession.directory)}`);
  assert.equal(aResults.length, 2);
  assert.equal(aResults[0].stdout.trim(), 'one');
  assert.equal(aResults[1].stdout.trim(), 'two');
  const aSaved = await oSession.read();
  const aTools = aSaved.filter(m => m.role === 'tool');
  assert.deepEqual(aTools.map(m => m.tool_call_id), ['c1', 'c2']);
  assert.deepEqual(await conversationChanges(oSession), ['a.txt', 'b.txt']);
});

test('responsesProvider sends prompt_cache_key and Copilot sets X-Initiator for user vs agent turns', async t => {
  const aSeen = [];
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    const oUrl = new URL(sUrl);
    if (oUrl.pathname === '/models') {
      return Response.json({ data: [{ id: 'm1', supported_endpoints: ['/responses'] }] });
    }
    aSeen.push({ url: sUrl, headers: oInit.headers, body: JSON.parse(oInit.body) });
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{}}\n\n');
  });
  await Array.fromAsync(responsesProvider('m1', async () => ({ accessToken: 'tok' }), { url: 'https://example.test/responses' })
    .stream({ messages: [{ role: 'user', content: 'hi' }], tools: [shellTool], cacheKey: 'thinloop:abc' }));
  assert.equal(aSeen[0].body.prompt_cache_key, 'thinloop:abc');

  const oAdapter = copilotAdapter(tmpdir(), async () => 'tok');
  await Array.fromAsync(oAdapter.build('m1').stream({
    messages: [{ role: 'user', content: 'hello' }], tools: [shellTool], cacheKey: 'thinloop:xyz'
  }));
  await Array.fromAsync(oAdapter.build('m1').stream({
    messages: [{ role: 'user', content: 'hello' }, { role: 'tool', tool_call_id: '1', content: '{}' }], tools: [shellTool], cacheKey: 'thinloop:xyz'
  }));
  assert.equal(aSeen[1].headers['X-Initiator'], 'user');
  assert.equal(aSeen[1].body.prompt_cache_key, 'thinloop:xyz');
  assert.equal(aSeen[2].headers['X-Initiator'], 'agent');
});
