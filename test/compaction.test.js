import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compactMessages,
  extractCompactedSummary,
  findCompactionBoundary,
  findLowQuotaWindow,
  pruneToolOutputs,
  resolveVendorCompaction
} from '../core/compaction.js';
import { createSession, openSession } from '../core/session.js';
import { startWeb } from '../web/server.js';

test('vendor compaction defaults enable Codex and OpenCode Go and disable GitHub Copilot', () => {
  assert.deepEqual(resolveVendorCompaction(), {
    'openai-responses': true,
    'opencode-go': true,
    copilot: false
  });
  assert.deepEqual(resolveVendorCompaction({ copilot: true, 'openai-responses': false }), {
    'openai-responses': false,
    'opencode-go': true,
    copilot: true
  });
});

test('pruneToolOutputs stubs bulky older tool outputs while preserving recent budget and tool calls', () => {
  const sBigOut = 'x'.repeat(2000);
  const aMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'inspect repo' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: sBigOut },
    { role: 'user', content: 'follow up' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'shell', arguments: '{"command":"pwd"}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: sBigOut }
  ];
  const oRes = pruneToolOutputs(aMessages, 700, { minPruneChars: 500 });
  assert.equal(oRes.prunedCount, 1);
  assert.equal(oRes.messages[3].content, '[Output pruned: shell (2000 chars)]');
  assert.equal(oRes.messages[2].tool_calls[0].function.arguments, '{"command":"ls"}');
  assert.equal(oRes.messages[6].content, sBigOut, 'recent tool output within keepTokens stays verbatim');
});

test('findCompactionBoundary never splits single or parallel tool_calls from tool results and keeps oversized turns intact', () => {
  const aParallel = [
    { role: 'system', content: 'immutable system prompt' },
    { role: 'user', content: 'Skills:\nplaywright | ... | C:\\skills\\playwright\\SKILL.md' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'run parallel checks' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'p1', type: 'function', function: { name: 'shell', arguments: '{"command":"a"}' } },
        { id: 'p2', type: 'function', function: { name: 'shell', arguments: '{"command":"b"}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'p1', content: 'r'.repeat(1200) },
    { role: 'tool', tool_call_id: 'p2', content: 's'.repeat(1200) }
  ];

  // Budget smaller than the parallel tool results: must snap backward to the clean user message before the tool batch.
  const oSplit = findCompactionBoundary(aParallel, 200);
  assert.equal(oSplit.prefix.length, 2);
  assert.equal(oSplit.toSummarize.length, 2);
  assert.equal(oSplit.toKeep[0].role, 'user');
  assert.equal(oSplit.toKeep[0].content, 'run parallel checks');
  assert.equal(oSplit.toKeep.length, 4, 'assistant tool_calls and both tool results stay together');

  // Oversized single turn after prefix: nothing to summarize, does not crash or split.
  const aSingleHuge = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'huge'.repeat(3000) }
  ];
  const oSingle = findCompactionBoundary(aSingleHuge, 100);
  assert.equal(oSingle.toSummarize.length, 0);
  assert.equal(oSingle.toKeep.length, 1);
});

