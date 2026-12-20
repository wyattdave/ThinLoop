import { aEfforts, compatibleProvider, endpoint, expand } from './compatible.js';
import { credentials } from './codex-auth.js';
import { responsesProvider, codexModels } from './responses.js';
import { harnessHome } from '../core/trust.js';
import { copilotAdapter } from './copilot.js';
import { opencodeGoAdapter } from './opencode-go.js';

// 'compatible' stays available to the CLI (flags and environment) but is hidden
// from the web workbench; the workbench lists only sign-in providers.
const aDefinitions = [
  ['compatible', 'OpenAI-compatible', 'gpt-4.1-mini', 'https://api.openai.com/v1', 'OPENAI_API_KEY', true],
  ['openai-responses', 'ChatGPT / Codex', 'gpt-6.3-astra'],
  ['copilot', 'GitHub Copilot', 'gpt-4.1'],
  ['opencode-go', 'OpenCode Go', 'glm-4.7']
];

export function providerRegistry(oOptions, sHome = harnessHome) {
  const oProfiles = new Map();
  const oCopilot = copilotAdapter(sHome);
  const oGo = opencodeGoAdapter(sHome);
  const sDefault = oOptions.provider;
  const aProfiles = [...aDefinitions];
  for (const [id, label, sModel, sBase, sEnv, bHidden] of aProfiles) {
    const bDefault = id === sDefault;
    const model = (bDefault && oOptions.model) || sModel;
    oProfiles.set(id, { id, label, model, models: [model], key: '', levels: {}, defaults: {},
      hidden: Boolean(bHidden),
      base: sBase && ((bDefault && oOptions['api-base']) || sBase), env: sEnv && ((bDefault && oOptions['api-key-env']) || sEnv) });
  }
  function profile(id) {
    const o = oProfiles.get(id);
    if (!o) throw new Error('Unknown provider.');
    return o;
  }
  function selection(id = sDefault, model = profile(id).model, effort) {
    const o = profile(id);
    if (typeof model !== 'string' || !model.trim() || model.length > 256 || /[\r\n]/.test(model)) throw new Error('Enter a model ID.');
    if (effort !== undefined && effort !== '' && !aEfforts.includes(effort)) throw new Error('Unknown reasoning effort.');
    const aKnown = o.levels[model];
    if (effort && aKnown && !aKnown.includes(effort)) throw new Error(`${model} does not support "${effort}" reasoning.`);
    return { provider: id, model: model.trim(), ...(effort && { effort }) };
  }
  function key(o) { return o.key || expand(process.env[o.env] ?? ''); }
  function applyCatalog(o, aCatalog) {
    const aValid = aCatalog.filter(m => typeof m?.id === 'string' && m.id.trim()).slice(0, 500);
    o.levels = {};
    o.defaults = {};
    for (const m of aValid) {
      o.levels[m.id] = m.efforts ?? [];
      if (m.default) o.defaults[m.id] = m.default;
    }
    // A model the account no longer offers is replaced by the first catalog entry.
    if (aValid.length && !aValid.some(m => m.id === o.model)) o.model = aValid[0].id;
    o.models = [...new Set([o.model, ...aValid.map(m => m.id)])];
    return aValid.map(m => m.id);
  }
  async function compatibleModels(o) {
    const sKey = key(o);
    const oResponse = await fetch(endpoint(o.base, 'models'), {
      redirect: 'error', signal: AbortSignal.timeout(15000), headers: sKey ? { Authorization: `Bearer ${sKey}` } : {}
    });
    if (!oResponse.ok) throw new Error(`Model discovery: HTTP ${oResponse.status}.`);
    const { data } = await oResponse.json();
    if (!Array.isArray(data)) throw new Error('Endpoint did not return a model list.');
    return data.map(m => ({ id: m.id }));
  }
  async function models(id) {
    const o = profile(id);
    if (id === 'copilot') return applyCatalog(o, await oCopilot.models());
    if (id === 'opencode-go') return applyCatalog(o, await oGo.models());
    const aIds = o.base ? await compatibleModels(o) : await codexModels(await credentials(sHome));
    if (!aIds.length) throw new Error('This account returned no models. Check the sign-in, subscription and organization policy.');
    return applyCatalog(o, aIds);
  }
  return {
    selection, models,
    get default() { return selection(sDefault, undefined, oOptions.effort); },
    setKey(id, sKey) {
      const o = profile(id);
      if (!o.base || typeof sKey !== 'string' || !sKey.trim() || /[\r\n]/.test(sKey)) throw new Error('Enter a valid endpoint key.');
      o.key = sKey.trim();
    },
    list: () => [...oProfiles.values()].map(o => ({ id: o.id, label: o.label, models: o.models, levels: o.levels, defaults: o.defaults,
      hidden: o.hidden,
      endpoint: o.base ? endpoint(o.base, 'models').origin : o.id === 'copilot' ? 'https://github.com' : o.id === 'opencode-go' ? 'https://opencode.ai' : 'https://auth.openai.com',
      hasKey: Boolean(o.key || (o.env && process.env[o.env])) })),
    build({ provider, model, effort }) {
      const o = profile(provider);
      if (provider === 'copilot') return oCopilot.build(model, effort);
      if (provider === 'opencode-go') return oGo.build(model, effort);
      if (provider === 'openai-responses') return responsesProvider(model, () => credentials(sHome), {
        effort, supportsSummary: Boolean(effort || o.levels[model]?.length)
      });
      return compatibleProvider({ apiBase: o.base, getKey: () => key(o), model, effort });
    }
  };
}
