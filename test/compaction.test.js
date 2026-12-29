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
  resolveVendorCompaction,
  shouldPruneToolOutputs,
  estimateTokens,
  estimateTokensWithAnchor,
  findAnchorIndex,
  isContextOverflow
} from '../core/compaction.js';
import { executeTurn } from '../core/loop.js';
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
    { id: 'openai-responses', windows: [{ label: '5 hour', remaining: 4, reset: 999 }, { label: 'Weekly', remaining: 60, reset: 1999 }] },
    { id: 'copilot', windows: [{ label: 'Coding', remaining: 50, reset: 999 }] },
    { id: 'opencode-go', windows: [{ label: '5 hour', remaining: 0, reset: 999 }] }
  ];
  assert.equal(findLowQuotaWindow(aUsage, 'openai-responses')?.label, '5 hour');
  assert.equal(findLowQuotaWindow(aUsage, 'copilot'), null);
  assert.equal(findLowQuotaWindow(aUsage, 'opencode-go'), null, '0% remaining means already exhausted');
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

test('undoing a stopped workbench turn restores the previous compacted prefix', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-compact-edit-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const session = await createSession(home, home);
  await session.append([{ role: 'user', content: 'Earlier prompt' }, { role: 'assistant', content: 'Earlier reply' }]);
  const original = await session.read();
  const compacted = [original[0], { role: 'user', content: '<compacted_history>Previous prefix</compacted_history>' }];
  await session.saveModelContext(original, compacted);
  await session.workbenchTurn({ task: 'Mistake' }, null, async () => {
    await session.append([{ role: 'user', content: 'Mistake' }, { role: 'assistant', content: 'Stopped by user.' }]);
    await session.saveModelContext(await session.read(), [{ role: 'user', content: 'A different compacted prefix' }]);
  });
  await session.undo();
  const replacement = { role: 'user', content: 'Correction' };
  await session.append([replacement]);
  assert.deepEqual(await session.readModelContext(), [...compacted, replacement]);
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
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: 4, reset: iReset }] }],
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
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: 4, reset: iReset }] }],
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

test('executeTurn prunes bulky old tool outputs once per turn into the model context, transcript stays verbatim', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-prune-loop-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sHome, sHome);
  const sBulky = 'x'.repeat(22000); // 3x outputs => ~66k saved chars clears the 15k-token batch trigger
  // Seed history: one bulky tool output well outside the recent keep window, plus recent turns.
  await oSession.append([
    { role: 'user', content: 'inspect big file' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'cat big.txt', timeoutMs: 15000 }) } }] },
    { role: 'tool', tool_call_id: 'call1', content: sBulky },
    { role: 'assistant', content: 'done inspecting' },
    { role: 'user', content: 'inspect again' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call9', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'cat big2.txt', timeoutMs: 15000 }) } }] },
    { role: 'tool', tool_call_id: 'call9', content: sBulky },
    { role: 'assistant', content: 'done again' },
    { role: 'user', content: 'inspect more' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call3', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'cat big3.txt', timeoutMs: 15000 }) } }] },
    { role: 'tool', tool_call_id: 'call3', content: sBulky },
    { role: 'assistant', content: 'done more' },
    // Recent window must exceed keepTokens so the bulky outputs land outside it.
    { role: 'user', content: 'recent prompt ' + 'y'.repeat(50000) },
    { role: 'assistant', content: 'recent reply ' + 'z'.repeat(15000) }
  ]);
  const aBefore = await oSession.read();
  const aRequests = [];
  let iInferenceCalls = 0;
  const oProvider = {
    async *stream(oReq) {
      aRequests.push(oReq);
      iInferenceCalls++;
      if (iInferenceCalls === 1) {
        yield { toolCall: { id: 'call2', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'echo hi', timeoutMs: 15000 }) } } };
        yield { usage: { prompt_tokens: 10, completion_tokens: 5 } };
      } else {
        yield { textDelta: 'Finished.' };
        yield { usage: { prompt_tokens: 10, completion_tokens: 5 } };
      }
    }
  };
  const aPrunes = [];
  await executeTurn({ session: oSession, provider: oProvider, task: 'continue', backend: { kind: 'bash', executable: 'bash' },
    onTool: () => {}, onText: () => {}, onMeter: () => {}, onPrune: o => aPrunes.push(o) });
  // The cache-break notice fires once, before the turn's first inference.
  assert.equal(aPrunes.length, 1);
  assert.equal(aPrunes[0].prunedCount, 3);
  assert.ok(aPrunes[0].afterTokens < aPrunes[0].beforeTokens - 10000);
  // Transcript keeps the bulky output verbatim.
  const aAfter = await oSession.read();
  assert.equal(aAfter.find(m => m.role === 'tool' && m.tool_call_id === 'call1')?.content, sBulky, 'transcript stays verbatim');
  // Both inference requests used the pruned model context: the bulky output is stubbed,
  // the tool call arguments are preserved, and the stub is byte-identical across iterations.
  const aToolMsgs1 = aRequests[0].messages.filter(m => m.role === 'tool' && m.tool_call_id === 'call1');
  const aToolMsgs2 = aRequests[1]?.messages?.filter(m => m.role === 'tool' && m.tool_call_id === 'call1') ?? [];
  assert.equal(aToolMsgs1.length, 1);
  assert.match(aToolMsgs1[0].content, /^\[Output pruned: shell \(\d+ chars\)\]$/);
  if (aToolMsgs2.length) assert.equal(aToolMsgs2[0].content, aToolMsgs1[0].content, 'stable prefix across tool iterations');
  // The tool call that produced it is still visible to the model.
  assert.ok(aRequests[0].messages.some(m => Array.isArray(m.tool_calls) && m.tool_calls.some(c => c.id === 'call1')));
});

