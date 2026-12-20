import { readFile } from 'node:fs/promises';
import { runShell, shellTool } from '../tools/shell.js';
import { resolveShell } from '../tools/shell-backend.js';

export function runTurn(oOptions) {
  return oOptions.session.turn(() => executeTurn(oOptions));
}

async function executeTurn({ session, provider, task, userContent = null, resume = false, backend, prices, ephemeral = '', onText, onTool, onMeter, onResult, takeSteering, signal }) {
  const oUser = userContent ?? { content: task };
  const iStart = performance.now();
  let iInput = 0;
  let iOutput = 0;
  let bUsageKnown = true;
  let bFinished = false;
  let iContextBytes = 0;
  let sFinal = '';
  backend ??= await resolveShell();
  const bFallback = backend.kind !== 'bash';
  const tool = bFallback ? { ...shellTool, function: { ...shellTool.function,
    description: shellTool.function.description.replace('a Git Bash script', 'a native PowerShell script (Git Bash unavailable)') } } : shellTool;
  if (!resume) await session.append([{ role: 'user', ...oUser }]);
  try {
    while (true) {
      signal?.throwIfAborted();
      let aMessages = await session.read();
      // One-shot skill bodies ride along for this turn's inference only —
      // visible across the turn's tool iterations, never saved to the transcript.
      if (ephemeral) aMessages = [...aMessages.slice(0, -1),
        { ...aMessages.at(-1), content: `${aMessages.at(-1).content ?? ''}\n\n${ephemeral}` }];
      const system = aMessages[0];
      if (system?.role === 'system') {
        if (system.content.startsWith('Thinloop is ') && system.content.includes('one tool named powershell.')) {
          // Update only the old runtime's shell wording for inference; keep the saved transcript editable.
          const template = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
          system.content = system.content.replace('one tool named powershell.', 'one tool named shell.')
            .replace('each PowerShell invocation', 'each shell invocation')
            .replace(/^The shell runs Windows PowerShell[^\n]*/m, () => template.split(/\r?\n/)[2]);
        }
        if (bFallback) system.content = system.content.replace(/^The shell runs Git Bash on Windows[^\n]*/m,
          'Git Bash is unavailable. The shell runs native PowerShell on Windows; submit PowerShell syntax and invoke Windows CLIs on PATH directly.');
      }
      // Pasted images travel as OpenAI-style content parts; the transcript keeps a
      // compact { content, images } pair instead of duplicating the base64 payload.
      const aWire = aMessages.map(({ images, ...oMessage }) => images?.length
        ? { ...oMessage, content: [
            ...(oMessage.content ? [{ type: 'text', text: oMessage.content }] : []),
            ...images.map(oImage => ({ type: 'image_url', image_url: { url: oImage.url } }))
          ] }
        : oMessage);
      iContextBytes = Buffer.byteLength(JSON.stringify(aWire));
      const aCalls = [];
      let sText = '';
      let oUsage;
      try {
        signal?.throwIfAborted();
        for await (const oEvent of provider.stream({ messages: aWire, tools: [tool], signal })) {
          signal?.throwIfAborted();
          if (oEvent.textDelta) {
            sText += oEvent.textDelta;
            onText(oEvent.textDelta);
          }
          if (oEvent.toolCall) aCalls.push(oEvent.toolCall);
          if (oEvent.usage) oUsage = oEvent.usage;
        }
        signal?.throwIfAborted();
      } catch (error) {
        if (signal?.aborted && sText) await session.append([{ role: 'assistant', content: sText }]);
        throw error;
      } finally {
        if (Number.isFinite(oUsage?.prompt_tokens) && Number.isFinite(oUsage?.completion_tokens)) {
          iInput += oUsage.prompt_tokens;
          iOutput += oUsage.completion_tokens;
        } else bUsageKnown = false;
      }
      const aBatch = [{ role: 'assistant', content: sText || null, ...(aCalls.length && { tool_calls: aCalls }) }];
      for (const oCall of aCalls) {
        let oResult;
        try {
          signal?.throwIfAborted();
          if (oCall.function.name !== tool.function.name) throw new Error(`Unknown tool: ${oCall.function.name}`);
          const oArgs = JSON.parse(oCall.function.arguments);
          onTool(oArgs.command);
          oResult = await runShell(oArgs, session, backend, signal);
        } catch (oError) {
          oResult = { error: oError.message };
        }
        aBatch.push({ role: 'tool', tool_call_id: oCall.id, content: JSON.stringify(oResult) });
        onResult?.(oResult);
      }
      await session.append(aBatch);
      signal?.throwIfAborted();
      const aSteering = takeSteering?.() ?? [];
      if (aSteering.length) await session.append(aSteering.map(task => ({
        role: 'user', ...(typeof task === 'string' ? { content: task } : task)
      })));
      if (!aCalls.length && !aSteering.length) { sFinal = sText; break; }
    }
    bFinished = true;
  } catch (error) {
    if (signal?.aborted) await session.append([{ role: 'assistant', content: 'Stopped by user.' }]);
    throw error;
  } finally {
    const oMeter = {
      status: bFinished ? 'completed' : signal?.aborted ? 'stopped' : 'failed', contextBytes: iContextBytes,
      inputTokens: bUsageKnown ? iInput : null, outputTokens: bUsageKnown ? iOutput : null,
      estimatedUsd: bUsageKnown && prices ? (iInput * prices.input + iOutput * prices.output) / 1e6 : null,
      elapsedMs: Math.round(performance.now() - iStart)
    };
    await session.recordMeter(oMeter);
    onMeter(oMeter);
  }
  return sFinal;
}
