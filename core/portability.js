import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { isSessionId, sessionInfo } from './session.js';
import { harnessHome, readConfig, updateConfig } from './trust.js';

export const sBundleFormat = 'thinloop-conversations';
export const iBundleVersion = 1;

function parseJsonLines(sText) {
  const aRows = [];
  for (const sLine of String(sText ?? '').split(/\r?\n/)) {
    const sTrimmed = sLine.trim();
    if (!sTrimmed) continue;
    try { aRows.push(JSON.parse(sTrimmed)); } catch { /* skip malformed line */ }
  }
  return aRows;
}

function toTimestamp(vValue, iFallback = Date.now()) {
  if (typeof vValue === 'number' && Number.isFinite(vValue)) {
    return vValue < 1e12 ? vValue * 1000 : vValue;
  }
  if (typeof vValue === 'string' && vValue.trim()) {
    const iParsed = Date.parse(vValue);
    if (Number.isFinite(iParsed)) return iParsed;
  }
  return iFallback;
}

function normalizeWorkspacePath(sRaw) {
  if (!sRaw || typeof sRaw !== 'string') return '';
  let sPath = sRaw.trim();
  if (!sPath) return '';
  if (sPath.startsWith('file://')) {
    try { sPath = fileURLToPath(sPath); } catch { return ''; }
  }
  return path.normalize(sPath);
}

function deriveTitle(aMessages, sFallback = 'Imported conversation') {
  for (let iIndex = 0; iIndex < aMessages.length; iIndex++) {
    const oMessage = aMessages[iIndex];
    if (oMessage?.role !== 'user' || typeof oMessage.content !== 'string') continue;
    if (iIndex === 1 && /^(Skills:\n|Installed CLI notes:\n|[A-Z]:\\[^\n]+\.md\n)/i.test(oMessage.content)) continue;
    const sFirst = oMessage.content.trim().split(/\r?\n/, 1)[0]?.trim();
    if (sFirst) return sFirst.slice(0, 140);
  }
  return sFallback;
}

async function buildSystemMessage(sWorkspace, sDirectory) {
  const sTemplate = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
  return {
    role: 'system',
    content: sTemplate.trim().replace(/\{\{(workspace|session)\}\}/g,
      (_, sKey) => sKey === 'workspace' ? sWorkspace : sDirectory)
  };
}

function sanitizeMessages(aRawMessages) {
  if (!Array.isArray(aRawMessages)) return [];
  const aClean = [];
  for (const oRaw of aRawMessages) {
    if (!oRaw || typeof oRaw !== 'object') continue;
    const sRole = String(oRaw.role ?? '').trim();
    if (!['system', 'user', 'assistant', 'tool'].includes(sRole)) continue;
    const oMsg = { role: sRole };
    if (typeof oRaw.content === 'string') oMsg.content = oRaw.content;
    else if (oRaw.content == null) oMsg.content = '';
    else oMsg.content = String(oRaw.content);
    if (Array.isArray(oRaw.tool_calls) && oRaw.tool_calls.length) oMsg.tool_calls = oRaw.tool_calls;
    if (typeof oRaw.tool_call_id === 'string' && oRaw.tool_call_id) oMsg.tool_call_id = oRaw.tool_call_id;
    if (Array.isArray(oRaw.images) && oRaw.images.length) oMsg.images = oRaw.images;
    if (oRaw.selection && typeof oRaw.selection === 'object') oMsg.selection = oRaw.selection;
    if (typeof oRaw.turnError === 'string' && oRaw.turnError) oMsg.turnError = oRaw.turnError;
    if (oRaw.steer === true) oMsg.steer = true;
    aClean.push(oMsg);
  }
  return aClean;
}

function buildSyntheticTurns(aMessages, iStarted, oSelection = null) {
  const aTurns = [];
  for (let iIndex = 0; iIndex < aMessages.length; iIndex++) {
    const oMsg = aMessages[iIndex];
    if (oMsg.role !== 'user' || oMsg.steer) continue;
    if (iIndex === 1 && /^(Skills:\n|Installed CLI notes:\n|[A-Z]:\\[^\n]+\.md\n)/i.test(oMsg.content ?? '')) continue;
    const oSel = oMsg.selection ?? oSelection ?? null;
    aTurns.push({
      userIndex: iIndex,
      prompt: oMsg.content ?? '',
      startedAt: iStarted + aTurns.length * 1000,
      finishedAt: iStarted + aTurns.length * 1000,
      provider: oSel?.provider ?? null,
      model: oSel?.model ?? null,
      effort: oSel?.effort ?? '',
      shell: false,
      summary: '',
      summaries: [],
      steers: [],
      meter: null
    });
  }
  return aTurns;
}

// ---- ThinLoop full bundle export / import ----

function sameWorkspace(sA, sB) {
  const sNormA = normalizeWorkspacePath(sA);
  const sNormB = normalizeWorkspacePath(sB);
  if (!sNormA || !sNormB) return false;
  return path.relative(sNormA, sNormB) === '';
}

export async function exportConversationsBundle(sHome = harnessHome, { ids = null, project = '', includeArchived = true } = {}) {
  const sSessionsRoot = path.join(sHome, 'sessions');
  const oConfig = await readConfig(sHome);
  const oArchived = new Set(oConfig.archived ?? []);
  const oBabysit = oConfig.babysit ?? {};
  const aFilterIds = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  const sFilterProject = normalizeWorkspacePath(project);
  const aEntries = await readdir(sSessionsRoot).catch(oError => {
    if (oError.code === 'ENOENT') return [];
    throw oError;
  });

  const aConversations = [];
  for (const sId of aEntries.filter(isSessionId).sort()) {
    if (aFilterIds && !aFilterIds.has(sId)) continue;
    if (!includeArchived && oArchived.has(sId)) continue;
    const sDir = path.join(sSessionsRoot, sId);
    try {
      const oInfo = await sessionInfo(sDir);
      if (sFilterProject && !sameWorkspace(oInfo.workspace, sFilterProject)) continue;
      const aMessages = JSON.parse(await readFile(path.join(sDir, 'transcript.json'), 'utf8'));
      if (!Array.isArray(aMessages)) continue;
      const aMeters = parseJsonLines(await readFile(path.join(sDir, 'meters.jsonl'), 'utf8').catch(() => ''));
      const aTurns = parseJsonLines(await readFile(path.join(sDir, 'turns.jsonl'), 'utf8').catch(() => ''));
      aConversations.push({
        id: sId,
        workspace: oInfo.workspace,
        started: oInfo.started,
        updated: oInfo.updated,
        harnessVersion: oInfo.harnessVersion ?? null,
        harness: oInfo.harness ?? null,
        selection: oInfo.selection ?? null,
        archived: oArchived.has(sId),
        babysit: Boolean(oBabysit[sId]),
        title: deriveTitle(aMessages),
        messages: aMessages,
        meters: aMeters,
        turns: aTurns
      });
    } catch { /* skip unreadable session */ }
  }

  const aDrafts = aFilterIds
    ? []
    : (oConfig.drafts ?? []).filter(oDraft => !sFilterProject || sameWorkspace(oDraft?.project, sFilterProject));

  return {
    format: sBundleFormat,
    version: iBundleVersion,
    exportedAt: new Date().toISOString(),
    ...(sFilterProject && { project: sFilterProject }),
    includeArchived: Boolean(includeArchived),
    conversations: aConversations,
    drafts: aDrafts,
    projects: [...new Set(aConversations.map(o => o.workspace).filter(Boolean))]
  };
}