test('compactMessages keeps system prefix byte-for-byte identical and rolls previous summaries forward', async () => {
  const sSystem = 'Thinloop static system prompt v1';
  const aCalls = [];
  const oProvider = {
    async *stream({ messages }) {
      aCalls.push(messages);
      yield { textDelta: `## 1. User Goal & Hard Constraints\nGoal #${aCalls.length}\n## 2. Key Decisions & Findings\nDecided\n## 3. Files Modified / Inspected\nfoo.js\n## 4. Current State & Exact Next Steps\nNext` };
      yield { usage: { prompt_tokens: 100, completion_tokens: 40 } };
    }
  };
  const aInitial = [
    { role: 'system', content: sSystem },
    { role: 'user', content: 'Constraint: keep API backward compatible. ' + 'a'.repeat(1200) },
    { role: 'assistant', content: 'Understood. ' + 'b'.repeat(1200) },
    { role: 'user', content: 'recent turn' },
    { role: 'assistant', content: 'recent reply' }
  ];
  const oFirst = await compactMessages(aInitial, oProvider, { keepTokens: 80 });
  assert.equal(oFirst.compacted, true);
  assert.equal(oFirst.summarized, true);
  assert.equal(oFirst.messages[0].content, sSystem);
  assert.match(oFirst.messages[1].content, /^<compacted_history>/);
  assert.ok(extractCompactedSummary(oFirst.messages[1]).includes('Goal #1'));

  // Add more messages and compact a second time: previous summary must be passed into the prompt and replaced (not nested).
  const aNext = [
    ...oFirst.messages,
    { role: 'user', content: 'more work ' + 'c'.repeat(1200) },
    { role: 'assistant', content: 'more done ' + 'd'.repeat(1200) },
    { role: 'user', content: 'latest prompt' }
  ];
  const oSecond = await compactMessages(aNext, oProvider, { keepTokens: 40 });
  assert.equal(aCalls.length, 2);
  assert.match(aCalls[1][1].content, /Previous compacted summary/);
  assert.match(aCalls[1][1].content, /Goal #1/);
  assert.equal(oSecond.messages[0].content, sSystem);
  assert.equal(oSecond.messages.filter(m => extractCompactedSummary(m) !== null).length, 1);
  assert.ok(extractCompactedSummary(oSecond.messages[1]).includes('Goal #2'));
});

test('findLowQuotaWindow triggers when remaining quota is between >0% and thresholdPercent', () => {
  const aUsage = [
    { id: 'openai-responses', windows: [{ label: '5 hour', remaining: 7, reset: 999 }, { label: 'Weekly', remaining: 60, reset: 1999 }] },
    { id: 'copilot', windows: [{ label: 'Coding', remaining: 50, reset: 999 }] },
    { id: 'opencode-go', windows: [{ label: '5 hour', remaining: 0, reset: 999 }] }
  ];
  assert.equal(findLowQuotaWindow(aUsage, 'openai-responses', 8)?.label, '5 hour');
  assert.equal(findLowQuotaWindow(aUsage, 'copilot', 8), null);
  assert.equal(findLowQuotaWindow(aUsage, 'opencode-go', 8), null, '0% remaining means already exhausted');
});

test('model context survives reopening and appending but does not mask transcript edits or undone turns', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-compact-session-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sHome, sHome);
  await oSession.append([{ role: 'user', content: 'Original prompt' }, { role: 'assistant', content: 'Original reply' }]);
  const aOriginal = await oSession.read();
  const oFollowup = { role: 'user', content: 'Follow-up' };
  const aCompacted = [aOriginal[0], { role: 'user', content: '<compacted_history>Summary</compacted_history>' }, oFollowup];
  await oSession.turn(async () => {
    await oSession.append([oFollowup]);
    await oSession.saveModelContext(await oSession.read(), aCompacted);
  });
  const oReloaded = openSession(oSession.directory, sHome);
  const oReply = { role: 'assistant', content: 'Follow-up reply' };
  await oReloaded.append([oReply]);
  assert.deepEqual(await oReloaded.readModelContext(), [...aCompacted, oReply]);
  assert.deepEqual(await oReloaded.read(), [...aOriginal, oFollowup, oReply]);

  const aEdited = await oReloaded.read();
  aEdited[1].content = 'Edited original prompt';
  await oReloaded.replace(aEdited);
  assert.deepEqual(await oReloaded.readModelContext(), aEdited);
  await oReloaded.undo();
  assert.deepEqual(await oReloaded.readModelContext(), aOriginal);
});