test('executeTurn skips pruning when savings do not clear the re-cache threshold', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-prune-gate-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sHome, sHome);
  const sModest = 'z'.repeat(1200); // > minPruneChars but far below the batch trigger
  await oSession.append([
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'cat small.txt', timeoutMs: 15000 }) } }] },
    { role: 'tool', tool_call_id: 'call1', content: sModest },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: 'recent ' + 'y'.repeat(6000) },
    { role: 'assistant', content: 'ok' }
  ]);
  const aBefore = await oSession.read();
  const oProvider = {
    async *stream() {
      yield { textDelta: 'Fine.' };
      yield { usage: { prompt_tokens: 10, completion_tokens: 5 } };
    }
  };
  const aPrunes = [];
  await executeTurn({ session: oSession, provider: oProvider, task: 'go', backend: { kind: 'bash', executable: 'bash' },
    onTool: () => {}, onText: () => {}, onMeter: () => {}, onPrune: o => aPrunes.push(o) });
  assert.equal(aPrunes.length, 0, 'below the batch trigger no prune notice fires');
  // No pruning persisted: the model context equals the transcript (no compacted-context.json content used).
  const aCtx = await oSession.readModelContext();
  assert.equal(aCtx.find(m => m.role === 'tool' && m.tool_call_id === 'call1')?.content, sModest, 'small savings keep the prefix untouched');
});

