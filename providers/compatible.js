// The shared reasoning-effort vocabulary; each provider catalog declares
// which of these levels its models accept.
export const aEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

export function expand(sValue) {
  return sValue.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, sName) => {
    if (process.env[sName] === undefined) throw new Error(`Missing environment variable: ${sName}`);
    return process.env[sName];
  });
}

export async function* eventData(oBody, onActivity, signal) {
  const oReader = oBody.pipeThrough(new TextDecoderStream()).getReader();
  const onAbort = () => { void oReader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let sBuffer = '';
  let aData = [];
  try {
    while (true) {
      const { value: sChunk, done } = await oReader.read();
      if (done) break;
      onActivity?.();
      sBuffer += sChunk;
      let iEnd;
      while ((iEnd = sBuffer.indexOf('\n')) !== -1) {
        const sLine = sBuffer.slice(0, iEnd).replace(/\r$/, '');
        sBuffer = sBuffer.slice(iEnd + 1);
        if (sLine.startsWith('data:')) aData.push(sLine.slice(5).trimStart());
        if (!sLine && aData.length) {
          yield aData.join('\n');
          aData = [];
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    oReader.releaseLock();
  }
}

export function endpoint(sBase, sResource, bLocalOnly) {
  const oUrl = new URL(`${expand(sBase).replace(/\/+$/, '')}/${sResource}`);
  if (bLocalOnly && !['localhost', '127.0.0.1', '[::1]'].includes(oUrl.hostname)) throw new Error('Copilot shim must use a loopback URL.');
  return oUrl;
}

export function compatibleProvider({ apiBase, apiKeyEnv, model, localOnly = false, headers = {}, effort, getKey = () => expand(process.env[apiKeyEnv] ?? '') }) {
  return {
    async *stream({ messages, tools, showSummary = false, signal, onActivity }) {
      const sKey = getKey();
      const oUrl = endpoint(apiBase, 'chat/completions', localOnly);
      const oResponse = await fetch(oUrl, {
        method: 'POST', redirect: 'error', signal,
        headers: { ...headers, 'Content-Type': 'application/json', ...(sKey && { Authorization: `Bearer ${sKey}` }) },
        body: JSON.stringify({ model: expand(model), messages, tools, stream: true, stream_options: { include_usage: true },
          ...(aEfforts.includes(effort) && { reasoning_effort: effort }) })
      });
      if (!oResponse.ok) {
        const detail = (await oResponse.text()).replace(/\s+/g, ' ');
        const error = new Error(`Provider HTTP ${oResponse.status}: ${detail.slice(0, 300)}`);
        if (oResponse.status === 400 && /messages\.content\.type.*allowed values:\s*\[\s*['"]text['"]\s*\]/i.test(detail)) {
          error.code = 'TEXT_ONLY';
        }
        throw error;
      }
      const oCalls = new Map();
      let sFinish;
      for await (const sEvent of eventData(oResponse.body, onActivity, signal)) {
        if (sEvent.trim() === '[DONE]') break;
        const oChunk = JSON.parse(sEvent);
        if (oChunk.error) throw new Error(oChunk.error.message ?? 'Provider stream error');
        if (oChunk.usage) yield { usage: oChunk.usage };
        const oChoice = oChunk.choices?.[0];
        if (!oChoice) continue;
        if (oChoice.finish_reason) sFinish = oChoice.finish_reason;
        const oDelta = oChoice.delta ?? {};
        const sReasoning = typeof oDelta.reasoning_content === 'string' ? oDelta.reasoning_content
          : typeof oDelta.reasoning_text === 'string' ? oDelta.reasoning_text
          : typeof oDelta.reasoning === 'string' ? oDelta.reasoning : '';
        if (showSummary && sReasoning) yield { summaryDelta: sReasoning };
        if (oDelta.content) yield { textDelta: oDelta.content };
        for (const oPart of oDelta.tool_calls ?? []) {
          const oCall = oCalls.get(oPart.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          oCall.id += oPart.id ?? '';
          oCall.function.name += oPart.function?.name ?? '';
          oCall.function.arguments += oPart.function?.arguments ?? '';
          oCalls.set(oPart.index, oCall);
        }
      }
      if (!['stop', 'tool_calls'].includes(sFinish)) throw new Error(`Incomplete completion: ${sFinish ?? 'stream interrupted'}`);
      for (const oCall of oCalls.values()) {
        if (!oCall.id || !oCall.function.name) throw new Error('Incomplete provider tool call');
        yield { toolCall: oCall };
      }
    }
  };
}