// Resolve the workspace for an imported conversation. When the record carries a
// workspace path that no longer exists on this machine (another device, OneDrive
// path, etc.) keep it verbatim instead of silently re-homing the conversation to
// the runtime's startup folder; projectMap can remap paths and targetProject
// remains the fallback for records without a workspace.
async function resolveTargetWorkspace(sPreferred, sFallback, bEnsureExists = true) {
  const sCandidate = normalizeWorkspacePath(sPreferred);
  if (sCandidate && path.isAbsolute(sCandidate)) {
    try {
      const oStat = await stat(sCandidate);
      if (oStat.isDirectory()) return await realpath(sCandidate);
    } catch { /* fall through */ }
    if (!bEnsureExists) return sCandidate;
  }
  const sFb = normalizeWorkspacePath(sFallback);
  if (sFb && path.isAbsolute(sFb)) {
    try {
      const oStat = await stat(sFb);
      if (oStat.isDirectory()) return await realpath(sFb);
    } catch { /* fall through */ }
    return sFb;
  }
  throw new Error('Choose a target project folder for imported conversations.');
}

async function writeImportedSession(sHome, oRecord, { targetProject = '', projectMap = {}, onConflict = 'skip' } = {}) {
  const sSessionsRoot = path.join(sHome, 'sessions');
  await mkdir(sSessionsRoot, { recursive: true });

  const sOrigWorkspace = normalizeWorkspacePath(oRecord.workspace);
  const sMapped = (sOrigWorkspace && projectMap[sOrigWorkspace]) || '';
  // Prefer the record's own workspace (remapped through projectMap when given).
  // Only fall back to targetProject when the record has no workspace of its own;
  // a workspace folder missing on this machine is preserved verbatim so imports
  // from another device keep their original project instead of collapsing into
  // the runtime's startup folder.
  const sWorkspace = await resolveTargetWorkspace(sMapped || sOrigWorkspace, sOrigWorkspace ? '' : targetProject, false);

  let sId = isSessionId(oRecord.id) ? oRecord.id : randomUUID();
  let sDir = path.join(sSessionsRoot, sId);
  const bExists = await stat(sDir).then(() => true, () => false);
  if (bExists) {
    if (onConflict === 'duplicate') {
      sId = randomUUID();
      sDir = path.join(sSessionsRoot, sId);
    } else {
      return { status: 'skipped', id: sId, title: oRecord.title || deriveTitle(oRecord.messages), workspace: sWorkspace };
    }
  }

  await mkdir(sDir, { recursive: true });
  const iStarted = toTimestamp(oRecord.started, Date.now());
  const aClean = sanitizeMessages(oRecord.messages);
  if (!aClean.length) throw new Error('Conversation has no messages.');

  const oSys = await buildSystemMessage(sWorkspace, sDir);
  let aFinalMessages;
  if (aClean[0]?.role === 'system') {
    const sFirst = aClean[0].content || '';
    // Keep ThinLoop system prompt fresh for the new workspace/session directory
    if (sFirst.startsWith('Thinloop is ')) {
      aFinalMessages = [oSys, ...aClean.slice(1)];
    } else {
      aFinalMessages = [oSys, ...aClean.slice(1)];
    }
  } else {
    aFinalMessages = [oSys, ...aClean];
  }

  const oMeta = { workspace: sWorkspace, started: iStarted };
  if (typeof oRecord.harnessVersion === 'string' && oRecord.harnessVersion) oMeta.harnessVersion = oRecord.harnessVersion;
  if (typeof oRecord.harness === 'string' && oRecord.harness) oMeta.harness = oRecord.harness;
  if (oRecord.selection && typeof oRecord.selection === 'object') oMeta.selection = oRecord.selection;
  await writeFile(path.join(sDir, 'workspace.json'), JSON.stringify(oMeta), 'utf8');
  await writeFile(path.join(sDir, 'transcript.json'), JSON.stringify(aFinalMessages, null, 2), 'utf8');

  if (Array.isArray(oRecord.meters) && oRecord.meters.length) {
    await writeFile(path.join(sDir, 'meters.jsonl'), oRecord.meters.map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8');
  }
  const aTurns = Array.isArray(oRecord.turns) && oRecord.turns.length
    ? oRecord.turns
    : buildSyntheticTurns(aFinalMessages, iStarted, oRecord.selection);
  if (aTurns.length) {
    await writeFile(path.join(sDir, 'turns.jsonl'), aTurns.map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8');
  }

  return {
    status: 'imported',
    id: sId,
    title: oRecord.title || deriveTitle(aFinalMessages),
    workspace: sWorkspace,
    archived: Boolean(oRecord.archived),
    babysit: Boolean(oRecord.babysit)
  };
}

export async function importConversationsBundle(sHome = harnessHome, oBundle, { targetProject = '', projectMap = {}, onConflict = 'skip', includeDrafts = true } = {}) {
  let aConversations = [];
  let aDrafts = [];
  if (Array.isArray(oBundle)) {
    // Allow importing a single exported transcript.json array directly
    aConversations = [{ id: randomUUID(), workspace: targetProject, started: Date.now(), messages: oBundle }];
  } else if (oBundle && typeof oBundle === 'object') {
    if (oBundle.format === sBundleFormat && Array.isArray(oBundle.conversations)) {
      aConversations = oBundle.conversations;
      aDrafts = includeDrafts && Array.isArray(oBundle.drafts) ? oBundle.drafts : [];
    } else if (Array.isArray(oBundle.messages)) {
      aConversations = [oBundle];
    } else {
      throw new Error('Unrecognized bundle format. Expected a ThinLoop export JSON file or transcript array.');
    }
  } else {
    throw new Error('Invalid JSON bundle.');
  }

  const aResults = [];
  const oAddedProjects = new Set();
  const aArchivedIds = [];
  const oBabysitIds = {};

  for (const oConv of aConversations) {
    try {
      const oRes = await writeImportedSession(sHome, oConv, { targetProject, projectMap, onConflict });
      aResults.push(oRes);
      if (oRes.status !== 'skipped') {
        oAddedProjects.add(oRes.workspace);
        if (oRes.archived) aArchivedIds.push(oRes.id);
        if (oRes.babysit) oBabysitIds[oRes.id] = true;
      }
    } catch (oError) {
      aResults.push({ status: 'failed', id: oConv?.id || '', title: oConv?.title || '', error: oError.message });
    }
  }

  let iDraftsImported = 0;
  if (oAddedProjects.size || aArchivedIds.length || Object.keys(oBabysitIds).length || aDrafts.length) {
    await updateConfig(sHome, oConfig => {
      const aExistingProjects = oConfig.projects ?? [];
      for (const sProj of oAddedProjects) {
        if (!aExistingProjects.some(s => !path.relative(s, sProj))) aExistingProjects.push(sProj);
      }
      oConfig.projects = aExistingProjects;
      if (aArchivedIds.length) {
        const oSet = new Set(oConfig.archived ?? []);
        for (const sId of aArchivedIds) oSet.add(sId);
        oConfig.archived = [...oSet];
      }
      if (Object.keys(oBabysitIds).length) {
        oConfig.babysit = { ...(oConfig.babysit ?? {}), ...oBabysitIds };
      }
      if (aDrafts.length) {
        const aCurrent = oConfig.drafts ?? [];
        const oKeys = new Set(aCurrent.map(o => o.key));
        for (const oDraft of aDrafts) {
          if (!oDraft || typeof oDraft !== 'object' || !oDraft.task) continue;
          const sKey = oDraft.key && !oKeys.has(oDraft.key) ? oDraft.key : randomUUID();
          const sOrigProj = normalizeWorkspacePath(oDraft.project);
          const sProj = (sOrigProj && projectMap[sOrigProj]) || sOrigProj || targetProject;
          if (!sProj) continue;
          aCurrent.push({ ...oDraft, key: sKey, project: sProj });
          oKeys.add(sKey);
          iDraftsImported++;
        }
        oConfig.drafts = aCurrent;
      }
    });
  }

  return {
    imported: aResults.filter(o => o.status === 'imported' || o.status === 'overwritten').length,
    skipped: aResults.filter(o => o.status === 'skipped').length,
    failed: aResults.filter(o => o.status === 'failed').length,
    draftsImported: iDraftsImported,
    projects: [...oAddedProjects],
    results: aResults
  };
}

// ---- External harness session parsers & scanners ----

export function reconstructVsCodeSession(sText, bJsonl = false) {
  if (!bJsonl) return JSON.parse(sText);
  let oState = null;
  for (const sLine of sText.split(/\r?\n/)) {
    const sTrimmed = sLine.trim();
    if (!sTrimmed) continue;
    let oPatch;
    try { oPatch = JSON.parse(sTrimmed); } catch { continue; }
    if (oPatch.kind === 0) {
      oState = oPatch.v;
    } else if ((oPatch.kind === 1 || oPatch.kind === 2) && oState && Array.isArray(oPatch.k) && oPatch.k.length) {
      let oCur = oState;
      for (let iIdx = 0; iIdx < oPatch.k.length - 1; iIdx++) {
        const vKey = oPatch.k[iIdx];
        if (oCur[vKey] == null) oCur[vKey] = typeof oPatch.k[iIdx + 1] === 'number' ? [] : {};
        oCur = oCur[vKey];
      }
      const vLast = oPatch.k.at(-1);
      if (oPatch.kind === 1) {
        oCur[vLast] = oPatch.v;
      } else {
        if (!Array.isArray(oCur[vLast])) oCur[vLast] = [];
        const aItems = Array.isArray(oPatch.v) ? oPatch.v : [oPatch.v];
        if (typeof oPatch.i === 'number') {
          oCur[vLast].splice(oPatch.i, oCur[vLast].length - oPatch.i, ...aItems);
        } else {
          oCur[vLast].push(...aItems);
        }
      }
    }
  }
  return oState;
}

function mapProviderModel(sModelId, sDefaultProvider = 'copilot') {
  if (!sModelId || typeof sModelId !== 'string') return null;
  const sClean = sModelId.trim();
  if (!sClean) return null;
  if (sClean.startsWith('copilot/')) return { provider: 'copilot', model: sClean.slice('copilot/'.length) };
  if (sClean.startsWith('openai/')) return { provider: 'openai-responses', model: sClean.slice('openai/'.length) };
  if (sClean.includes('/')) {
    const [sProv, ...aRest] = sClean.split('/');
    return { provider: sProv === 'github-copilot' ? 'copilot' : sProv, model: aRest.join('/') };
  }
  return { provider: sDefaultProvider, model: sClean };
}

export function parseVsCodeSession(sText, { file = '', workspace = '' } = {}) {
  const bJsonl = file.toLowerCase().endsWith('.jsonl') || /^\s*\{"kind":0\b/.test(sText);
  const oState = reconstructVsCodeSession(sText, bJsonl);
  if (!oState || typeof oState !== 'object') return null;
  const aRequests = Array.isArray(oState.requests) ? oState.requests : [];
  const aMessages = [];
  const aTurns = [];
  let oLastSelection = null;

  for (const oReq of aRequests) {
    const sUserText = typeof oReq?.message?.text === 'string'
      ? oReq.message.text.trim()
      : (typeof oReq?.message === 'string' ? oReq.message.trim() : '');
    if (!sUserText) continue;

    const oSelection = mapProviderModel(oReq.modelId, 'copilot');
    if (oSelection) oLastSelection = oSelection;
    const iTimestamp = toTimestamp(oReq.timestamp, toTimestamp(oState.creationDate, Date.now()));
    const iUserIndex = aMessages.length + 1; // +1 for prepended system message on import
    aMessages.push({ role: 'user', content: sUserText, ...(oSelection && { selection: oSelection }) });

    const aResponse = Array.isArray(oReq.response) ? oReq.response : [];
    const aTextParts = [];
    const aThinkingParts = [];
    const aToolNotes = [];
    for (const oPart of aResponse) {
      if (!oPart || typeof oPart !== 'object') continue;
      if (!oPart.kind && typeof oPart.value === 'string' && oPart.value.trim()) {
        aTextParts.push(oPart.value);
      } else if (oPart.kind === 'markdownContent' && typeof oPart.content?.value === 'string') {
        aTextParts.push(oPart.content.value);
      } else if (oPart.kind === 'thinking' && typeof oPart.value === 'string' && oPart.value.trim()) {
        aThinkingParts.push(oPart.value.trim());
      } else if (oPart.kind === 'toolInvocationSerialized') {
        const sPast = oPart.pastTenseMessage?.value || oPart.invocationMessage?.value || '';
        if (sPast) aToolNotes.push(sPast);
      }
    }
    const sReply = aTextParts.join('\n\n').trim() || (aToolNotes.length ? aToolNotes.join('\n') : '');
    if (sReply) aMessages.push({ role: 'assistant', content: sReply });

    const sSummary = aThinkingParts.join('\n\n');
    aTurns.push({
      userIndex: iUserIndex,
      prompt: sUserText,
      startedAt: iTimestamp,
      finishedAt: iTimestamp + (Number(oReq.elapsedMs) || 0),
      provider: oSelection?.provider ?? null,
      model: oSelection?.model ?? null,
      effort: '',
      shell: false,
      summary: sSummary,
      summaries: sSummary ? [{ beforeShell: 0, text: sSummary }] : [],
      steers: [],
      meter: null
    });
  }

  if (!aMessages.length) return null;
  const iStarted = toTimestamp(oState.creationDate, aTurns[0]?.startedAt ?? Date.now());
  const iUpdated = aTurns.at(-1)?.finishedAt || iStarted;
  return {
    source: 'vscode',
    sourceLabel: 'VS Code',
    externalId: oState.sessionId || path.basename(file, path.extname(file)),
    title: (typeof oState.customTitle === 'string' && oState.customTitle.trim()) || deriveTitle(aMessages),
    workspace: normalizeWorkspacePath(workspace),
    started: iStarted,
    updated: iUpdated,
    selection: oLastSelection,
    messageCount: aMessages.length,
    turnCount: aTurns.length,
    messages: aMessages,
    turns: aTurns
  };
}

export function parseCopilotSession(sEventsText, { workspaceYaml = '', dirName = '' } = {}) {
  const aEvents = parseJsonLines(sEventsText);
  if (!aEvents.length) return null;
  let oYaml = {};
  if (workspaceYaml.trim()) {
    try { oYaml = parseYaml(workspaceYaml) || {}; } catch { oYaml = {}; }
  }

  let sSessionId = oYaml.id || dirName || '';
  let sWorkspace = normalizeWorkspacePath(oYaml.cwd || '');
  let iStarted = Date.now();
  let iUpdated = 0;
  let oLastSelection = null;
  const aMessages = [];
  const aTurns = [];
  let oCurrentTurn = null;

  for (const oEv of aEvents) {
    const iTs = toTimestamp(oEv.timestamp || oEv.data?.startTime, 0);
    if (iTs > iUpdated) iUpdated = iTs;

    if (oEv.type === 'session.start' && oEv.data) {
      if (oEv.data.sessionId) sSessionId = oEv.data.sessionId;
      if (oEv.data.context?.cwd && !sWorkspace) sWorkspace = normalizeWorkspacePath(oEv.data.context.cwd);
      if (oEv.data.startTime) iStarted = toTimestamp(oEv.data.startTime, iStarted);
      if (oEv.data.selectedModel) {
        oLastSelection = { provider: 'copilot', model: oEv.data.selectedModel, ...(oEv.data.reasoningEffort && { effort: oEv.data.reasoningEffort }) };
      }
    } else if (oEv.type === 'session.model_change' && oEv.data?.newModel) {
      oLastSelection = { provider: 'copilot', model: oEv.data.newModel, ...(oEv.data.reasoningEffort && { effort: oEv.data.reasoningEffort }) };
    } else if (oEv.type === 'user.message' && typeof oEv.data?.content === 'string') {
      const sContent = oEv.data.content.trim();
      if (!sContent) continue;
      const iUserIndex = aMessages.length + 1;
      aMessages.push({ role: 'user', content: sContent, ...(oLastSelection && { selection: oLastSelection }) });
      oCurrentTurn = {
        userIndex: iUserIndex,
        prompt: sContent,
        startedAt: iTs || iStarted,
        finishedAt: iTs || iStarted,
        provider: oLastSelection?.provider ?? 'copilot',
        model: oLastSelection?.model ?? null,
        effort: oLastSelection?.effort ?? '',
        shell: false,
        summary: '',
        summaries: [],
        steers: [],
        meter: null
      };
      aTurns.push(oCurrentTurn);
    } else if (oEv.type === 'assistant.message' && oEv.data) {
      const sContent = typeof oEv.data.content === 'string' ? oEv.data.content.trim() : '';
      const sModel = oEv.data.model || oLastSelection?.model || null;
      if (sModel) oLastSelection = { provider: 'copilot', model: sModel, ...(oLastSelection?.effort && { effort: oLastSelection.effort }) };
      if (oCurrentTurn && sModel && !oCurrentTurn.model) oCurrentTurn.model = sModel;
      if (oCurrentTurn && iTs) oCurrentTurn.finishedAt = iTs;
      const sReasoning = typeof oEv.data.reasoningText === 'string' ? oEv.data.reasoningText.trim() : '';
      if (sReasoning && oCurrentTurn) {
        oCurrentTurn.summary = oCurrentTurn.summary ? `${oCurrentTurn.summary}\n\n${sReasoning}` : sReasoning;
        oCurrentTurn.summaries.push({ beforeShell: 0, text: sReasoning });
      }
      if (sContent) {
        aMessages.push({ role: 'assistant', content: sContent });
      }
    }
  }

  if (!aMessages.length) return null;
  const sYamlName = typeof oYaml.name === 'string' ? oYaml.name.trim().split(/\r?\n/, 1)[0] : '';
  return {
    source: 'copilot',
    sourceLabel: 'GitHub Copilot',
    externalId: sSessionId || dirName,
    title: sYamlName ? sYamlName.slice(0, 140) : deriveTitle(aMessages),
    workspace: sWorkspace,
    started: iStarted,
    updated: iUpdated || iStarted,
    selection: oLastSelection,
    messageCount: aMessages.length,
    turnCount: aTurns.length,
    messages: aMessages,
    turns: aTurns
  };
}

function extractTextFromContentParts(vContent) {
  if (typeof vContent === 'string') return vContent;
  if (!Array.isArray(vContent)) return '';
  return vContent
    .map(oPart => {
      if (typeof oPart === 'string') return oPart;
      if (oPart && typeof oPart === 'object') {
        if (typeof oPart.text === 'string') return oPart.text;
        if (typeof oPart.input_text === 'string') return oPart.input_text;
        if (typeof oPart.output_text === 'string') return oPart.output_text;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function parseCodexRollout(sJsonlText, { file = '', titleHint = '', workspaceHint = '' } = {}) {
  const aEvents = parseJsonLines(sJsonlText);
  if (!aEvents.length) return null;
  let sSessionId = path.basename(file, path.extname(file));
  let sWorkspace = normalizeWorkspacePath(workspaceHint);
  let iStarted = 0;
  let iUpdated = 0;
  let oSelection = null;
  const aMessages = [];
  const aTurns = [];
  let oCurrentTurn = null;

  for (const oEv of aEvents) {
    const iTs = toTimestamp(oEv.timestamp || oEv.payload?.timestamp, 0);
    if (iTs) {
      if (!iStarted || iTs < iStarted) iStarted = iTs;
      if (iTs > iUpdated) iUpdated = iTs;
    }

    if (oEv.type === 'session_meta' && oEv.payload) {
      if (oEv.payload.id) sSessionId = oEv.payload.id;
      if (oEv.payload.cwd && !sWorkspace) sWorkspace = normalizeWorkspacePath(oEv.payload.cwd);
      if (oEv.payload.timestamp) iStarted = toTimestamp(oEv.payload.timestamp, iStarted);
      if (oEv.payload.model) oSelection = { provider: 'openai-responses', model: oEv.payload.model };
    } else if (oEv.type === 'turn_context' && oEv.payload) {
      if (oEv.payload.cwd && !sWorkspace) sWorkspace = normalizeWorkspacePath(oEv.payload.cwd);
      if (oEv.payload.model) {
        oSelection = {
          provider: 'openai-responses',
          model: oEv.payload.model,
          ...(oEv.payload.effort && { effort: oEv.payload.effort })
        };
      }
    } else if (oEv.type === 'response_item' && oEv.payload?.type === 'message') {
      const sRole = oEv.payload.role;
      const sText = extractTextFromContentParts(oEv.payload.content).trim();
      if (!sText) continue;
      if (sRole === 'user') {
        // Skip internal Codex environment/instruction wrappers if clearly system boilerplate
        if (/^<(?:environment_context|permissions instructions|INSTRUCTIONS)>/i.test(sText) && sText.length < 4000) continue;
        const iUserIndex = aMessages.length + 1;
        aMessages.push({ role: 'user', content: sText, ...(oSelection && { selection: oSelection }) });
        oCurrentTurn = {
          userIndex: iUserIndex,
          prompt: sText,
          startedAt: iTs || iStarted || Date.now(),
          finishedAt: iTs || iStarted || Date.now(),
          provider: oSelection?.provider ?? 'openai-responses',
          model: oSelection?.model ?? null,
          effort: oSelection?.effort ?? '',
          shell: false,
          summary: '',
          summaries: [],
          steers: [],
          meter: null
        };
        aTurns.push(oCurrentTurn);
      } else if (sRole === 'assistant') {
        aMessages.push({ role: 'assistant', content: sText });
        if (oCurrentTurn && iTs) oCurrentTurn.finishedAt = iTs;
      }
    } else if (oEv.type === 'response_item' && oEv.payload?.type === 'reasoning' && oCurrentTurn) {
      const aSummary = Array.isArray(oEv.payload.summary) ? oEv.payload.summary : [];
      const sReason = aSummary.map(o => o?.text || '').filter(Boolean).join('\n').trim();
      if (sReason) {
        oCurrentTurn.summary = oCurrentTurn.summary ? `${oCurrentTurn.summary}\n\n${sReason}` : sReason;
        oCurrentTurn.summaries.push({ beforeShell: 0, text: sReason });
      }
    } else if (oEv.type === 'event_msg' && oEv.payload) {
      // Older Codex JSONL format
      if (oEv.payload.type === 'user_message' && typeof oEv.payload.message === 'string' && !aMessages.some(m => m.role === 'user' && m.content === oEv.payload.message.trim())) {
        const sText = oEv.payload.message.trim();
        if (sText) {
          const iUserIndex = aMessages.length + 1;
          aMessages.push({ role: 'user', content: sText, ...(oSelection && { selection: oSelection }) });
          oCurrentTurn = {
            userIndex: iUserIndex,
            prompt: sText,
            startedAt: iTs || iStarted || Date.now(),
            finishedAt: iTs || iStarted || Date.now(),
            provider: oSelection?.provider ?? 'openai-responses',
            model: oSelection?.model ?? null,
            effort: oSelection?.effort ?? '',
            shell: false,
            summary: '',
            summaries: [],
            steers: [],
            meter: null
          };
          aTurns.push(oCurrentTurn);
        }
      } else if (oEv.payload.type === 'agent_message' && typeof oEv.payload.message === 'string') {
        const sText = oEv.payload.message.trim();
        if (sText && aMessages.at(-1)?.content !== sText) {
          aMessages.push({ role: 'assistant', content: sText });
        }
      }
    }
  }

  if (!aMessages.length) return null;
  const iNow = Date.now();
  return {
    source: 'codex',
    sourceLabel: 'Codex',
    externalId: sSessionId,
    title: titleHint.trim() || deriveTitle(aMessages),
    workspace: sWorkspace,
    started: iStarted || iNow,
    updated: iUpdated || iStarted || iNow,
    selection: oSelection,
    messageCount: aMessages.length,
    turnCount: aTurns.length,
    messages: aMessages,
    turns: aTurns
  };
}

export function parseOpenCodeExport(oData) {
  if (!oData || typeof oData !== 'object') return null;
  const oInfo = oData.info ?? oData.session ?? oData;
  const aRawMessages = Array.isArray(oData.messages) ? oData.messages : [];
  if (!aRawMessages.length) return null;

  const aMessages = [];
  const aTurns = [];
  let oLastSelection = null;
  let oCurrentTurn = null;

  for (const oEntry of aRawMessages) {
    const oMeta = oEntry?.info ?? oEntry;
    const sRole = oMeta?.role;
    if (sRole !== 'user' && sRole !== 'assistant') continue;
    const aParts = Array.isArray(oEntry?.parts) ? oEntry.parts : [];
    const sText = aParts.length
      ? aParts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n\n').trim()
      : extractTextFromContentParts(oEntry.content).trim();
    const sReasoning = aParts
      .filter(p => p?.type === 'reasoning' && typeof p.text === 'string')
      .map(p => p.text.trim())
      .filter(Boolean)
      .join('\n\n');
    const sModel = oMeta?.modelID || oMeta?.model?.modelID || (typeof oMeta?.model === 'string' ? oMeta.model : '');
    const sProvider = oMeta?.providerID || oMeta?.model?.providerID || '';
    const oSelection = sModel ? { provider: sProvider === 'opencode' ? 'opencode-go' : (sProvider || 'opencode-go'), model: sModel } : oLastSelection;
    if (oSelection) oLastSelection = oSelection;
    const iTs = toTimestamp(oMeta?.time?.created ?? oMeta?.createdAt ?? oEntry?.createdAt, Date.now());

    if (sRole === 'user' && sText) {
      const iUserIndex = aMessages.length + 1;
      aMessages.push({ role: 'user', content: sText, ...(oSelection && { selection: oSelection }) });
      oCurrentTurn = {
        userIndex: iUserIndex,
        prompt: sText,
        startedAt: iTs,
        finishedAt: iTs,
        provider: oSelection?.provider ?? null,
        model: oSelection?.model ?? null,
        effort: '',
        shell: false,
        summary: '',
        summaries: [],
        steers: [],
        meter: null
      };
      aTurns.push(oCurrentTurn);
    } else if (sRole === 'assistant') {
      if (sReasoning && oCurrentTurn) {
        oCurrentTurn.summary = oCurrentTurn.summary ? `${oCurrentTurn.summary}\n\n${sReasoning}` : sReasoning;
        oCurrentTurn.summaries.push({ beforeShell: 0, text: sReasoning });
      }
      if (sText) {
        aMessages.push({ role: 'assistant', content: sText });
        if (oCurrentTurn) oCurrentTurn.finishedAt = toTimestamp(oMeta?.time?.completed, iTs);
      }
    }
  }

  if (!aMessages.length) return null;
  const iStarted = toTimestamp(oInfo?.time?.created ?? oInfo?.createdAt, aTurns[0]?.startedAt ?? Date.now());
  const iUpdated = toTimestamp(oInfo?.time?.updated ?? oInfo?.updatedAt, aTurns.at(-1)?.finishedAt ?? iStarted);
  return {
    source: 'opencode',
    sourceLabel: 'OpenCode',
    externalId: oInfo?.id || randomUUID(),
    title: (typeof oInfo?.title === 'string' && oInfo.title.trim()) || deriveTitle(aMessages),
    workspace: normalizeWorkspacePath(oInfo?.directory || oInfo?.cwd || oInfo?.path?.cwd || ''),
    started: iStarted,
    updated: iUpdated,
    selection: oLastSelection,
    messageCount: aMessages.length,
    turnCount: aTurns.length,
    messages: aMessages,
    turns: aTurns
  };
}

// Auto-detect and parse an uploaded external session file (or ThinLoop bundle)
export function parseUploadedExternalFile(sFilename, sContent) {
  const sLower = String(sFilename || '').toLowerCase();
  const sTrimmed = String(sContent || '').trim();
  if (!sTrimmed) throw new Error('The uploaded file is empty.');

  // 1. Check JSONL formats
  if (sLower.endsWith('.jsonl') || (!sTrimmed.startsWith('[') && sTrimmed.includes('\n'))) {
    const sFirstLine = sTrimmed.split(/\r?\n/, 1)[0];
    try {
      const oFirst = JSON.parse(sFirstLine);
      if (oFirst && typeof oFirst === 'object') {
        if (oFirst.kind === 0 && oFirst.v && typeof oFirst.v === 'object') {
          const oParsed = parseVsCodeSession(sTrimmed, { file: sFilename });
          if (oParsed) return { kind: 'external', sessions: [oParsed] };
        }
        if (oFirst.type === 'session.start' || oFirst.type === 'user.message') {
          const oParsed = parseCopilotSession(sTrimmed, { dirName: path.basename(sFilename, path.extname(sFilename)) });
          if (oParsed) return { kind: 'external', sessions: [oParsed] };
        }
        if (oFirst.type === 'session_meta' || oFirst.type === 'response_item' || oFirst.type === 'event_msg' || oFirst.type === 'turn_context') {
          const oParsed = parseCodexRollout(sTrimmed, { file: sFilename });
          if (oParsed) return { kind: 'external', sessions: [oParsed] };
        }
      }
    } catch { /* fall through to JSON */ }
  }

  // 2. Check JSON formats
  const oJson = JSON.parse(sTrimmed);
  if (Array.isArray(oJson)) {
    return { kind: 'bundle', bundle: oJson };
  }
  if (oJson && typeof oJson === 'object') {
    if (oJson.format === sBundleFormat && Array.isArray(oJson.conversations)) {
      return { kind: 'bundle', bundle: oJson };
    }
    if (Array.isArray(oJson.requests)) {
      const oParsed = parseVsCodeSession(sTrimmed, { file: sFilename });
      if (oParsed) return { kind: 'external', sessions: [oParsed] };
    }
    if (Array.isArray(oJson.messages) && (oJson.info || oJson.session || oJson.messages.some(m => Array.isArray(m?.parts)))) {
      const oParsed = parseOpenCodeExport(oJson);
      if (oParsed) return { kind: 'external', sessions: [oParsed] };
    }
    if (Array.isArray(oJson.messages)) {
      return { kind: 'bundle', bundle: oJson };
    }
  }
  throw new Error('Could not recognize this conversation file format. Supported: ThinLoop export JSON, VS Code (.json/.jsonl), GitHub Copilot (events.jsonl), Codex (.jsonl), OpenCode (.json).');
}

// ---- Local machine discovery for VS Code, GitHub Copilot, Codex, OpenCode ----

function defaultExternalRoots({ userHome = homedir(), appData = process.env.APPDATA || path.join(userHome, 'AppData', 'Roaming'), localAppData = process.env.LOCALAPPDATA || path.join(userHome, 'AppData', 'Local') } = {}) {
  return {
    vscode: [
      path.join(appData, 'Code', 'User'),
      path.join(appData, 'Code - Insiders', 'User')
    ],
    copilot: [path.join(userHome, '.copilot', 'session-state')],
    codex: [path.join(userHome, '.codex')],
    opencode: [
      path.join(userHome, '.local', 'share', 'opencode'),
      path.join(appData, 'opencode'),
      path.join(localAppData, 'opencode')
    ]
  };
}

async function scanVsCode(aUserDirs, iLimit) {
  const aCandidates = [];
  for (const sUserDir of aUserDirs) {
    const sWsRoot = path.join(sUserDir, 'workspaceStorage');
    const aHashes = await readdir(sWsRoot).catch(() => []);
    for (const sHash of aHashes) {
      const sChatDir = path.join(sWsRoot, sHash, 'chatSessions');
      const aFiles = await readdir(sChatDir).catch(() => []);
      if (!aFiles.length) continue;
      let sWorkspace = '';
      try {
        const oWs = JSON.parse(await readFile(path.join(sWsRoot, sHash, 'workspace.json'), 'utf8'));
        sWorkspace = normalizeWorkspacePath(oWs.folder || oWs.workspace || '');
      } catch { /* no workspace.json */ }
      for (const sFile of aFiles) {
        if (!/\.(json|jsonl)$/i.test(sFile)) continue;
        const sFull = path.join(sChatDir, sFile);
        const oSt = await stat(sFull).catch(() => null);
        if (!oSt?.isFile() || oSt.size < 200) continue;
        aCandidates.push({ file: sFull, workspace: sWorkspace, mtime: oSt.mtimeMs, size: oSt.size });
      }
    }
    const sEmpty = path.join(sUserDir, 'globalStorage', 'emptyWindowChatSessions');
    const aEmptyFiles = await readdir(sEmpty).catch(() => []);
    for (const sFile of aEmptyFiles) {
      if (!/\.(json|jsonl)$/i.test(sFile)) continue;
      const sFull = path.join(sEmpty, sFile);
      const oSt = await stat(sFull).catch(() => null);
      if (!oSt?.isFile() || oSt.size < 200) continue;
      aCandidates.push({ file: sFull, workspace: '', mtime: oSt.mtimeMs, size: oSt.size });
    }
  }
  aCandidates.sort((a, b) => b.mtime - a.mtime);

  const aFound = [];
  for (const oCand of aCandidates) {
    if (aFound.length >= iLimit) break;
    if (oCand.size > 30 * 1024 * 1024) continue;
    try {
      const sText = await readFile(oCand.file, 'utf8');
      const oParsed = parseVsCodeSession(sText, { file: oCand.file, workspace: oCand.workspace });
      if (!oParsed) continue;
      aFound.push({
        key: `vscode:${oCand.file}`,
        source: 'vscode',
        sourceLabel: 'VS Code',
        file: oCand.file,
        externalId: oParsed.externalId,
        title: oParsed.title,
        workspace: oParsed.workspace,
        started: oParsed.started,
        updated: oParsed.updated || oCand.mtime,
        messageCount: oParsed.messageCount,
        turnCount: oParsed.turnCount,
        model: oParsed.selection?.model || ''
      });
    } catch { /* skip unreadable session */ }
  }
  return aFound;
}

async function scanCopilot(aRoots, iLimit) {
  const aCandidates = [];
  for (const sRoot of aRoots) {
    const aDirs = await readdir(sRoot).catch(() => []);
    for (const sDir of aDirs) {
      if (sDir.startsWith('.')) continue;
      const sEvents = path.join(sRoot, sDir, 'events.jsonl');
      const oSt = await stat(sEvents).catch(() => null);
      if (!oSt?.isFile() || oSt.size < 100) continue;
      aCandidates.push({ dir: path.join(sRoot, sDir), dirName: sDir, file: sEvents, mtime: oSt.mtimeMs, size: oSt.size });
    }
  }
  aCandidates.sort((a, b) => b.mtime - a.mtime);

  const aFound = [];
  for (const oCand of aCandidates) {
    if (aFound.length >= iLimit) break;
    if (oCand.size > 30 * 1024 * 1024) continue;
    try {
      const sEvents = await readFile(oCand.file, 'utf8');
      const sYaml = await readFile(path.join(oCand.dir, 'workspace.yaml'), 'utf8').catch(() => '');
      const oParsed = parseCopilotSession(sEvents, { workspaceYaml: sYaml, dirName: oCand.dirName });
      if (!oParsed) continue;
      aFound.push({
        key: `copilot:${oCand.dir}`,
        source: 'copilot',
        sourceLabel: 'GitHub Copilot',
        file: oCand.file,
        dir: oCand.dir,
        externalId: oParsed.externalId,
        title: oParsed.title,
        workspace: oParsed.workspace,
        started: oParsed.started,
        updated: oParsed.updated || oCand.mtime,
        messageCount: oParsed.messageCount,
        turnCount: oParsed.turnCount,
        model: oParsed.selection?.model || ''
      });
    } catch { /* skip unreadable session */ }
  }
  return aFound;
}

async function walkJsonlFiles(sDir, aOut, iDepth = 0) {
  if (iDepth > 5) return;
  const aEntries = await readdir(sDir, { withFileTypes: true }).catch(() => []);
  for (const oEntry of aEntries) {
    const sFull = path.join(sDir, oEntry.name);
    if (oEntry.isDirectory()) await walkJsonlFiles(sFull, aOut, iDepth + 1);
    else if (oEntry.isFile() && oEntry.name.toLowerCase().endsWith('.jsonl')) {
      const oSt = await stat(sFull).catch(() => null);
      if (oSt && oSt.size >= 100) aOut.push({ file: sFull, mtime: oSt.mtimeMs, size: oSt.size, titleHint: '', workspaceHint: '' });
    }
  }
}

async function scanCodex(aRoots, iLimit) {
  const aCandidates = [];
  const oSeenFiles = new Set();

  for (const sRoot of aRoots) {
    // 1. Walk ~/.codex/sessions/**/rollout-*.jsonl (and archived_sessions)
    for (const sSub of ['sessions', 'archived_sessions']) {
      const aWalked = [];
      await walkJsonlFiles(path.join(sRoot, sSub), aWalked);
      for (const oItem of aWalked) {
        if (!oSeenFiles.has(oItem.file)) { oSeenFiles.add(oItem.file); aCandidates.push(oItem); }
      }
    }
    // 2. Also inspect state_*.sqlite threads table if present
    const aFiles = await readdir(sRoot).catch(() => []);
    for (const sFile of aFiles.filter(f => /^state_\d+\.sqlite$/i.test(f))) {
      try {
        const { DatabaseSync } = await import('node:sqlite');
        const oDb = new DatabaseSync(path.join(sRoot, sFile), { open: true, readOnly: true });
        try {
          const aRows = oDb.prepare('SELECT id, rollout_path, created_at, updated_at, cwd, title FROM threads ORDER BY updated_at DESC LIMIT ?').all(iLimit);
          for (const oRow of aRows) {
            if (!oRow.rollout_path || oSeenFiles.has(oRow.rollout_path)) continue;
            const oSt = await stat(oRow.rollout_path).catch(() => null);
            if (!oSt?.isFile()) continue;
            oSeenFiles.add(oRow.rollout_path);
            aCandidates.push({
              file: oRow.rollout_path,
              mtime: toTimestamp(oRow.updated_at, oSt.mtimeMs),
              size: oSt.size,
              titleHint: oRow.title || '',
              workspaceHint: oRow.cwd || ''
            });
          }
        } finally { oDb.close(); }
      } catch { /* sqlite unavailable or schema mismatch */ }
    }
  }
  aCandidates.sort((a, b) => b.mtime - a.mtime);

  const aFound = [];
  for (const oCand of aCandidates) {
    if (aFound.length >= iLimit) break;
    if (oCand.size > 30 * 1024 * 1024) continue;
    try {
      const sText = await readFile(oCand.file, 'utf8');
      const oParsed = parseCodexRollout(sText, { file: oCand.file, titleHint: oCand.titleHint, workspaceHint: oCand.workspaceHint });
      if (!oParsed) continue;
      aFound.push({
        key: `codex:${oCand.file}`,
        source: 'codex',
        sourceLabel: 'Codex',
        file: oCand.file,
        externalId: oParsed.externalId,
        title: oParsed.title,
        workspace: oParsed.workspace,
        started: oParsed.started,
        updated: oParsed.updated || oCand.mtime,
        messageCount: oParsed.messageCount,
        turnCount: oParsed.turnCount,
        model: oParsed.selection?.model || ''
      });
    } catch { /* skip */ }
  }
  return aFound;
}

async function readOpenCodeStorageSession(sStorageRoot, sSessionFile) {
  const oInfo = JSON.parse(await readFile(sSessionFile, 'utf8'));
  const sSessionId = oInfo.id || path.basename(sSessionFile, '.json');
  const sMsgDir = path.join(sStorageRoot, 'message', sSessionId);
  const aMsgFiles = await readdir(sMsgDir).catch(() => []);
  const aMessages = [];
  for (const sMf of aMsgFiles.filter(f => f.endsWith('.json')).sort()) {
    try {
      const oMeta = JSON.parse(await readFile(path.join(sMsgDir, sMf), 'utf8'));
      const sMsgId = oMeta.id || path.basename(sMf, '.json');
      const sPartDir = path.join(sStorageRoot, 'part', sMsgId);
      const aPartFiles = await readdir(sPartDir).catch(() => []);
      const aParts = [];
      for (const sPf of aPartFiles.filter(f => f.endsWith('.json')).sort()) {
        try { aParts.push(JSON.parse(await readFile(path.join(sPartDir, sPf), 'utf8'))); } catch { /* skip */ }
      }
      aMessages.push({ info: oMeta, parts: aParts });
    } catch { /* skip */ }
  }
  aMessages.sort((a, b) => toTimestamp(a.info?.time?.created, 0) - toTimestamp(b.info?.time?.created, 0));
  return parseOpenCodeExport({ info: oInfo, messages: aMessages });
}

async function readOpenCodeSqliteSessions(sDbFile, iLimit) {
  const aOut = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const oDb = new DatabaseSync(sDbFile, { open: true, readOnly: true });
    try {
      const aTables = new Set(oDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(o => o.name));
      if (!aTables.has('session') || !aTables.has('message')) return [];
      const aSessions = oDb.prepare('SELECT * FROM session ORDER BY time_updated DESC LIMIT ?').all(iLimit);
      const bHasPart = aTables.has('part');
      for (const oRow of aSessions) {
        const aMsgRows = oDb.prepare('SELECT * FROM message WHERE session_id = ? ORDER BY time_created ASC').all(oRow.id);
        const aMessages = [];
        for (const oMr of aMsgRows) {
          let oMeta = oMr;
          if (typeof oMr.data === 'string') {
            try { oMeta = { ...oMr, ...JSON.parse(oMr.data) }; } catch { /* keep */ }
          }
          const aParts = [];
          if (bHasPart) {
            const aPartRows = oDb.prepare('SELECT * FROM part WHERE message_id = ? ORDER BY time_created ASC').all(oMr.id);
            for (const oPr of aPartRows) {
              if (typeof oPr.data === 'string') {
                try { aParts.push(JSON.parse(oPr.data)); } catch { /* skip */ }
              } else {
                aParts.push(oPr);
              }
            }
          }
          aMessages.push({ info: oMeta, parts: aParts });
        }
        const oInfo = {
          id: oRow.id,
          title: oRow.title,
          directory: oRow.directory,
          time: { created: oRow.time_created, updated: oRow.time_updated }
        };
        const oParsed = parseOpenCodeExport({ info: oInfo, messages: aMessages });
        if (oParsed) aOut.push({ parsed: oParsed, key: `opencode-db:${sDbFile}#${oRow.id}`, dbFile: sDbFile, sessionId: oRow.id });
      }
    } finally { oDb.close(); }
  } catch { /* sqlite unavailable */ }
  return aOut;
}

async function scanOpenCode(aRoots, iLimit) {
  const aFound = [];
  for (const sRoot of aRoots) {
    // 1. SQLite database (opencode.db in newer OpenCode versions)
    const sDb = path.join(sRoot, 'opencode.db');
    if (await stat(sDb).then(o => o.isFile(), () => false)) {
      const aDbSessions = await readOpenCodeSqliteSessions(sDb, iLimit);
      for (const { parsed, key } of aDbSessions) {
        if (aFound.length >= iLimit) break;
        aFound.push({
          key,
          source: 'opencode',
          sourceLabel: 'OpenCode',
          file: sDb,
          externalId: parsed.externalId,
          title: parsed.title,
          workspace: parsed.workspace,
          started: parsed.started,
          updated: parsed.updated,
          messageCount: parsed.messageCount,
          turnCount: parsed.turnCount,
          model: parsed.selection?.model || ''
        });
      }
    }
    // 2. File-based storage: storage/session/<projectID>/<sessionID>.json
    const sStorage = path.join(sRoot, 'storage');
    const sSessionRoot = path.join(sStorage, 'session');
    const aProjDirs = await readdir(sSessionRoot, { withFileTypes: true }).catch(() => []);
    const aFiles = [];
    for (const oProj of aProjDirs) {
      const sSub = path.join(sSessionRoot, oProj.name);
      if (oProj.isDirectory()) {
        const aSub = await readdir(sSub).catch(() => []);
        for (const sF of aSub.filter(f => f.endsWith('.json'))) {
          const sFull = path.join(sSub, sF);
          const oSt = await stat(sFull).catch(() => null);
          if (oSt?.isFile()) aFiles.push({ file: sFull, mtime: oSt.mtimeMs });
        }
      } else if (oProj.isFile() && oProj.name.endsWith('.json')) {
        const oSt = await stat(sSub).catch(() => null);
        if (oSt?.isFile()) aFiles.push({ file: sSub, mtime: oSt.mtimeMs });
      }
    }
    aFiles.sort((a, b) => b.mtime - a.mtime);
    for (const oItem of aFiles) {
      if (aFound.length >= iLimit) break;
      try {
        const oParsed = await readOpenCodeStorageSession(sStorage, oItem.file);
        if (!oParsed) continue;
        aFound.push({
          key: `opencode:${sStorage}|${oItem.file}`,
          source: 'opencode',
          sourceLabel: 'OpenCode',
          file: oItem.file,
          externalId: oParsed.externalId,
          title: oParsed.title,
          workspace: oParsed.workspace,
          started: oParsed.started,
          updated: oParsed.updated || oItem.mtime,
          messageCount: oParsed.messageCount,
          turnCount: oParsed.turnCount,
          model: oParsed.selection?.model || ''
        });
      } catch { /* skip */ }
    }
  }
  return aFound;
}

export async function discoverExternalSessions({ source = 'all', limit = 60, roots = null } = {}) {
  const oRoots = roots ?? defaultExternalRoots();
  const iPerSource = source === 'all' ? Math.max(15, Math.ceil(limit / 2)) : limit;
  const aTasks = [];
  if (source === 'all' || source === 'vscode') aTasks.push(scanVsCode(oRoots.vscode ?? [], iPerSource));
  if (source === 'all' || source === 'copilot') aTasks.push(scanCopilot(oRoots.copilot ?? [], iPerSource));
  if (source === 'all' || source === 'codex') aTasks.push(scanCodex(oRoots.codex ?? [], iPerSource));
  if (source === 'all' || source === 'opencode') aTasks.push(scanOpenCode(oRoots.opencode ?? [], iPerSource));

  const aLists = await Promise.all(aTasks);
  const aAll = aLists.flat().sort((a, b) => (b.updated || 0) - (a.updated || 0));
  const oCounts = { vscode: 0, copilot: 0, codex: 0, opencode: 0 };
  for (const oItem of aAll) {
    if (Object.hasOwn(oCounts, oItem.source)) oCounts[oItem.source]++;
  }
  return { sessions: aAll.slice(0, limit), counts: oCounts };
}

async function loadExternalSessionByKey(sKey, oRoots) {
  const iSep = String(sKey || '').indexOf(':');
  if (iSep < 0) throw new Error('Invalid external session key.');
  const sPrefix = sKey.slice(0, iSep);
  const sRest = sKey.slice(iSep + 1);

  const isUnder = async (sTarget, aAllowed) => {
    const sReal = await realpath(sTarget);
    for (const sRoot of aAllowed ?? []) {
      const sRealRoot = await realpath(sRoot).catch(() => null);
      if (!sRealRoot) continue;
      const sRel = path.relative(sRealRoot, sReal);
      if (sRel !== '..' && !sRel.startsWith(`..${path.sep}`) && !path.isAbsolute(sRel)) return sReal;
    }
    throw new Error('Selected session is outside recognized harness folders.');
  };

  if (sPrefix === 'vscode') {
    const sReal = await isUnder(sRest, oRoots.vscode);
    let sWorkspace = '';
    const sWsJson = path.join(path.dirname(path.dirname(sReal)), 'workspace.json');
    try {
      const oWs = JSON.parse(await readFile(sWsJson, 'utf8'));
      sWorkspace = normalizeWorkspacePath(oWs.folder || oWs.workspace || '');
    } catch { /* empty window session */ }
    return parseVsCodeSession(await readFile(sReal, 'utf8'), { file: sReal, workspace: sWorkspace });
  }
  if (sPrefix === 'copilot') {
    const sRealDir = await isUnder(sRest, oRoots.copilot);
    const sEvents = await readFile(path.join(sRealDir, 'events.jsonl'), 'utf8');
    const sYaml = await readFile(path.join(sRealDir, 'workspace.yaml'), 'utf8').catch(() => '');
    return parseCopilotSession(sEvents, { workspaceYaml: sYaml, dirName: path.basename(sRealDir) });
  }
  if (sPrefix === 'codex') {
    const sReal = await isUnder(sRest, oRoots.codex);
    return parseCodexRollout(await readFile(sReal, 'utf8'), { file: sReal });
  }
  if (sPrefix === 'opencode') {
    const [sStorage, sFile] = sRest.split('|');
    const sReal = await isUnder(sFile, oRoots.opencode);
    const sRealStorage = await isUnder(sStorage, oRoots.opencode);
    return readOpenCodeStorageSession(sRealStorage, sReal);
  }
  if (sPrefix === 'opencode-db') {
    const iHash = sRest.lastIndexOf('#');
    const sDb = sRest.slice(0, iHash);
    const sSessionId = sRest.slice(iHash + 1);
    const sRealDb = await isUnder(sDb, oRoots.opencode);
    const aSessions = await readOpenCodeSqliteSessions(sRealDb, 500);
    return aSessions.find(o => o.sessionId === sSessionId)?.parsed ?? null;
  }
  throw new Error(`Unsupported external session source: ${sPrefix}`);
}

export async function importExternalSessions(sHome = harnessHome, aKeys, { targetProject = '', roots = null } = {}) {
  if (!Array.isArray(aKeys) || !aKeys.length) throw new Error('Choose at least one session to import.');
  const oRoots = roots ?? defaultExternalRoots();
  const aResults = [];
  const oAddedProjects = new Set();

  for (const sKey of aKeys) {
    try {
      const oParsed = await loadExternalSessionByKey(sKey, oRoots);
      if (!oParsed) throw new Error('Session contains no user/assistant messages.');
      const oRes = await writeImportedSession(sHome, {
        id: randomUUID(),
        workspace: oParsed.workspace,
        started: oParsed.started,
        harness: oParsed.sourceLabel,
        selection: oParsed.selection,
        title: oParsed.title,
        messages: oParsed.messages,
        turns: oParsed.turns
      }, { targetProject, onConflict: 'duplicate' });
      aResults.push({ ...oRes, source: oParsed.sourceLabel, externalId: oParsed.externalId });
      oAddedProjects.add(oRes.workspace);
    } catch (oError) {
      aResults.push({ status: 'failed', key: sKey, error: oError.message });
    }
  }

  if (oAddedProjects.size) {
    await updateConfig(sHome, oConfig => {
      const aExisting = oConfig.projects ?? [];
      for (const sProj of oAddedProjects) {
        if (!aExisting.some(s => !path.relative(s, sProj))) aExisting.push(sProj);
      }
      oConfig.projects = aExisting;
    });
  }

  return {
    imported: aResults.filter(o => o.status === 'imported').length,
    failed: aResults.filter(o => o.status === 'failed').length,
    projects: [...oAddedProjects],
    results: aResults
  };
}
