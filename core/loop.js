import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { addProjectScope } from './project-scope.js';
import { setTimeout as delay } from 'node:timers/promises';
import { runShell, shellTool } from '../tools/shell.js';
import { boundShellMessages, serializeShellResult } from '../tools/shell-result.js';
import { revealChildren, skillLine } from './discovery.js';
import { resolveShell } from '../tools/shell-backend.js';
import { flushPendingChanges, scheduleRecordChanges, snapshot } from './changes.js';
import { estimateTokens, estimateTokensWithAnchor, isContextOverflow, oDefaultCompaction, pruneToolOutputs, shouldPruneToolOutputs } from './compaction.js';

export function runTurn(oOptions) {
  return oOptions.session.turn(() => executeTurn(oOptions));
}

function transientStreamError(error) {
  if (/\b(?:quota|credits exhausted|usage.limit|402|429)\b/i.test(error.message)) return false;
  const code = error.cause?.code ?? error.code;
  return ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code) ||
    error.name === 'TimeoutError' || (!code && /^(fetch failed|terminated)$/.test(error.message)) ||
    /^(Responses stream interrupted\.|Incomplete completion: stream interrupted)$/.test(error.message) ||
    /^(?:Provider|Responses) HTTP (?:408|500|502|503|504)\b/.test(error.message);
}

// Retry only inference, before any tool calls from this response are dispatched.
async function readCompletion(provider, request, { onSummary, onText, onRetry, onStoppedText, onInferenceActivity, onInferenceEnd, signal }) {
  const backoff = [2000, 8000, 30000];
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let sText = '';
    let lastActivity = Date.now();
    let lastTick = lastActivity;
    let wokeAt = 0;
    const onActivity = () => { lastActivity = Date.now(); wokeAt = 0; };
    const watchdog = onRetry && setInterval(() => {
      const now = Date.now();
      // A large wall-clock jump means the OS slept; abort a silent socket quickly after wake.
      if (now - lastTick > 15000) wokeAt = now;
      lastTick = now;
      if (now - lastActivity >= 120000 || (wokeAt && now - wokeAt >= 15000 && lastActivity < wokeAt)) {
        controller.abort(new DOMException('Provider connection idle.', 'TimeoutError'));
      }
    }, 5000);
    try {
      const aCalls = [];
      let oUsage;
      attemptSignal.throwIfAborted();
      for await (const event of provider.stream({ ...request, signal: attemptSignal, onActivity })) {
        attemptSignal.throwIfAborted();
        onActivity();
        onInferenceActivity?.();
        if (event.summaryDelta) onSummary?.(event.summaryDelta);
        if (event.textDelta) { sText += event.textDelta; onText(event.textDelta); }
        if (event.toolCall) aCalls.push(event.toolCall);
        if (event.usage) oUsage = event.usage;
      }
      attemptSignal.throwIfAborted();
      return { aCalls, sText, oUsage };
    } catch (error) {
      if (signal?.aborted) {
        if (sText) await onStoppedText(sText);
        throw signal.reason;
      }
      if (!onRetry || !(controller.signal.aborted || transientStreamError(error))) throw error;
      if (attempt >= backoff.length) throw Object.assign(new Error('Model connection still unavailable.', { cause: error }), { code: 'RETRY_LATER' });
    } finally {
      clearInterval(watchdog);
      onInferenceEnd?.();
    }
    await onRetry(attempt + 1, backoff.length);
    await delay(backoff[attempt], undefined, { signal });
  }
}

