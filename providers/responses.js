import { credentials } from './codex-auth.js';
import { aEfforts, eventData, expand } from './compatible.js';

function accountHeaders(oAuth) {
  return { Authorization: `Bearer ${oAuth.accessToken}`, ...(oAuth.accountId && { 'ChatGPT-Account-Id': oAuth.accountId }) };
}

// The catalog is filtered by client version; older version strings hide every usable model.
export async function codexModels(oAuth) {
  const oResponse = await fetch('https://chatgpt.com/backend-api/codex/models?client_version=0.200.0', {
    headers: accountHeaders(oAuth), redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (!oResponse.ok) throw new Error(`Codex model discovery: HTTP ${oResponse.status}.`);
  const { models } = await oResponse.json();
  if (!Array.isArray(models)) throw new Error('Codex did not return a model list.');
  return models.filter(o => o.visibility === 'list' && typeof o.slug === 'string').map(o => ({
    id: o.slug,
    efforts: (o.supported_reasoning_levels ?? []).map(oLevel => oLevel.effort).filter(s => aEfforts.includes(s)),
    default: aEfforts.includes(o.default_reasoning_level) ? o.default_reasoning_level : undefined
  }));
}

export function responseInput(aMessages) {
  return aMessages.flatMap(oMessage => {
    if (oMessage.role === 'system') return [];
    if (oMessage.role === 'tool') return [{ type: 'function_call_output', call_id: oMessage.tool_call_id, output: oMessage.content }];
    // A user message may carry pasted images as OpenAI-style content parts.
    const content = Array.isArray(oMessage.content)
      ? oMessage.content.map(oPart => oPart.type === 'image_url'
        ? { type: 'input_image', image_url: oPart.image_url.url }
        : { type: 'input_text', text: oPart.text })
      : oMessage.content;
    const aItems = content ? [{ role: oMessage.role, content }] : [];
    for (const oCall of oMessage.tool_calls ?? []) {
      aItems.push({ type: 'function_call', call_id: oCall.id, ...oCall.function });
    }
    return aItems;
  });
}

export function responsesProvider(sModel, getCredentials = credentials, { url = 'https://chatgpt.com/backend-api/codex/responses', headers = {}, effort, supportsSummary = aEfforts.includes(effort) } = {}) {
  return {
    async *stream({ messages, tools, showSummary = false, cacheKey, signal, onActivity }) {
      const oAuth = await getCredentials();
      const reasoning = { ...(aEfforts.includes(effort) && { effort }), ...(showSummary && supportsSummary && { summary: 'auto' }) };
      const oResponse = await fetch(url, {
        method: 'POST', redirect: 'error', signal,
        headers: { ...headers, ...accountHeaders(oAuth), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model: expand(sModel), stream: true, store: false,
          ...(cacheKey && { prompt_cache_key: cacheKey }),
          ...(Object.keys(reasoning).length && { reasoning }),
          instructions: messages.filter(o => o.role === 'system').map(o => o.content).join('\n'),
          input: responseInput(messages), tools: tools.map(o => ({ type: 'function', ...o.function })) })
      });
      if (!oResponse.ok) {
        const data = await oResponse.json().catch(() => null);
        const code = data?.error?.type ?? data?.error?.code;
        throw new Error(`Responses HTTP ${oResponse.status}${typeof code === 'string' ? ` (${code.slice(0, 80)})` : ''}. Check sign-in, subscription and model.`);
      }
      for await (const sEvent of eventData(oResponse.body, onActivity, signal)) {
        const oEvent = JSON.parse(sEvent);
        if (showSummary && (oEvent.type === 'response.reasoning_summary_text.delta' || oEvent.type === 'response.reasoning_text.delta') && oEvent.delta) yield { summaryDelta: oEvent.delta };
        if (oEvent.type === 'response.output_text.delta') yield { textDelta: oEvent.delta };
        if (oEvent.type === 'response.output_item.done' && oEvent.item.type === 'function_call') {
          const { name, arguments: sArgs, call_id } = oEvent.item;
          yield { toolCall: { type: 'function', id: call_id, function: { name, arguments: sArgs } } };
        }
        if (oEvent.type === 'response.completed') {
          const oUsage = oEvent.response.usage;
          if (oUsage) {
            const iCached = oUsage.input_tokens_details?.cached_tokens;
            yield { usage: { prompt_tokens: oUsage.input_tokens, completion_tokens: oUsage.output_tokens,
              ...(Number.isFinite(iCached) && { cached_tokens: iCached }) } };
          }
          return;
        }
        if (['response.failed', 'response.incomplete', 'error'].includes(oEvent.type)) {
          throw new Error(`Responses stream: ${oEvent.type}${oEvent.response?.error?.message ? ` - ${oEvent.response.error.message}` : ''}`);
        }
      }
      throw new Error('Responses stream interrupted.');
    }
  };
}