test('shouldPruneToolOutputs batch and ceiling triggers', () => {
  const oSystem = { role: 'system', content: 'sys' };
  const oOldTool = { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(4000) };
  const aMessages = [oSystem,
    { role: 'user', content: 'a' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    oOldTool,
    { role: 'assistant', content: 'b' },
    { role: 'user', content: 'recent' }
  ];
  const oSmall = { savedChars: 1200 };   // ~300 tokens prunable — drip
  const oBatch = { savedChars: 60000 };  // ~15k tokens prunable — full batch
  // Small drip: never fires, regardless of context size.
  assert.equal(shouldPruneToolOutputs(aMessages, oSmall), false);
  assert.equal(shouldPruneToolOutputs([...aMessages, { role: 'user', content: 'c'.repeat(240000) }], oSmall), false,
    'ceiling-crossing context still ignores drip savings');
  // Full batch fires below the ceiling.
  assert.equal(shouldPruneToolOutputs(aMessages, oBatch), true);
  // Ceiling: 60k+ context fires on a third of a keep-window (5k tokens / 20k chars).
  const aHuge = [...aMessages, { role: 'user', content: 'c'.repeat(240000) }];
  assert.equal(shouldPruneToolOutputs(aHuge, { savedChars: 20000 }), true);
  assert.equal(shouldPruneToolOutputs(aHuge, { savedChars: 1200 }), false);
});

test('isContextOverflow matches provider context-length rejections and ignores other errors', () => {
  assert.equal(isContextOverflow(new Error('Responses HTTP 400 (context_length_exceeded). Check sign-in, subscription and model.')), true);
  assert.equal(isContextOverflow(new Error('This model\'s maximum context length is 8192 tokens.')), true);
  assert.equal(isContextOverflow(new Error('prompt is too long: 21312 tokens > 8192 maximum')), true);
  assert.equal(isContextOverflow(new Error('The context window is full, reduce input.')), true);
  assert.equal(isContextOverflow(new Error('Responses HTTP 401. Check sign-in.')), false);
  assert.equal(isContextOverflow(new Error('Model connection still unavailable.')), false);
  assert.equal(isContextOverflow(null), false);
});

test('estimateTokensWithAnchor prefers the measured prompt size and scales the tail by the observed correction', () => {
  const aMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'a'.repeat(4000) },
    { role: 'assistant', content: 'b'.repeat(1000) },
    { role: 'user', content: 'new work' }
  ];
  const iPlain = estimateTokens(aMessages);
  assert.equal(findAnchorIndex(aMessages), 3);
  // No anchor: identical to the plain estimate.
  assert.equal(estimateTokensWithAnchor(aMessages, 0), iPlain);
  // Code is denser than chars/4, so a provider-reported count for the prefix is usually higher.
  const iAnchor = estimateTokens(aMessages.slice(0, 3));
  const iMeasured = Math.round(iAnchor * 1.2);
  const iWithAnchor = estimateTokensWithAnchor(aMessages, iMeasured);
  assert.ok(iWithAnchor > iPlain - 2 && iWithAnchor < iPlain + iMeasured, 'anchor estimate stays proportionate');
  assert.equal(estimateTokensWithAnchor([], 500), 0);
});

test('executeTurn compacts once and retries when the provider rejects the request as too long', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-overflow-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sHome, sHome);
  // Seed a context large enough that compaction has something to summarize.
  await oSession.append([
    { role: 'user', content: 'inspect ' + 'a'.repeat(3000) },
    { role: 'assistant', content: 'looked ' + 'b'.repeat(3000) },
    { role: 'user', content: 'more ' + 'c'.repeat(3000) },
    { role: 'assistant', content: 'done ' + 'd'.repeat(3000) }
  ]);
  const aRequests = [];
  let iCalls = 0;
  let iForcedCompactions = 0;
  const oProvider = {
    async *stream(oReq) {
      aRequests.push(oReq);
      iCalls++;
      if (iCalls === 1) {
        // First inference is rejected outright for exceeding the context window.
        throw new Error('Responses HTTP 400 (context_length_exceeded). Check sign-in, subscription and model.');
      }
      yield { textDelta: 'Recovered.' };
      yield { usage: { prompt_tokens: 40, completion_tokens: 8, cached_tokens: 30 } };
    }
  };
  const prepareCompaction = async (aMessages, oOpts = {}) => {
    if (oOpts.force) iForcedCompactions++;
    return { compacted: true, messages: [aMessages[0], { role: 'user', content: '<compacted_history>Summary</compacted_history>' }] };
  };
  const aOverflowNotices = [];
  const sReply = await executeTurn({ session: oSession, provider: oProvider, task: 'continue',
    backend: { kind: 'bash', executable: 'bash' }, prepareCompaction,
    onTool: () => {}, onText: () => {}, onMeter: () => {}, onOverflow: sMessage => aOverflowNotices.push(sMessage) });
  assert.equal(sReply, 'Recovered.');
  assert.equal(iForcedCompactions, 1, 'overflow forces exactly one compaction');
  assert.equal(aOverflowNotices.length, 1, 'overflow notice fires once');
  assert.equal(aRequests.length, 2, 'the inference is retried once after compaction');
  // The retry used the compacted model context while the transcript kept every message.
  assert.ok(aRequests[1].messages.some(m => typeof m.content === 'string' && m.content.startsWith('<compacted_history>')));
  const aAfter = await oSession.read();
  assert.ok(aAfter.every(m => !m.turnError), 'no turn error is recorded');
});