export async function executeTurn({ session, provider, skills, instructions, task, userContent = null, resume = false, backend, prices, ephemeral = '', onText, onSummary, onRetry, beforeShell, onTool, onMeter, onResult, onPrune, onOverflow, takeSteering, onInferenceActivity, onInferenceEnd, canPrune, prepareCompaction, signal }) {
  const oUser = userContent ?? { content: task };
  const iStart = performance.now();
  let iInput = 0;
  let iOutput = 0;
  let iCached = 0;
  let bCachedKnown = false;
  let bUsageKnown = true;
  let bFinished = false;
  let iMeasuredAnchorTokens = 0; // provider-reported prompt size of the last accepted request
  let bOverflowCompactAttempted = false;
  let iContextBytes = 0;
  let textOnly = false;
  let sFinal = '';
  const sCacheKey = session.directory ? `thinloop:${path.basename(session.directory)}` : undefined;
  backend ??= await resolveShell();
  const bFallback = backend.kind !== 'bash';
  const tool = bFallback ? { ...shellTool, function: { ...shellTool.function,
    description: shellTool.function.description.replace('a Git Bash script', 'a native PowerShell script (Git Bash unavailable)') } } : shellTool;
  if (!resume) await session.append([{ role: 'user', ...oUser }]);
  let iEphemeralIndex = -1;
  let bFirstIteration = true;
  try {
    while (true) {
      signal?.throwIfAborted();
      const aTranscript = await session.read();
      const iBeforeShellLen = aTranscript.length;
      let aMessages = session.readModelContext ? await session.readModelContext(aTranscript) : aTranscript;
      aMessages = boundShellMessages(aMessages);
      if (prepareCompaction) {
        const oCompacted = await prepareCompaction(aMessages, { signal, anchorTokens: iMeasuredAnchorTokens });
        if (oCompacted?.compacted) {
          await session.saveModelContext(aTranscript, oCompacted.messages);
          aMessages = boundShellMessages(oCompacted.messages);
          iEphemeralIndex = -1;
        }
      }
      // Tier-1 prune runs once, before the turn's first inference, so the pruned
      // context is saved once and every later tool iteration reuses a stable prefix.
      // The transcript stays verbatim; only the model context gets the stubs.
      if (bFirstIteration) {
        bFirstIteration = false;
        const oPruned = pruneToolOutputs(aMessages, oDefaultCompaction.keepTokens);
        // Batch trigger: only persist when the one-off tail re-cache is clearly
        // outweighed — a whole keep-window of stale bulk, or a ceiling-crossing context.
        if (shouldPruneToolOutputs(aMessages, oPruned) && (!canPrune || await canPrune())) {
          await session.saveModelContext(aTranscript, oPruned.messages);
          onPrune?.({ prunedCount: oPruned.prunedCount, savedChars: oPruned.savedChars,
            beforeTokens: estimateTokens(aMessages), afterTokens: estimateTokens(oPruned.messages) });
          aMessages = oPruned.messages;
        }
      }
      // Ephemeral skill bodies (web slash-commands) ride along for this turn's
      // inference only — pinned to the turn's user message so tool iterations
      // keep a stable prefix for prompt caching.
      if (ephemeral) {
        if (iEphemeralIndex < 0) iEphemeralIndex = aMessages.findLastIndex(oMessage => oMessage.role === 'user');
        if (iEphemeralIndex >= 0 && iEphemeralIndex < aMessages.length) {
          const oTarget = aMessages[iEphemeralIndex];
          aMessages = [...aMessages.slice(0, iEphemeralIndex),
            { ...oTarget, content: `${oTarget.content ?? ''}\n\n${ephemeral}` },
            ...aMessages.slice(iEphemeralIndex + 1)];
        }
      }
      // Refresh the discovery header for older chats after editing a parent link.
      const header = aMessages[1];
      if (skills && header?.role === 'user' && !header.selection && typeof header.content === 'string') {
        const sections = header.content.split('\n\n');
        const index = sections.findIndex(section => section.startsWith('Skills:\n') && section.endsWith('SKILL.md'));
        if (index >= 0) {
          sections[index] = `Skills:\n${[...skills.values()].filter(skill => !skill.parent && skill.mode !== 'manual').map(skillLine).join('\n')}`;
          header.content = sections.join('\n\n');
        }
      }
      const system = aMessages[0];
      if (system?.role === 'system') {
        if (instructions) system.content += `\n\n${instructions}`;
        if (system.content.startsWith('Thinloop is ') && system.content.includes('one tool named powershell.')) {
          // Update only the old runtime's shell wording for inference; keep the saved transcript editable.
          const template = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
          system.content = system.content.replace('one tool named powershell.', 'one tool named shell.')
            .replace('each PowerShell invocation', 'each shell invocation')
            .replace(/^The shell runs Windows PowerShell[^\n]*/m, () => template.split(/\r?\n/)[2]);
        }
        if (bFallback) system.content = system.content.replace(/^The shell runs Git Bash on Windows[^\n]*/m,
          'Git Bash is unavailable. The shell runs native PowerShell on Windows; submit PowerShell syntax and invoke Windows CLIs on PATH directly.');
        else if (backend.powershell) {
          const sPs = backend.powershell;
          system.content = system.content.replace(
            /use `(?:pwsh|powershell)\.exe -NoProfile -Command - <<'EOF'` with a closing EOF on its own line \([^)]+\)\./,
            `use \`${sPs} -NoProfile -Command - <<'EOF'\` with a closing EOF on its own line.`
          );
        }
      }
      // Pasted images travel as OpenAI-style content parts; the transcript keeps a
      // compact { content, images } pair instead of duplicating the base64 payload.
      const aWire = addProjectScope(aMessages).map(({ images, selection, turnError, steer, shellOutput, ...message }) => {
        if (!images?.length) return message;
        if (textOnly) return { ...message, content: `${message.content || ''}\n[${images.length} earlier image(s) unavailable to this text-only model]` };
        return { ...message, content: [
          ...(message.content ? [{ type: 'text', text: message.content }] : []),
          ...images.map(image => ({ type: 'image_url', image_url: { url: image.url } }))
        ] };
      });
      iContextBytes = Buffer.byteLength(JSON.stringify(aWire));
      const completion = await readCompletion(provider, { messages: aWire, tools: [tool], showSummary: Boolean(onSummary), cacheKey: sCacheKey },
        { onSummary, onText, signal, onInferenceActivity, onInferenceEnd,
          onStoppedText: content => session.append([{ role: 'assistant', content }]),
          onRetry: onRetry && (async (...args) => { bUsageKnown = false; await onRetry(...args); }) }).catch(async error => {
          // A request the provider rejected outright as too long: compact the context once
          // and let the loop retry the same inference against the shrunken model context.
          if (isContextOverflow(error) && !bOverflowCompactAttempted && prepareCompaction) {
            bOverflowCompactAttempted = true;
            const oCompacted = await prepareCompaction(aMessages, { signal, force: true }).catch(() => null);
            if (oCompacted?.compacted) {
              await onOverflow?.(error.message);
              await session.saveModelContext(aTranscript, oCompacted.messages);
              aMessages = boundShellMessages(oCompacted.messages);
              iEphemeralIndex = -1;
              return null; // next loop iteration rebuilds the wire format from the compacted context
            }
            throw error;
          }
          // Only retry a rejected request, never a partial stream or a new image prompt.
          if (error.code !== 'TEXT_ONLY' || textOnly || !aMessages.some(m => m.images?.length)) throw error;
          if (aMessages.findLast(m => m.role === 'user')?.images?.length) {
            throw new Error('This model accepts text only. Choose a vision model to use the attached images.');
          }
          textOnly = true;
          return null;
        });
      if (!completion) continue;
      const { aCalls, sText, oUsage } = completion;
      if (Number.isFinite(oUsage?.prompt_tokens)) iMeasuredAnchorTokens = oUsage.prompt_tokens;
      if (Number.isFinite(oUsage?.prompt_tokens) && Number.isFinite(oUsage?.completion_tokens)) {
        iInput += oUsage.prompt_tokens;
        iOutput += oUsage.completion_tokens;
        const iStepCached = oUsage.cached_tokens ?? oUsage.prompt_tokens_details?.cached_tokens ?? oUsage.cache_read_input_tokens;
        if (Number.isFinite(iStepCached)) { iCached += iStepCached; bCachedKnown = true; }
      } else bUsageKnown = false;
      const aBatch = [{ role: 'assistant', content: sText || null, ...(aCalls.length && { tool_calls: aCalls }) }];
      if (aCalls.length) onInferenceActivity?.();
      if (aCalls.length > 1) {
        // Run independent calls emitted in a single assistant turn concurrently,
        // taking one workspace snapshot around the whole batch.
        const bHasWorkspace = Boolean(session.workspace && session.directory);
        let oBefore = null;
        if (bHasWorkspace) {
          await flushPendingChanges(session.workspace);
          oBefore = await snapshot(session.workspace, path.join(session.directory, 'jobs', 'batch')).catch(() => null);
        }
        let sLastJob = null;
        let oBeforeChain = Promise.resolve();
        const aJobs = [];
        const aResults = await Promise.all(aCalls.map(async (oCall, iIndex) => {
          let oResult;
          try {
            signal?.throwIfAborted();
            if (oCall.function.name !== tool.function.name) throw new Error(`Unknown tool: ${oCall.function.name}`);
            const oArgs = JSON.parse(oCall.function.arguments);
            onTool(oArgs.command);
            const onLaunch = beforeShell && ((command, jobId) => {
              aJobs[iIndex] = { id: oCall.id, command, jobId };
              const next = oBeforeChain.then(() => beforeShell(command, jobId, aBatch, iBeforeShellLen, aJobs.filter(Boolean)));
              oBeforeChain = next.catch(() => {});
              return next;
            });
            oResult = await runShell(oArgs, session, backend, signal, onLaunch, { trackChanges: false });
            if (oResult.jobDirectory) sLastJob = oResult.jobDirectory;
          } catch (oError) {
            oResult = { error: oError.message };
          }
          revealChildren(oResult, skills);
          return oResult;
        }));
        if (oBefore && sLastJob) scheduleRecordChanges(session.workspace, sLastJob, oBefore);
        for (let i = 0; i < aCalls.length; i++) {
          const oResult = aResults[i];
          aBatch.push({ role: 'tool', tool_call_id: aCalls[i].id, content: serializeShellResult(oResult) });
          onResult?.(oResult);
        }
      } else {
        for (const oCall of aCalls) {
          let oResult;
          try {
            signal?.throwIfAborted();
            if (oCall.function.name !== tool.function.name) throw new Error(`Unknown tool: ${oCall.function.name}`);
            const oArgs = JSON.parse(oCall.function.arguments);
            onTool(oArgs.command);
            oResult = await runShell(oArgs, session, backend, signal,
              beforeShell && ((command, jobId) => beforeShell(command, jobId, aBatch, iBeforeShellLen)),
              { deferChanges: true });
          } catch (oError) {
            oResult = { error: oError.message };
          }
          revealChildren(oResult, skills);
          aBatch.push({ role: 'tool', tool_call_id: oCall.id, content: serializeShellResult(oResult) });
          onResult?.(oResult);
        }
      }
      await session.append(aBatch);
      signal?.throwIfAborted();
      onInferenceEnd?.();
      const aSteering = takeSteering?.() ?? [];
      if (aSteering.some(task => task.images?.length)) textOnly = false;
      if (aSteering.length) await session.append(aSteering.map(task => ({
        role: 'user', ...(typeof task === 'string' ? { content: task } : task), steer: true
      })));
      if (!aCalls.length && !aSteering.length) { sFinal = sText; break; }
    }
    bFinished = true;
  } catch (error) {
    bUsageKnown = false;
    if (signal?.aborted) await session.append([{ role: 'assistant', content: 'Stopped by user.' }]);
    throw error;
  } finally {
    onInferenceEnd?.();
    if (session.workspace) await flushPendingChanges(session.workspace).catch(() => {});
    const oMeter = {
      status: bFinished ? 'completed' : signal?.aborted ? 'stopped' : 'failed', contextBytes: iContextBytes,
      inputTokens: bUsageKnown ? iInput : null, outputTokens: bUsageKnown ? iOutput : null,
      cachedInputTokens: bUsageKnown && bCachedKnown ? iCached : null,
      cacheHitRatio: bUsageKnown && bCachedKnown && iInput > 0 ? Math.round(100 * iCached / iInput) / 100 : null,
      estimatedUsd: bUsageKnown && prices ? (iInput * prices.input + iOutput * prices.output) / 1e6 : null,
      elapsedMs: Math.round(performance.now() - iStart)
    };
    await session.recordMeter(oMeter);
    onMeter(oMeter);
  }
  return sFinal;
}