test('web server persists per-vendor cold-start compaction setting and runs compaction once when quota is low', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-compact-web-'));
  let iStreamCalls = 0;
  let bSawSummaryPrompt = false;
  const aInferenceRequests = [];
  const oProvider = {
    async *stream({ messages }) {
      iStreamCalls++;
      if (messages[0]?.role === 'system' && messages[0].content.includes('compacting an ongoing coding-agent conversation')) {
        bSawSummaryPrompt = true;
        yield { textDelta: '## 1. User Goal & Hard Constraints\nStay fast\n## 2. Key Decisions & Findings\nOK\n## 3. Files Modified / Inspected\nnone\n## 4. Current State & Exact Next Steps\nContinue' };
        return;
      }
      aInferenceRequests.push(messages);
      yield { textDelta: 'All good.' };
      yield { usage: { prompt_tokens: 50, completion_tokens: 10 } };
    }
  };
  const iReset = Date.now() + 60_000;
  const oService = await startWeb({
    home: sHome, cwd: sHome, port: 0, model: 'fixture',
    provider: oProvider,
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: 6, reset: iReset }] }],
    updateStatus: async () => null
  });
  t.after(async () => {
    oService.server.closeAllConnections();
    await new Promise(resolve => oService.server.close(resolve));
    await rm(sHome, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (sAction, oFields = {}) => {
    const oUrl = new URL(oService.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: sAction, project: sHome, ...oFields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  const oState1 = await call('state');
  assert.deepEqual(oState1.coldStartCompaction, { 'openai-responses': true, 'opencode-go': true, copilot: false });

  const oToggled = await call('cold-start-compaction', { provider: 'copilot', enabled: true });
  assert.equal(oToggled.coldStartCompaction.copilot, true);

  // Seed a session large enough (>20k est tokens) so the low-quota trigger compacts before the turn runs.
  const oSession = await createSession(sHome, path.join(sHome, 'sessions'));
  await oSession.append([
    { role: 'user', content: 'old context ' + 'a'.repeat(50000), images: [{ url: 'data:image/png;base64,AAAA' }] },
    { role: 'assistant', content: 'old reply ' + 'b'.repeat(50000) }
  ]);
  const aBefore = await oSession.read();
  const sSessionId = path.basename(oSession.directory);
  // Reload via a fresh server instance to pick up the seeded session and verify persisted setting.
  oService.server.closeAllConnections();
  await new Promise(resolve => oService.server.close(resolve));
  const oService2 = await startWeb({
    home: sHome, cwd: sHome, port: 0, model: 'fixture',
    provider: oProvider,
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: 6, reset: iReset }] }],
    updateStatus: async () => null
  });
  t.after(async () => {
    oService2.server.closeAllConnections();
    await new Promise(resolve => oService2.server.close(resolve));
  });
  const call2 = async (sAction, oFields = {}) => {
    const oUrl = new URL(oService2.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: sAction, project: sHome, ...oFields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };
  const oState2 = await call2('state');
  assert.equal(oState2.coldStartCompaction.copilot, true, 'per-vendor setting persists across restart');

  await call2('send', { id: sSessionId, task: 'Continue work' });
  for (let i = 0; i < 60; i++) {
    const oDet = await call2('detail', { id: sSessionId });
    if (!oDet.busy && oDet.status === 'Completed') break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(bSawSummaryPrompt, true, 'low quota triggered pre-reset compaction');
  assert.equal(iStreamCalls, 2, 'one compaction call + one normal inference call');
  const aAfter = await oSession.read();
  assert.deepEqual(aAfter.slice(0, aBefore.length), aBefore, 'original transcript and attachment are intact');
  assert.equal(aAfter.at(-1).content, 'All good.');
  assert.ok(aInferenceRequests[0].some(m => extractCompactedSummary(m) !== null), 'only the model context includes the summary');
  assert.ok(!aInferenceRequests[0].some(m => m.content === aBefore[1].content));
  const oDetail = await call2('detail', { id: sSessionId });
  assert.deepEqual(oDetail.messages, aAfter);
  assert.equal(oDetail.turns.at(-1).userIndex, aBefore.length);
  const oExport = await call2('export-conversations', { ids: [sSessionId] });
  assert.deepEqual(oExport.conversations[0].messages, aAfter);

  // A second turn in the same quota window must NOT compact again.
  bSawSummaryPrompt = false;
  await call2('send', { id: sSessionId, task: 'Follow up' });
  for (let i = 0; i < 60; i++) {
    const oDet = await call2('detail', { id: sSessionId });
    if (!oDet.busy && oDet.status === 'Completed') break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(bSawSummaryPrompt, false, 'should only compact once per quota window');
  assert.ok(aInferenceRequests[1].some(m => extractCompactedSummary(m) !== null), 'subsequent turns still use the summary');
});