test('executeTurn records the cache hit ratio on the meter', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-cache-ratio-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oSession = await createSession(sHome, sHome);
  const oProvider = {
    async *stream() {
      yield { textDelta: 'Done.' };
      yield { usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 75 } };
    }
  };
  const aMeters = [];
  await executeTurn({ session: oSession, provider: oProvider, task: 'go',
    backend: { kind: 'bash', executable: 'bash' },
    onTool: () => {}, onText: () => {}, onMeter: o => aMeters.push(o) });
  assert.equal(aMeters[0].cacheHitRatio, 0.75);
});

test('background precompute is held at 12% quota and swapped in at the 5% trigger without a second summarize call', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-precompute-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  let iQuotaPercent = 12;
  let iSummaryCalls = 0;
  const aInferenceRequests = [];
  const oProvider = {
    async *stream({ messages }) {
      if (messages[0]?.role === 'system' && messages[0].content.includes('compacting an ongoing coding-agent conversation')) {
        iSummaryCalls++;
        yield { textDelta: '## 1. User Goal & Hard Constraints\\nPrecompute goal\\n## 2. Key Decisions & Findings\\nOK\\n## 3. Files Modified / Inspected\\nnone\\n## 4. Current State & Exact Next Steps\\nContinue' };
        return;
      }
      aInferenceRequests.push(messages);
      yield { textDelta: 'Answered.' };
      yield { usage: { prompt_tokens: 60, completion_tokens: 10 } };
    }
  };
  const oService = await startWeb({ home: sHome, cwd: sHome, port: 0, model: 'fixture', provider: oProvider,
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: iQuotaPercent, reset: Date.now() + 60000 }] }],
    updateStatus: async () => null });
  t.after(async () => { oService.server.closeAllConnections(); await new Promise(r => oService.server.close(r)); });
  const oSession = await createSession(sHome, path.join(sHome, 'sessions'));
  await oSession.append([
    { role: 'user', content: 'big turn 1 ' + 'a'.repeat(50000) },
    { role: 'assistant', content: 'big reply ' + 'b'.repeat(50000) }
  ]);
  const sId = path.basename(oSession.directory);
  // Restart so the server restores the seeded session (same pattern as the cold-start test).
  oService.server.closeAllConnections();
  await new Promise(r => oService.server.close(r));
  const oService2 = await startWeb({ home: sHome, cwd: sHome, port: 0, model: 'fixture', provider: oProvider,
    usage: async () => [{ id: 'openai-responses', windows: [{ label: '5 hour', remaining: iQuotaPercent, reset: Date.now() + 60000 }] }],
    updateStatus: async () => null });
  t.after(async () => { oService2.server.closeAllConnections(); await new Promise(r => oService2.server.close(r)); });
  const oUrl2 = new URL(oService2.url);
  const call = async (sAction, oFields = {}) => {
    const oRes = await fetch(`${oUrl2.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl2.hash.slice(1)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: sAction, project: sHome, ...oFields }) });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };
  const waitComplete = async () => {
    for (let i = 0; i < 80; i++) { const d = await call('detail', { id: sId }); if (!d.busy && d.status === 'Completed') break; await new Promise(r => setTimeout(r, 50)); }
  };
  // Turn 1 at 12%: above the 5% trigger, inside the draining band (5-30%). After the turn
  // completes, the idle scheduler precomputes the summary and holds it.
  await call('send', { id: sId, task: 'continue turn one' });
  await waitComplete();
  await new Promise(r => setTimeout(r, 300)); // let the detached precompute finish
  assert.equal(iSummaryCalls, 1, 'the background precompute ran exactly once');
  // Quota falls to 4%: the next turn's 5% trigger swaps the held summary in —
  // no second summarize call, so the quota-scarce moment is nearly free.
  iQuotaPercent = 4;
  await call('send', { id: sId, task: 'turn two under low quota' });
  await waitComplete();
  assert.equal(iSummaryCalls, 1, 'the held summary is swapped in without re-summarizing');
  assert.ok(aInferenceRequests.at(-1).some(m => typeof m.content === 'string' && m.content.includes('Precompute goal')),
    'the swapped-in context carries the precomputed summary');
  const aAfter = await oSession.read();
  assert.ok(aAfter.some(m => m.role === 'user' && m.content === 'turn two under low quota'), 'transcript keeps both turns verbatim');
});
