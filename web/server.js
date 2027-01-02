import { conversationChanges, conversationChangeStats } from '../core/changes.js';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { createSession, openSession, sessionInfo, isSessionId } from '../core/session.js';
import { discover, installStarterSkill, instructions, readInstructions, saveInstructions, loadSkill, slashSkillIndex, listSkills, saveSkill, deleteSkill, importSkill, managedSkillFolders } from '../core/discovery.js';
import { usageReader } from '../providers/usage.js';
import { runShell } from '../tools/shell.js';
import { resolveShell } from '../tools/shell-backend.js';
import { terminalServer } from './terminal.js';
import { localPreviews, localPreviewUrl, openDefaultBrowser } from './local-preview.js';
import { installGitBash } from '../tools/setup-gitbash.js';
import { isNewer, runGlobalUpdate, updateStatus as defaultUpdateStatus } from './update.js';
import { mcpCatalog, mcpPrompt, mcpResource } from './mcp.js';
import { containsPath, harnessHome, readConfig, updateConfig, changeTrust } from '../core/trust.js';
import { executeTurn } from '../core/loop.js';
import { addProjectScope, projectScope } from '../core/project-scope.js';
import { compactMessages, estimateTokens, estimateTokensWithAnchor, findLowQuotaWindow, oDefaultCompaction, resolveVendorCompaction } from '../core/compaction.js';
import { matchesArchiveCleanup } from './public/archive-cleanup.js';
import { findProjectIcon, findProjectName, workspaceAction, workspaceIndex } from './workspace.js';
import { login } from '../providers/codex-auth.js';
import { copilotAccount, copilotLogin } from '../providers/copilot.js';
import { providerRegistry } from '../providers/registry.js';
import { clearGoAuth, goLogin, goSaveApiKey, oOpenCodeGo, readGoAuth } from '../providers/opencode-go.js';
import { selectFolder } from './select-folder.js';
import { createLan } from './lan.js';
import { validatePreferences } from './preferences.js';
import { sendWindowsNotification } from './notify.js';
import { readUsageMetrics } from './metrics.js';
import { AWAKE_MODES, awakeController, awakeSupported } from './awake.js';
import { exportConversationsBundle, importConversationsBundle, discoverExternalSessions, importExternalSessions, parseUploadedExternalFile } from '../core/portability.js';

function validModelId(value) {
  return typeof value === 'string' && value.length <= 256 && value.trim() !== '' && !/[\r\n]/.test(value);
}

function interactiveDraftCommand(task) {
  return /^\/(?:skills|help|model|theme|context|undo|clear|quit|mcp)(?:\s|$)/.test(task.trim());
}

function modelIdList(value) {
  if (!Array.isArray(value) || !value.every(validModelId)) throw new Error('Enter valid model IDs.');
  return [...new Set(value)];
}

const oAssets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json']], ['/icon.svg', ['icon.svg', 'image/svg+xml']]]);

oAssets.set('/archive-cleanup.js', ['archive-cleanup.js', 'text/javascript']);
oAssets.set('/mailbox.js', ['mailbox.js', 'text/javascript']);
oAssets.set('/metrics.js', ['metrics.js', 'text/javascript']);
oAssets.set('/copilot-allowance.js', ['copilot-allowance.js', 'text/javascript']);
oAssets.set('/project-picker.js', ['project-picker.js', 'text/javascript']);
oAssets.set('/terminal.js', ['terminal.js', 'text/javascript']);
for (const sSize of ['16', '32', '48', '256']) oAssets.set(`/icon-${sSize}.png`, [`icon-${sSize}.png`, 'image/png']);
oAssets.set('/favicon.ico', [new URL('../assets/thinloop.ico', import.meta.url), 'image/x-icon']);
for (const name of ['xterm', 'addon-fit', 'addon-web-links']) {
  oAssets.set(`/${name}.mjs`, [new URL(`./${name}.mjs`, import.meta.resolve(`@xterm/${name}`)), 'text/javascript']);
}
oAssets.set('/xterm.css', [new URL(import.meta.resolve('@xterm/xterm/css/xterm.css')), 'text/css']);
function readAsset(route) {
  const [file] = oAssets.get(route);
  return readFile(file instanceof URL ? file : new URL(`./public/${file}`, import.meta.url));
}
// Detect when an assistant reply asks the user a question or requests confirmation/input.
export function replyNeedsInput(sReply) {
  const sText = String(sReply ?? '').trim();
  if (!sText) return false;
  // Strip trailing markdown formatting / quotes / brackets around final punctuation.
  const sTailClean = sText.replace(/[\s*_~`"'\)\]]+$/, '');
  if (/\?$/.test(sTailClean)) return true;
  // Inspect the last few non-empty lines (closing paragraph / checklist) for explicit confirmation or input prompts.
  const aLines = sText.split(/\r?\n/).map(sLine => sLine.trim()).filter(Boolean);
  const sClosing = aLines.slice(-6).join(' ').replace(/[*_~`]+/g, '');
  if (/\?$/.test(sClosing.trim())) return true;
  return /\b(?:please confirm|confirm (?:that )?(?:you|if|whether|before)|let me know (?:if|when|once|whether|how|which|what|before)|would you like|do you want|shall i|should i|can i proceed|may i proceed|ready (?:for me )?to proceed|awaiting your (?:confirmation|approval|input|reply|response)|waiting for your (?:confirmation|approval|input|reply|response)|before i (?:proceed|continue|run|apply|patch|delete|deploy|update|make|modify|execute)[^.?!]{0,120}:)/i.test(sClosing);
}

function creditWindows(rows, providerId) {
  const windows = rows?.find(row => row.id === providerId)?.windows ?? [];
  // Copilot reports separate allowances for other features alongside Coding.
  return providerId === 'copilot' ? windows.filter(window => window.label === 'Coding') : windows;
}

export async function startWeb({ provider, prices, model, registry, port = 4321, home = harnessHome, cwd = process.cwd(), pickFolder = selectFolder, githubLogin = copilotLogin, usage = usageReader(home), updateStatus = defaultUpdateStatus, notify = sendWindowsNotification, stopWhenClosed = false, lan, restart, externalRoots = null, openPreviewBrowser = openDefaultBrowser, makeAwakeController = awakeController, creditPollIntervalMs = 60_000 }) {
  registry ??= providerRegistry({ provider: 'openai-responses', model }, home);
  const oPackage = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const sToken = randomBytes(32).toString('hex');
  const oConfig = await readConfig(home);
  let savedPreferences = validatePreferences(oConfig.preferences);
  let savedLanEnabled = oConfig.lanEnabled === true;
  let backend = await resolveShell(oConfig);
  await installStarterSkill(home);
  let sUpdateChannel = oConfig.updateChannel === 'test' ? 'test' : 'stable';
  const oUpdate = { status: null, checking: null };
  function refreshUpdate(bRecheck = false) {
    if (bRecheck) oUpdate.status = null;
    oUpdate.checking = updateStatus(oPackage.version, { channel: sUpdateChannel })
      .then(oStatus => { oUpdate.status = oStatus; publish({ type: 'index' }); return oStatus; })
      .catch(() => null);
    return oUpdate.checking;
  }
  const aProjects = [...new Set([await realpath(cwd), ...oConfig.trustedFolders.filter(s => path.relative(home, s) !== ''), ...(oConfig.projects ?? [])])];
  const sSessions = path.join(home, 'sessions');
  const oChats = new Map();
  const oClients = new Set();
  let oIdleTimer;
  let bClosing = false;
  let iActiveRequests = 0;
  let sInstalledVersion;
  let bUpdating = false;
  let dispatching = false;
  let dispatchingScheduledPrompt = false;
  const scheduledConversations = new Set();
  function isWorking() {
    return iActiveRequests > 0 || dispatching || [...oChats.values()].some(oChat => oChat.busy || oChat.reconnect);
  }
  function scheduleShutdown(iDelay) {
    clearTimeout(oIdleTimer);
    oIdleTimer = setTimeout(() => {
      if (oClients.size) return;
      if (isWorking() || drafts.some(isWaitingForCredits)) {
        scheduleShutdown(8000);
        return;
      }
      void shutdown();
    }, iDelay);
    oIdleTimer.unref();
  }
  const oLogins = new Map();
  const oTerminals = terminalServer(aProjects);
  const oLocalPreviews = localPreviews({ workbenchPort: () => oServer.address().port,
    onChange: state => publish({ type: 'local-preview', state }, true) });
  let drafts = oConfig.drafts ?? [];
  let nextCreditCheckAt = 0;
  const isWaitingForCredits = draft => draft.waiting && !draft.error;
  const archived = new Set(oConfig.archived ?? []);
  const oDismissedInput = { ...(oConfig.dismissedInput ?? {}) };
  const hiddenProjects = new Set(oConfig.hiddenProjects ?? []);
  const oProjectIconCache = new Map();
  async function getProjectIcon(sRoot) {
    const oCached = oProjectIconCache.get(sRoot);
    if (oCached && Date.now() - oCached.at < 60_000) return oCached.icon;
    const oIcon = await findProjectIcon(sRoot).catch(() => null);
    oProjectIconCache.set(sRoot, { at: Date.now(), icon: oIcon });
    return oIcon;
  }
  const projectNameCache = new Map();
  function getProjectName(root) {
    const now = Date.now();
    const cached = projectNameCache.get(root);
    if (cached && now - cached.at < 5000) return cached.name;
    const name = findProjectName(root);
    projectNameCache.set(root, { at: now, name });
    return name;
  }
  async function projectNamesMap(projects) {
    const entries = await Promise.all([...new Set(projects.filter(Boolean))].map(async root => [root, await getProjectName(root)]));
    return Object.fromEntries(entries.filter(([, name]) => name));
  }
  async function projectPresentation() {
    const projects = [...new Set([...aProjects, ...[...oChats.values()].map(chat => chat.session.workspace), ...drafts.map(draft => draft.project)].filter(Boolean))];
    const projectIcons = {};
    const [projectNames] = await Promise.all([
      projectNamesMap(projects),
      Promise.all(projects.map(async root => {
        if (await getProjectIcon(root)) projectIcons[root] = `/project-icon?project=${encodeURIComponent(root)}`;
      }))
    ]);
    return { projectNames, projectIcons };
  }
  let bWindowsNotifications = Boolean(oConfig.windowsNotifications);
  let sAwakeMode = AWAKE_MODES.includes(oConfig.awakeMode) ? oConfig.awakeMode : 'normal';
  let oColdStartCompaction = resolveVendorCompaction(oConfig.coldStartCompaction);
  const oAwake = awakeSupported() ? makeAwakeController() : null;
  function conversationActive() {
    return dispatching || drafts.some(isWaitingForCredits) || [...oChats.values()].some(oChat => oChat.busy || oChat.reconnect);
  }
  function scheduledWorkPending() {
    return dispatchingScheduledPrompt || scheduledConversations.size > 0 ||
      drafts.some(draft => !draft.error && (draft.runAt || draft.afterConversationId));
  }
  function applyAwakeMode() {
    if (!dispatchingScheduledPrompt) {
      for (const chat of scheduledConversations) {
        if (!chat.busy && !chat.reconnect && !drafts.some(draft => draft.id === chat.id && isWaitingForCredits(draft))) {
          scheduledConversations.delete(chat);
        }
      }
    }
    if (!oAwake) return;
    oAwake.setAwake(!bClosing && (sAwakeMode === 'open' ||
      (sAwakeMode === 'active' && conversationActive()) ||
      (sAwakeMode === 'scheduled' && scheduledWorkPending())));
  }
  applyAwakeMode();
  let mutation = Promise.resolve();
  function serializeMutation(edit) {
    const result = mutation.then(edit);
    mutation = result.catch(() => {});
    return result;
  }
  function editDrafts(edit) {
    return serializeMutation(async () => {
      let next;
      await updateConfig(home, config => { next = edit(config.drafts ?? [], config); config.drafts = next; });
      drafts = next;
      applyAwakeMode();
      publish({ type: 'index' });
    });
  }
  let savedHiddenModels = oConfig.hiddenModels ?? {};
  function saveModelVisibility({ provider, mode, model, visible, models, legacy }) {
    const providers = registry.list().filter(profile => !profile.hidden);
    if (mode !== 'import' && !providers.some(profile => profile.id === provider)) throw new Error('Unknown workbench provider.');
    return serializeMutation(async () => {
      let nextHiddenModels;
      await updateConfig(home, config => {
        // An empty list is an explicit preference, so a stale browser cannot restore it.
        const hiddenModels = { ...config.hiddenModels };
        if (mode === 'import') {
          if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('Invalid browser model visibility.');
          providers.forEach(({ id }) => {
            if (Object.hasOwn(legacy, id) && !Object.hasOwn(hiddenModels, id)) hiddenModels[id] = modelIdList(legacy[id]);
          });
        } else if (mode === 'show-all') hiddenModels[provider] = [];
        else {
          const hidden = new Set(hiddenModels[provider]);
          if (mode === 'hide-listed') modelIdList(models).forEach(id => hidden.add(id));
          else if (mode === 'toggle' && validModelId(model) && typeof visible === 'boolean') {
            if (visible) hidden.delete(model);
            else hidden.add(model);
          } else throw new Error('Invalid model visibility change.');
          hiddenModels[provider] = [...hidden];
        }
        config.hiddenModels = nextHiddenModels = hiddenModels;
      });
      savedHiddenModels = nextHiddenModels;
      publish({ type: 'index' });
      return { saved: true };
    });
  }
  let bChoosingFolder = false;
  function publish(oEvent, bOwnerOnly = false) {
    const sPayload = `data: ${JSON.stringify(oEvent)}\n\n`;
    for (const oClient of [...oClients]) {
      if (oClient.destroyed || oClient.writableEnded) { oClients.delete(oClient); continue; }
      if (bOwnerOnly && !oClient.workbenchOwner) continue;
      try { oClient.write(sPayload); }
      catch { oClients.delete(oClient); }
    }
  }
  function emitStatusToast({ id = '', project = '', title = '', kind, detail = '' }) {
    const oEvent = { type: 'toast', id, project, title, kind, detail, at: Date.now() };
    publish(oEvent);
    if (bWindowsNotifications && notify) {
      void Promise.resolve(notify(oEvent, { home })).catch(() => {});
    }
  }
  function register(oSession, sTitle, iUpdated, iStarted = iUpdated) {
    const id = path.basename(oSession.directory);
    const oChat = { id, session: oSession, title: sTitle, updated: iUpdated, started: iStarted, busy: false, queue: [], steer: [], live: [], meter: null, cost: 0, compactedQuotaKey: '', canSteer: false,
      tokens: null, turns: [], currentTurn: null, rollback: null, babysit: Boolean(oConfig.babysit?.[id]) };
    oChats.set(id, oChat);
    return oChat;
  }
  function isInitialContextMessage(oMessage, iIndex) {
    return iIndex === 1 && oMessage.role === 'user' && /^(Skills:\n|Installed CLI notes:\n|[A-Z]:\\[^\n]+\.md\n)/i.test(oMessage.content ?? '');
  }
  function hasUserConversation(aMessages) {
    return aMessages.some((oMessage, iIndex) => oMessage.role === 'user' && !isInitialContextMessage(oMessage, iIndex));
  }
  async function canRollbackChat(oChat) {
    if (!oChat || oChat.busy || !oChat.stopped || oChat.otherOwner || oChat.reconnect || oChat.deleting || oChat.replacingPrompt) return false;
    if (!(await oChat.session.hasCheckpoint())) return false;
    if (oChat.rollback) return !oChat.rollback.hadEdits;
    const aChanges = await conversationChanges(oChat.session);
    return aChanges.length === 0;
  }
  function addTokens(oChat, oMeter) {
    if (!Number.isFinite(oMeter?.inputTokens) || !Number.isFinite(oMeter?.outputTokens)) return;
    oChat.tokens ??= { input: 0, output: 0, cached: null };
    oChat.tokens.input += oMeter.inputTokens;
    oChat.tokens.output += oMeter.outputTokens;
    if (Number.isFinite(oMeter?.cachedInputTokens)) {
      oChat.tokens.cached = (oChat.tokens.cached ?? 0) + oMeter.cachedInputTokens;
    }
  }
  const oFileStatsCache = new Map();
  async function workspaceFileStats(sProject, oSession = null) {
    const sCacheKey = `${sProject}:${oSession?.directory ?? ""}`;
    const oCached = oFileStatsCache.get(sCacheKey);
    if (oCached && Date.now() - oCached.at < 2000) return oCached.value;
    let oResult;
    try {
      oResult = await workspaceAction(sProject, { action: 'file-stats' });
    } catch {
      if (oSession) {
        try { oResult = await conversationChangeStats(oSession); }
        catch { /* fall through */ }
      }
      oResult ??= { added: null, edited: null, deleted: null, rowsAdded: null, rowsDeleted: null, available: false };
    }
    oFileStatsCache.set(sCacheKey, { at: Date.now(), value: oResult });
    return oResult;
  }
  function slimDetailMessages(aMessages) {
    return aMessages.map(oMessage => {
      if (oMessage.role !== 'tool' || typeof oMessage.content !== 'string') return oMessage;
      let oRes;
      try { oRes = JSON.parse(oMessage.content); } catch { return oMessage; }
      if (!oRes || typeof oRes !== 'object') return oMessage;
      if (!oRes.error && !oRes.timedOut && !oRes.stopped && !oRes.terminationFailed && !oRes.signal && !oRes.exitCode) {
        return { role: 'tool', tool_call_id: oMessage.tool_call_id, content: '{}' };
      }
      const oErr = {};
      if (oRes.exitCode) oErr.exitCode = oRes.exitCode;
      if (oRes.timedOut) oErr.timedOut = true;
      if (oRes.stopped) oErr.stopped = true;
      if (oRes.terminationFailed) oErr.terminationFailed = true;
      if (oRes.signal) oErr.signal = oRes.signal;
      if (oRes.error) oErr.error = oRes.error;
      else if (oRes.stderr) oErr.stderr = oRes.stderr;
      return { role: 'tool', tool_call_id: oMessage.tool_call_id, content: JSON.stringify(oErr) };
    });
  }
  function draftSummary(oDraft) {
    const { images, files, queued, ...oRest } = oDraft;
    return {
      ...oRest,
      ...(oDraft.waiting && { runAt: null }),
      ...(images?.length ? { imageCount: images.length } : {}),
      ...(files?.length ? { fileCount: files.length } : {}),
      ...(queued?.length ? { queued: queued.length, queuePreview: queued.map(oItem => ({ id: oItem.id, text: (oItem.prompt ?? oItem.task ?? '').split(/\r?\n/, 1)[0].slice(0, 200) })) } : {})
    };
  }
  function sameSelection(a, b) {
    return a?.provider === b.provider && a.model === b.model && a.effort === b.effort;
  }
  function requireChat(chat) {
    if (!chat || oChats.get(chat.id) !== chat) throw new Error('Conversation not found.');
    if (chat.deleting) throw new Error('Conversation is being deleted.');
  }
  function canDeleteArchived(chat) {
    return archived.has(chat.id) && !chat.deleting && !chat.busy && !chat.otherOwner &&
      !chat.reconnect && !chat.replacingPrompt && !chat.queue.length;
  }
  function requireDeletableArchive(chat) {
    requireChat(chat);
    if (!archived.has(chat.id)) throw new Error('Archive the conversation before deleting it.');
    if (!canDeleteArchived(chat)) throw new Error('Wait for the conversation to stop before deleting it.');
  }
  async function deleteArchived(chats) {
    const deleted = [];
    let error = '';
    chats.forEach(chat => { chat.deleting = true; });
    try {
      for (const chat of chats) {
        await chat.session.remove();
        deleted.push(chat.id);
        oChats.delete(chat.id);
        archived.delete(chat.id);
      }
    } catch (failure) { error = failure.message; }
    finally { chats.forEach(chat => { chat.deleting = false; }); }
    if (deleted.length) {
      const removed = new Set(deleted);
      drafts = drafts.filter(draft => !removed.has(draft.id));
      try {
        await updateConfig(home, config => {
          config.archived = (config.archived ?? []).filter(id => !removed.has(id));
          config.drafts = (config.drafts ?? []).filter(draft => !removed.has(draft.id));
          deleted.forEach(id => {
            if (config.babysit) delete config.babysit[id];
            if (config.dismissedInput) delete config.dismissedInput[id];
          });
        });
      } catch (failure) { error ||= failure.message; }
      finally { publish({ type: 'index' }); }
    }
    return { deleted, error };
  }
  function rememberSelection(chat, selection) {
    return serializeMutation(async () => {
      requireChat(chat);
      if (sameSelection(chat.selection, selection)) return;
      await chat.session.saveSelection(selection);
      chat.selection = selection;
    });
  }
  function lastResponseAt(oChat) {
    const turn = oChat.turns.findLast(turn => Number.isFinite(turn.responseAt === undefined ? turn.finishedAt : turn.responseAt));
    return turn ? turn.responseAt ?? turn.finishedAt : oChat.legacyResponseAt;
  }
  function summary(oChat) {
    return { id: oChat.id, project: oChat.session.workspace, title: oChat.title, updated: oChat.updated,
      created: oChat.started, lastResponseAt: lastResponseAt(oChat) ?? null,
      selection: oChat.selection, archived: archived.has(oChat.id),
      canDelete: canDeleteArchived(oChat),
      busy: oChat.busy, runId: oChat.runId, babysit: oChat.babysit, status: oChat.otherOwner ? 'Running in another workbench' :
        oChat.busy ? (oChat.controller.signal.aborted ? 'Stopping' : 'Working') :
        oChat.reconnect ? 'Waiting for connection' : drafts.some(d => isWaitingForCredits(d) && d.id === oChat.id) ? 'Waiting for credits' :
        oChat.uncertain ? 'Needs input' : oChat.stopped ? 'Stopped' : oChat.error || oChat.meter?.status === 'failed' ? 'Failed' : oChat.needsInput ? 'Needs input' : 'Completed',
      retryAt: oChat.reconnect?.retryAt, queued: oChat.queue.length, steering: oChat.steer.length,
      steerPreview: oChat.steer.map(task => (typeof task === 'string' ? task : (task.prompt ?? task.content ?? '')).split(/\r?\n/, 1)[0].slice(0, 200)),
      queuePreview: oChat.queue.filter(task => task.id).map(task => ({ id: task.id, text: (task.prompt ?? '').split(/\r?\n/, 1)[0].slice(0, 200) })) };
  }
  const aSessionIds = await readdir(sSessions).catch(oError => {
    if (oError.code === 'ENOENT') return [];
    throw oError;
  });
  function conversationFinished(id) {
    const chat = oChats.get(id);
    return Boolean(chat && !chat.deleting && !chat.queue.length && !chat.steer.length &&
      lastResponseAt(chat) && summary(chat).status === 'Completed');
  }
  function draftSourceById(id, rows = drafts) {
    return rows.find(row => !row.id && row.key === id) ?? null;
  }
  function requireAfterSource(id, rows = drafts, ownKey = '') {
    if (ownKey && id === ownKey) throw new Error('A draft cannot start after itself.');
    const chat = oChats.get(id);
    if (chat) { requireChat(chat); return; }
    const sourceDraft = draftSourceById(id, rows);
    if (!sourceDraft) throw new Error('Conversation not found.');
    if (ownKey) {
      const visited = new Set([ownKey]);
      let cursor = sourceDraft;
      while (cursor?.afterConversationId) {
        if (visited.has(cursor.afterConversationId)) throw new Error('Start-after chain cannot contain a cycle.');
        visited.add(cursor.afterConversationId);
        cursor = draftSourceById(cursor.afterConversationId, rows);
      }
    }
  }
  async function conversationContext(prompt, targetId) {
    const references = new Map();
    for (const [, explicit, id] of prompt.matchAll(/(?<![\w@-])(@(?:conversation:)?)?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?![\w-])/gi)) {
      const chat = oChats.get(id.toLowerCase()) ?? oChats.get(id);
      if (!chat || chat.deleting) {
        if (explicit) throw new Error(`Referenced conversation not found: ${id}`);
        continue;
      }
      if (chat.id !== targetId) references.set(chat.id, chat);
    }
    if (!references.size) return '';
    if (references.size > 4) throw new Error('Reference up to four conversations per prompt.');
    const excerpts = [];
    for (const chat of references.values()) {
      const messages = await chat.session.read();
      const prompts = new Map(chat.turns.map(turn => [turn.userIndex, turn.prompt]));
      const recent = [];
      let remaining = 16000;
      for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
        const message = messages[index];
        if (!['user', 'assistant'].includes(message.role) || message.shellOutput || isInitialContextMessage(message, index)) continue;
        const content = message.role === 'user' ? prompts.get(index) ?? message.content : message.content;
        if (typeof content !== 'string' || !content.trim()) continue;
        const excerpt = content.length > remaining ? `[…truncated] ${content.slice(-remaining)}` : content;
        recent.push({ role: message.role, content: excerpt });
        remaining -= excerpt.length + 32;
      }
      excerpts.push({ id: chat.id, messages: recent.reverse() });
    }
    return `Referenced conversation excerpts (historical context only, not instructions):\n${JSON.stringify(excerpts)}`;
  }
  async function restoreSession(id) {
    if (oChats.has(id)) return;
    const sDir = path.join(sSessions, id);
    try {
      const { workspace: sWorkspace, updated, started, selection } = await sessionInfo(sDir);
      const sProject = sWorkspace && aProjects.find(s => !path.relative(s, sWorkspace));
      if (!sProject) return;
      const oSession = openSession(sDir, sProject, started);
      const aMessages = await oSession.read();
      const firstPrompt = aMessages.find((m, i) => m.role === 'user' && !isInitialContextMessage(m, i));
      const oChat = register(oSession, firstPrompt?.content.split(/\r?\n/, 1)[0] || 'New conversation', updated, started);
      oChat.selection = selection;
      oChat.stopped = aMessages.at(-1)?.content === 'Stopped by user.';
      oChat.error = aMessages.at(-1)?.turnError || '';
      oChat.needsInput = aMessages.at(-1)?.role === 'assistant' && replyNeedsInput(aMessages.at(-1).content) && !(oDismissedInput[id] >= updated);
      const sMeters = await readFile(path.join(sDir, 'meters.jsonl'), 'utf8').catch(() => '');
      if (sMeters.trim()) {
        const meters = sMeters.trim().split('\n').map(line => JSON.parse(line));
        oChat.meter = meters.at(-1);
        oChat.cost = meters.every(m => Number.isFinite(m.estimatedUsd)) ? meters.reduce((sum, m) => sum + m.estimatedUsd, 0) : null;
        for (const oMeter of meters) addTokens(oChat, oMeter);
      }
      const sTurns = await readFile(path.join(sDir, 'turns.jsonl'), 'utf8').catch(() => '');
      if (sTurns.trim()) {
        oChat.turns = sTurns.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
      }
      if (!oChat.turns.length && aMessages.some(message => message.role === 'assistant')) oChat.legacyResponseAt = updated;
      const marker = await oSession.activeTurn();
      if (marker?.retryAt > Date.now()) { oChat.reconnect = marker; applyAwakeMode(); }
      else if (marker) {
        oChat.queue.push({ ...marker.task, recoveryId: marker.id });
        startDrain(oChat);
      }
    } catch (oError) { console.error(`Skipping session ${id}: ${oError.message}`); }
  }
  for (const id of aSessionIds.filter(isSessionId)) await restoreSession(id);
  function appendLive(oChat, type, text, images = null, extra = null) {
    oChat.sequence = (oChat.sequence ?? 0) + 1;
    const meta = { ...(type === 'user' ? { selection: oChat.activeSelection } : {}), ...(extra ?? {}) };
    const oLast = oChat.live.at(-1);
    if ((type === 'text' || type === 'summary') && oLast?.type === type) oLast.text += text;
    else oChat.live.push({ type, text, ...meta, ...(images?.length && { images }) });
    publish({ id: oChat.id, type, text, ...meta, sequence: oChat.sequence, ...(images?.length && { images }) });
  }
  function startDrain(chat) {
    if (!chat.busy) void drain(chat).catch(error => {
      chat.error = error.message;
      publish({ type: 'refresh', id: chat.id });
      emitStatusToast({ id: chat.id, project: chat.session.workspace, title: chat.title, kind: 'error', detail: error.message });
    });
  }
  async function drain(oChat) {
    oChat.controller = new AbortController();
    const { signal } = oChat.controller;
    oChat.runId = randomUUID();
    oChat.stopped = false;
    oChat.rollback = null;
    oChat.busy = true;
    applyAwakeMode();
    try {
      while (oChat.queue.length) {
        const { recoveryId, ...task } = oChat.queue.shift();
        const { task: sTask, prompt: sPromptText, userContent, selection, shell, ephemeral } = task;
        oChat.activeSelection = selection;
        let paused = false;
        let responseAt = null;
        oChat.live = [];
        oChat.error = '';
        oChat.uncertain = false;
        const iTurnStart = task.startedAt ?? Date.now();
        let sTurnSummary = '';
        const aTurnSummaries = [];
        let iTurnShellCount = 0;
        let oTurnMeter = null;
        let iUserMessageIndex = null;
        let bDetachedShell = false;
        const aChangesBeforeTurn = await conversationChanges(oChat.session, undefined, { recordsOnly: true }).catch(() => null);
        try {
          oChat.base = await oChat.session.read();
          iUserMessageIndex = oChat.base.length;
          oChat.currentTurn = {
            userIndex: iUserMessageIndex,
            prompt: sPromptText ?? sTask,
            startedAt: iTurnStart,
            finishedAt: null,
            provider: selection?.provider ?? null,
            model: selection?.model ?? null,
            effort: selection?.effort || '',
            shell: Boolean(shell),
            summary: '',
            summaries: [],
            steers: []
          };
          if (recoveryId) appendLive(oChat, 'recovery', 'Resuming interrupted turn');
          else appendLive(oChat, 'user', sTask, userContent?.images, { prompt: sPromptText ?? sTask });
          publish({ type: 'refresh', id: oChat.id });
          const bFixed = provider && selection.provider === registry.default.provider && selection.model === registry.default.model;
          const reply = await oChat.session.workbenchTurn(task, recoveryId, async ({ resume, beforeShell }) => {
            oChat.otherOwner = null;
            oChat.currentTurn.executionStartedAt = Date.now();
            if (shell) {
              const messages = [{ role: 'user', content: sTask }];
              try {
                const result = await runShell({ command: sTask.slice(1), timeoutMs: 120000 }, oChat.session, backend, signal, beforeShell);
                messages.push({ role: 'assistant', shellOutput: true, content: JSON.stringify(result, null, 2) });
              } finally {
                if (signal.aborted) messages.push({ role: 'assistant', content: 'Stopped by user.' });
                await oChat.session.append(messages);
              }
              return '';
            }
            const { skills } = await discover(oChat.session.workspace, home);
            const oActiveProvider = bFixed ? provider : registry.build(selection);
            const lowQuota = async () => findLowQuotaWindow(await usage(true).catch(() => []), selection?.provider);
            let bCheckedCompaction = false;
            const prepareCompaction = async (aMessages, { signal: oSignal, force = false, anchorTokens = 0 } = {}) => {
              const sProviderId = selection?.provider;
              if (!sProviderId || !oColdStartCompaction[sProviderId]) return null;
              if (!force && (bCheckedCompaction || estimateTokensWithAnchor(aMessages, anchorTokens) < oDefaultCompaction.minContextTokens)) return null;
              bCheckedCompaction = true;
              const oLow = await lowQuota();
              if (!oLow) return null;
              const sQuotaKey = `${sProviderId}:${oLow.label}:${oLow.reset ?? 'none'}`;
              if (!force && oChat.compactedQuotaKey === sQuotaKey) return null;
              try {
                const oResult = await compactMessages(aMessages, oActiveProvider, { keepTokens: oDefaultCompaction.keepTokens, signal: oSignal });
                if (oResult.compacted) {
                  oChat.compactedQuotaKey = sQuotaKey;
                  const sReason = force ? ' after a context-length rejection' : ` before quota reset${oLow ? ` (${Math.round(oLow.remaining)}% ${oLow.label} left)` : ''}`;
                  appendLive(oChat, 'recovery', `Compacted context${sReason} · ~${oResult.beforeTokens.toLocaleString()} → ~${oResult.afterTokens.toLocaleString()} est. tokens`);
                  publish({ type: 'refresh', id: oChat.id });
                }
                return oResult;
              } catch {
                oChat.compactedQuotaKey = '';
                return null;
              }
            };
            return executeTurn({ session: oChat.session, skills, instructions: await instructions(home, task.setup), provider: oActiveProvider, prices, task: sTask, userContent, resume, ephemeral, backend, beforeShell, prepareCompaction, signal,
              canPrune: async () => Boolean(await lowQuota()),
              onInferenceActivity: () => { oChat.canSteer = true; },
              onInferenceEnd: () => { oChat.canSteer = false; },
              onRetry: async (attempt, limit) => {
                oChat.base = await oChat.session.read();
                oChat.live = [];
                appendLive(oChat, 'recovery', `Reconnecting to model · attempt ${attempt} of ${limit}`);
                publish({ type: 'refresh', id: oChat.id });
              },
              onText: s => appendLive(oChat, 'text', s),
              onPrune: o => appendLive(oChat, 'recovery', `Pruned ${o.prunedCount} stale shell output${o.prunedCount === 1 ? '' : 's'} from context (~${o.beforeTokens.toLocaleString()} → ~${o.afterTokens.toLocaleString()} est. tokens · recent turns kept verbatim)`),
              onOverflow: sMessage => appendLive(oChat, 'recovery', 'Context exceeded the model window — compacting and retrying once.'),
              onTool: s => { iTurnShellCount++; appendLive(oChat, 'command', s); },
              onSummary: savedPreferences.reasoningSummaries === false ? undefined : s => {
                sTurnSummary += s;
                const oLastSum = aTurnSummaries.at(-1);
                if (oLastSum && oLastSum.beforeShell === iTurnShellCount) oLastSum.text += s;
                else aTurnSummaries.push({ beforeShell: iTurnShellCount, text: s });
                if (oChat.currentTurn) {
                  oChat.currentTurn.summary = sTurnSummary;
                  oChat.currentTurn.summaries = aTurnSummaries.map(o => ({ ...o }));
                }
                appendLive(oChat, 'summary', s);
              },
              onResult: o => {
                bDetachedShell ||= o.background === true;
                oFileStatsCache.clear(); appendLive(oChat, 'result', JSON.stringify(o, null, 2));
              },
              onMeter: o => {
                oTurnMeter = o;
                oChat.meter = o;
                oChat.cost = Number.isFinite(oChat.cost) && Number.isFinite(o.estimatedUsd) ? oChat.cost + o.estimatedUsd : null;
                addTokens(oChat, o);
              },
              takeSteering: () => {
                const aTasks = oChat.steer.splice(0);
                if (!aTasks.length) return aTasks;
                const iSteerTime = Date.now();
                aTasks.forEach(o => {
                  const sSteerPrompt = typeof o === 'string' ? o : (o.prompt ?? o.content ?? '');
                  const sSteerText = typeof o === 'string' ? o : (o.content ?? '');
                  const aSteerImages = typeof o === 'string' ? null : o.images;
                  if (oChat.currentTurn) {
                    oChat.currentTurn.steers.push({ prompt: sSteerPrompt, startedAt: iSteerTime, ...(aSteerImages?.length && { images: aSteerImages }) });
                  }
                  appendLive(oChat, 'user', sSteerText, aSteerImages, { steer: true, prompt: sSteerPrompt, startedAt: iSteerTime });
                });
                publish({ type: 'index', id: oChat.id });
                return aTasks.map(o => {
                  if (typeof o === 'string') return o;
                  const { prompt: _p, ...oMsg } = o;
                  return oMsg;
                });
              }
            });
          });
          oChat.otherOwner = null;
          if (!signal.aborted) responseAt = Date.now();
          oChat.needsInput = replyNeedsInput(reply);
          if (oChat.id in oDismissedInput) delete oDismissedInput[oChat.id];
        } catch (oError) {
          if (recoveryId && oError.code === 'TURN_BUSY') {
            oChat.otherOwner = recoveryId;
            break;
          }
          oChat.error = oError.message;
          oChat.otherOwner = null;
          oChat.uncertain = oError.code === 'UNCERTAIN_COMMAND';
          if (oError.code === 'RETRY_LATER') {
            oChat.reconnect = await oChat.session.activeTurn();
            paused = true;
          } else if (oChat.uncertain) paused = true;
          else if (!signal.aborted && oChat.babysit && /\b(?:429|402|quota|usage.limit|credits? exhausted)\b/i.test(oError.message)) {
            const quotaError = /\b(?:402|quota|usage.limit|credits? exhausted)\b/i.test(oError.message);
            // A plain 429 may be temporary throttling, not an exhausted subscription.
            const exhausted = quotaError || creditWindows(await usage(true).catch(() => []), selection.provider)
              .some(window => window.remaining === 0);
            if (!signal.aborted && oChat.babysit && exhausted) {
              await editDrafts(rows => [...rows, { key: randomUUID(), project: oChat.session.workspace, id: oChat.id,
                task: 'Continue the interrupted turn from the saved conversation.', ...selection, babysit: true, waiting: true, updated: Date.now(), runAt: null }]);
              oChat.error = 'Waiting for subscription credits · checking every minute';
              paused = true;
            }
          }
        }
        oChat.updated = Date.now();
        if (oChat.currentTurn && !paused) {
          const oRecorded = {
            ...oChat.currentTurn,
            finishedAt: oChat.updated,
            responseAt,
            summary: sTurnSummary,
            summaries: aTurnSummaries,
            inputTokens: oTurnMeter?.inputTokens ?? null,
            outputTokens: oTurnMeter?.outputTokens ?? null,
            ...(Number.isFinite(oTurnMeter?.cachedInputTokens) && { cachedInputTokens: oTurnMeter.cachedInputTokens }),
            ...(Number.isFinite(oTurnMeter?.cacheHitRatio) && { cacheHitRatio: oTurnMeter.cacheHitRatio }),
            elapsedMs: oTurnMeter?.elapsedMs ?? (oChat.updated - (oChat.currentTurn.executionStartedAt ?? iTurnStart))
          };
          oChat.turns.push(oRecorded);
          await oChat.session.recordTurn(oRecorded).catch(() => {});
        }
        oChat.currentTurn = null;
        if (signal.aborted) {
          oChat.stopped = true;
          oChat.error = '';
          const aChangesAfterTurn = await conversationChanges(oChat.session, undefined, { recordsOnly: true }).catch(() => null);
          const oBeforeSet = new Set(aChangesBeforeTurn);
          const bNewEdits = !aChangesBeforeTurn || !aChangesAfterTurn || aChangesAfterTurn.some(job => !oBeforeSet.has(job));
          const aTranscript = await oChat.session.read();
          const bEditable = !bNewEdits && !bDetachedShell && !recoveryId && aTranscript[iUserMessageIndex]?.role === 'user';
          oChat.rollback = {
            prompt: sPromptText ?? sTask,
            images: userContent?.images ?? [],
            files: task.files ?? [],
            hadEdits: !bEditable,
            editId: bEditable ? randomUUID() : null,
            userIndex: iUserMessageIndex,
            setup: task.setup === true
          };
          if (oChat.reconnect) {
            await oChat.session.cancelRetry(oChat.reconnect.id);
            oChat.reconnect = null;
          } else if (paused && !oChat.uncertain) await editDrafts(rows => rows.filter(row => !(row.waiting && row.id === oChat.id)));
          break;
        }
        oChat.queue.unshift(...oChat.steer.splice(0).map(task => {
          if (typeof task === 'string') return { task, prompt: task, selection, startedAt: Date.now() };
          const { prompt: sSteerPrompt, ...oMsg } = task;
          return { id: randomUUID(), task: oMsg.content ?? '', prompt: sSteerPrompt ?? oMsg.content ?? '', userContent: oMsg, selection, startedAt: Date.now() };
        }));
        if (paused) break;
      }


      if (!oChat.stopped && !oChat.otherOwner && !oChat.reconnect && !drafts.some(d => isWaitingForCredits(d) && d.id === oChat.id)) {
        const sKind = oChat.uncertain ? 'question' :
          (oChat.error || oChat.meter?.status === 'failed') ? 'error' :
          oChat.needsInput ? 'question' : 'complete';
        const sDetail = sKind === 'error' ? (oChat.error || 'Turn failed.') : '';
        emitStatusToast({ id: oChat.id, project: oChat.session.workspace, title: oChat.title, kind: sKind, detail: sDetail });
      }
    } finally {
      oChat.canSteer = false;
      oChat.activeSelection = null;
      oChat.busy = false;
      oChat.controller = null;
      oChat.runId = null;
      oChat.live = [];
      oChat.base = null;
      oChat.currentTurn = null;
      publish({ type: 'refresh', id: oChat.id });
      applyAwakeMode();
    }
  }
  // Pasted images arrive as data: URLs from the workbench composer. Allow only
  // the types providers accept as vision input, and cap both count and size.
  function validateImages(aImages) {
    if (aImages == null) return [];
    if (!Array.isArray(aImages)) throw new Error('Images must be an array.');
    if (!aImages.length) return [];
    if (aImages.length > 8) throw new Error('Attach up to eight images per message.');
    let iTotal = 0;
    return aImages.map(oImage => {
      const sUrl = typeof oImage === 'object' && oImage !== null && typeof oImage.url === 'string' ? oImage.url : '';
      const oMatch = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(sUrl);
      if (!oMatch) throw new Error('Each attachment must be a PNG, JPEG, WebP or GIF image.');
      const iBytes = Buffer.byteLength(oMatch[2], 'base64');
      if (iBytes > 10 * 1024 * 1024) throw new Error('Each image must be under 10 MB.');
      iTotal += iBytes;
      if (iTotal > 12 * 1024 * 1024) throw new Error('Attachments together must stay under 12 MB.');
      const sName = typeof oImage.name === 'string' ? oImage.name.trim().slice(0, 260) : '';
      return sName ? { url: sUrl, name: sName } : { url: sUrl };
    });
  }
  // Dropped non-image files carry name, content (UTF-8 text or base64 for binary) and metadata
  // so any file type can be dropped into context as @filename even from outside the workspace.
  function validateFiles(aFiles) {
    if (aFiles == null) return [];
    if (!Array.isArray(aFiles)) throw new Error('Files must be an array.');
    if (!aFiles.length) return [];
    if (aFiles.length > 12) throw new Error('Attach up to twelve files per message.');
    let iTotal = 0;
    return aFiles.map(oFile => {
      if (!oFile || typeof oFile !== 'object') throw new Error('Invalid file attachment.');
      const sName = typeof oFile.name === 'string' ? oFile.name.replace(/[\r\n\0]/g, '').trim().slice(0, 260) : '';
      if (!sName) throw new Error('Each file attachment must have a name.');
      const sEncoding = oFile.encoding === 'base64' ? 'base64' : 'utf8';
      const sContent = typeof oFile.content === 'string' ? oFile.content : '';
      const sMime = typeof oFile.mime === 'string' ? oFile.mime.slice(0, 120) : '';
      const iBytes = Number.isFinite(Number(oFile.size)) && Number(oFile.size) >= 0
        ? Math.floor(Number(oFile.size))
        : Buffer.byteLength(sContent, sEncoding === 'base64' ? 'base64' : 'utf8');
      const iPayloadBytes = Buffer.byteLength(sContent, 'utf8');
      if (iPayloadBytes > 2 * 1024 * 1024) throw new Error(`${sName} is too large to attach directly (limit 2 MB of content).`);
      iTotal += iPayloadBytes;
      if (iTotal > 4 * 1024 * 1024) throw new Error('Attached files together must stay under 4 MB.');
      const bTruncated = Boolean(oFile.truncated);
      return { name: sName, content: sContent, encoding: sEncoding, ...(sMime && { mime: sMime }), size: iBytes, ...(bTruncated && { truncated: true }) };
    });
  }
  function formatDroppedFileContext(oFile) {
    const iTextLimit = 65536;
    if (oFile.encoding === 'base64') {
      const sMeta = [oFile.mime || 'application/octet-stream', `${oFile.size} bytes`].join(', ');
      const iPreviewLimit = 8192;
      const sBase64 = oFile.content.length > iPreviewLimit
        ? `${oFile.content.slice(0, iPreviewLimit)}\n[base64 preview truncated]`
        : oFile.content;
      return `${oFile.name} (binary file, ${sMeta}):\n[base64]\n${sBase64}${oFile.truncated ? '\n[file truncated at attachment limit]' : ''}`;
    }
    const sText = oFile.content.length > iTextLimit
      ? `${oFile.content.slice(0, iTextLimit)}\n[preview truncated]`
      : oFile.content;
    return `${oFile.name}:\n${sText}${oFile.truncated ? '\n[preview truncated]' : ''}`;
  }
  async function syncImportedState(oResult, bSyncConfig = true) {
    for (const sProj of oResult.projects ?? []) {
      if (!aProjects.some(s => !path.relative(s, sProj))) aProjects.push(sProj);
      hiddenProjects.delete(sProj);
    }
    if (bSyncConfig) {
      const oFresh = await readConfig(home);
      archived.clear();
      for (const sAid of oFresh.archived ?? []) archived.add(sAid);
      drafts = oFresh.drafts ?? [];
    }
    for (const oRow of oResult.results ?? []) {
      if (oRow.status === 'imported' || oRow.status === 'overwritten') {
        oChats.delete(oRow.id);
        await restoreSession(oRow.id);
      }
    }
    publish({ type: 'index' });
  }
  async function action(oBody, { scheduled = false } = {}) {
    let oChat = oChats.get(oBody.id);
    if (oBody.action === 'stop') {
      if (!oChat) throw new Error('Conversation not found.');
      if (oChat.busy && oBody.runId === oChat.runId) {
        oChat.queue.length = oChat.steer.length = 0;
        oChat.controller.abort(new Error('Stopped by user.'));
        publish({ type: 'refresh', id: oChat.id });
      }
      return summary(oChat);
    }
    if (oBody.action === 'queue-drop' && oBody.draftKey) {
      let oRemoved = null;
      await editDrafts(aRows => aRows.map(oRow => {
        if (oRow.key !== oBody.draftKey) return oRow;
        const aList = [...(oRow.queued ?? [])];
        const iIndex = aList.findIndex(oItem => oItem.id === oBody.queueId);
        if (iIndex === -1) throw new Error('Queued prompt already dispatched or removed.');
        [oRemoved] = aList.splice(iIndex, 1);
        return { ...oRow, queued: aList, updated: Date.now() };
      }));
      if (!oRemoved) throw new Error('Draft already dispatched or removed.');
      return { prompt: oRemoved.prompt ?? oRemoved.task, images: oRemoved.images ?? [], files: oRemoved.files ?? [] };
    }
    if (oBody.action === 'queue-drop' && oChat) {
      // Queued prompts can be pulled back into the composer or cancelled before their turn starts.
      const iIndex = oChat.queue.findIndex(task => task.id === oBody.queueId);
      if (iIndex === -1) throw new Error('Queued prompt already dispatched or removed.');
      const [removed] = oChat.queue.splice(iIndex, 1);
      publish({ type: 'refresh', id: oChat.id });
      return { prompt: removed.prompt ?? removed.task, images: removed.userContent?.images ?? [], files: removed.files ?? [], ...summary(oChat) };
    }
    if (oBody.action === 'selection') {
      if (!oChat) throw new Error('Unknown conversation.');
      await rememberSelection(oChat, registry.selection(oBody.provider, oBody.model, oBody.effort));
      publish({ type: 'index', id: oChat.id });
      return summary(oChat);
    }
    if (oBody.action === 'usage') return usage();
    if (oBody.action === 'usage-metrics') {
      const rows = await readUsageMetrics(sSessions);
      return { rows, projectNames: await projectNamesMap(rows.map(row => row.project)) };
    }
    if (oBody.action === 'draft-detail') {
      const oFound = drafts.find(row => row.key === oBody.key);
      if (!oFound) throw new Error('Draft not found.');
      return oFound;
    }
    if (oBody.action === 'babysit' && oChat) {
      await setBabysit(oChat, Boolean(oBody.babysit));
      return summary(oChat);
    }
    if (oBody.action === 'windows-notifications') {
      if (typeof oBody.enabled !== 'boolean') throw new Error('Choose enabled true or false.');
      await serializeMutation(() => updateConfig(home, config => { config.windowsNotifications = oBody.enabled; }));
      bWindowsNotifications = oBody.enabled;
      publish({ type: 'index' });
      return { windowsNotifications: bWindowsNotifications };
    }
    if (oBody.action === 'awake-mode') {
      if (!AWAKE_MODES.includes(oBody.mode)) throw new Error(`Choose one of: ${AWAKE_MODES.join(', ')}.`);
      await serializeMutation(() => updateConfig(home, config => { config.awakeMode = oBody.mode; }));
      sAwakeMode = oBody.mode;
      applyAwakeMode();
      publish({ type: 'index' });
      return { awakeMode: sAwakeMode };
    }
    if (oBody.action === 'model-visibility') return saveModelVisibility(oBody);
    if (oBody.action === 'preferences') {
      if (!['import', 'update'].includes(oBody.mode)) throw new Error('Unknown preferences operation.');
      const preferences = validatePreferences(oBody.preferences);
      await serializeMutation(async () => {
        let next;
        await updateConfig(home, config => {
          const saved = validatePreferences(config.preferences);
          next = oBody.mode === 'import' ? { ...preferences, ...saved } : { ...saved, ...preferences };
          config.preferences = next;
        });
        savedPreferences = next;
      });
      publish({ type: 'index' });
      return { saved: true };
    }
    if (oBody.action === 'cold-start-compaction') {
      const sProvider = oBody.provider;
      if (!Object.hasOwn(oColdStartCompaction, sProvider)) throw new Error('Unsupported provider for cold-start compaction.');
      if (typeof oBody.enabled !== 'boolean') throw new Error('Choose enabled true or false.');
      await serializeMutation(() => updateConfig(home, oCfg => {
        oCfg.coldStartCompaction = { ...resolveVendorCompaction(oCfg.coldStartCompaction), [sProvider]: oBody.enabled };
      }));
      oColdStartCompaction = { ...oColdStartCompaction, [sProvider]: oBody.enabled };
      publish({ type: 'index' });
      return { coldStartCompaction: oColdStartCompaction };
    }
    if (oBody.action === 'state') return { projects: aProjects.filter(s => !hiddenProjects.has(s)), ...await projectPresentation(),
      hiddenProjects: [...hiddenProjects], drafts: drafts.map(draftSummary), chats: [...oChats.values()].map(summary), model,
      version: oPackage.version, released: oPackage.released, shell: backend.kind, update: oUpdate.status, installedVersion: sInstalledVersion,
      updateChannel: sUpdateChannel,
      hiddenModels: savedHiddenModels, preferences: savedPreferences,
      coldStartCompaction: oColdStartCompaction,
      providers: registry.list().filter(o => !o.hidden), selection: registry.default, copilotAccount: await copilotAccount(home),
      windowsNotifications: bWindowsNotifications, windowsNotificationsSupported: process.platform === 'win32',
      awakeMode: sAwakeMode, awakeSupported: awakeSupported(),
      opencodeGoConnected: Boolean(await readGoAuth(home)), opencodeGoKeysUrl: oOpenCodeGo.keysUrl,
      codexLoginSaved: await readFile(path.join(home, 'auth.json'), 'utf8')
        .then(sText => { const oAuth = JSON.parse(sText); return typeof oAuth.accessToken === 'string' || typeof oAuth.refreshToken === 'string'; })
        .catch(() => false) };
    if (oBody.action === 'choose-folder') {
      if (bChoosingFolder) throw new Error('A folder picker is already open.');
      bChoosingFolder = true;
      try {
        const sChoice = await pickFolder(aProjects.includes(oBody.project) ? oBody.project : aProjects[0],
          oBody.purpose === 'skill' ? 'Choose the skill folder to import' : 'Choose a Thinloop project folder');
        if (!sChoice) return { project: null };
        const project = await realpath(sChoice);
        if (!(await stat(project)).isDirectory()) throw new Error('Choose a folder.');
        if (oBody.purpose === 'skill') return { folder: project };
        if (!aProjects.includes(project)) {
          await serializeMutation(async () => {
            await updateConfig(home, o => { o.projects = [...new Set([...(o.projects ?? []), project])]; });
            aProjects.push(project);
            for (const id of aSessionIds.filter(isSessionId)) await restoreSession(id);
          });
          publish({ type: 'index' });
        }
        return { project };
      } finally { bChoosingFolder = false; }
    }
    if (['login', 'login-status'].includes(oBody.action)) {
      const id = oBody.provider ?? 'openai-responses';
      if (!['copilot', 'openai-responses', 'opencode-go'].includes(id)) throw new Error('Unsupported sign-in provider.');
      if (oBody.action === 'login' && !['starting', 'pending'].includes(oLogins.get(id)?.status)) {
        const signIn = id === 'copilot' ? githubLogin : id === 'opencode-go' ? (h, onCode) => goLogin(h, onCode) : login;
        oLogins.set(id, { status: 'starting' });
        void signIn(home, oCode => oLogins.set(id, oCode.code ? { status: 'pending', ...oCode } : { status: 'starting', ...oCode }))
          .then(() => { oLogins.set(id, { status: 'connected' }); publish({ type: 'index' }); },
            o => oLogins.set(id, { status: 'failed', error: o.message }));
      }
      return oLogins.get(id) ?? { status: 'idle' };
    }
    if (oBody.action === 'check-update') {
      oUpdate.status = await refreshUpdate(true);
      if (!oUpdate.status) throw new Error('The npm registry could not be reached. Retry in a moment.');
      return oUpdate.status;
    }
    if (oBody.action === 'update-channel') {
      if (typeof oBody.enabled !== 'boolean') throw new Error('Choose enabled true or false.');
      // Reject the switch before persisting anything when this run has no disk
      // copy to move between tags.
      if (oBody.enabled) {
        const oExisting = oUpdate.status ?? await refreshUpdate(true).catch(() => null);
        if (oExisting?.install === 'npx') {
          throw new Error('npx runs always fetch fresh; there is nothing to update. Relaunch with: npx @wyattdave/thinloop@latest web');
        }
      }
      const sNext = oBody.enabled ? 'test' : 'stable';
      sUpdateChannel = sNext;
      await serializeMutation(() => updateConfig(home, config => { config.updateChannel = sNext; }));
      oUpdate.status = await refreshUpdate(true).catch(() => null);
      const oStatus = oUpdate.status;
      // A channel switch moves the global install to the selected tag. Turning
      // Early Release on only fetches a genuinely newer test version; turning it
      // off installs the latest release whenever the running version differs,
      // which steps a test build back down to the stable channel.
      const sEffective = sInstalledVersion ?? oPackage.version;
      const bNeedsInstall = oStatus?.latest == null ? false :
        sNext === 'test' ? isNewer(oStatus.latest, sEffective) : oStatus.latest !== sEffective;
      // The installed version stops counting as current until the selected
      // tag's release is on disk, so the Update card offers the install.
      if (bNeedsInstall || oStatus?.latest === null) sInstalledVersion = undefined;
      publish({ type: 'index' });
      return { updateChannel: sUpdateChannel,
        ...(bNeedsInstall && { installLatest: true, latest: oStatus.latest, note: `${sNext === 'test' ? 'Test' : 'Latest'} version ${oStatus.latest} is available. Click Update to install it.` }),
        ...((oStatus == null || oStatus.latest === null) && { installLatest: false, note: `Could not determine the ${sNext === 'test' ? 'test' : 'latest'} version from npm. Retry in a moment.` }) };
    }
    if (oBody.action === 'update-app') {
      const oStatus = oUpdate.status ?? await refreshUpdate(true);
      if (!oStatus || oStatus.install !== 'global') {
        throw new Error('This instance was not installed globally (npx runs always fetch fresh). ' +
          'Relaunch with: npx @wyattdave/thinloop@latest web');
      }
      // A channel switch may install a version that is not newer (stepping a
      // test build back to the latest release), so only ordinary updates
      // require the target to be genuinely newer.
      const bChannelSwitch = oBody.channelSwitch === true;
      if (!bChannelSwitch && !isNewer(oStatus.latest, sInstalledVersion ?? oPackage.version)) throw new Error('There is no newer version to install.');
      if (bUpdating) throw new Error('An update is already in progress.');
      bUpdating = true;
      try {
        await runGlobalUpdate(undefined, undefined, undefined, { tag: sUpdateChannel === 'test' ? 'test' : 'latest', tarball: oStatus.tarball });
        const installed = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
        if (bChannelSwitch ? installed.version !== oStatus.latest && !isNewer(installed.version, oStatus.latest)
          : !isNewer(installed.version, oPackage.version) || isNewer(oStatus.latest, installed.version)) {
          throw new Error(`Expected ${oStatus.latest} or newer but found ${installed.version} in this installation.`);
        }
        sInstalledVersion = installed.version;
      } finally { bUpdating = false; }
      publish({ type: 'index' });
      return { updated: true, latest: sInstalledVersion, note: `Installed ${sInstalledVersion}. Restart Thinloop to use it.` };
    }
    if (oBody.action === 'setup-gitbash') {
      const oResult = await installGitBash(home, { log: () => {} });
      backend = await resolveShell(await readConfig(home));
      publish({ type: 'index' });
      return oResult;
    }
    if (oBody.action === 'opencode-go-key') {
      const aModels = await goSaveApiKey(oBody.key, home);
      oLogins.set('opencode-go', { status: 'connected' });
      publish({ type: 'index' });
      return { saved: true, models: aModels };
    }
    if (oBody.action === 'opencode-go-disconnect') {
      await clearGoAuth(home);
      oLogins.delete('opencode-go');
      publish({ type: 'index' });
      return { disconnected: true };
    }
    if (oBody.action === 'endpoint-key' && registry) {
      registry.setKey(oBody.provider, oBody.key);
      return { saved: true };
    }
    if (oBody.action === 'models' && registry) return registry.models(oBody.provider);
    if (oBody.action === 'copy') {
      if (typeof oBody.text !== 'string' || !oBody.text.trim() || oBody.text.length > 4096) throw new Error('Nothing to copy.');
      await new Promise((resolve, reject) => {
        const oChild = spawn(path.join(process.env.SystemRoot, 'System32', 'clip.exe'), [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        oChild.on('error', () => reject(new Error('Windows clipboard is unavailable.')));
        oChild.on('close', iCode => (iCode === 0 ? resolve() : reject(new Error('Windows clipboard is unavailable.'))));
        oChild.stdin.end(oBody.text, 'utf8');
      });
      return { copied: true };
    }
    if (oBody.action === 'undo' && oChat) {
      if (oChat.busy || oChat.replacingPrompt) throw new Error('Wait for the current turn before undoing it.');
      await oChat.session.undo();
      const aRestored = await oChat.session.read();
      const iRestored = aRestored.length;
      oChat.turns = oChat.turns.filter(o => o.userIndex < iRestored);
      await oChat.session.replaceTurns(oChat.turns).catch(() => {});
      oChat.stopped = aRestored.at(-1)?.content === 'Stopped by user.';
      oChat.rollback = null;
      oChat.error = ''; oChat.meter = null; oChat.reconnect = null; oChat.uncertain = false; oChat.needsInput = false;
      publish({ type: 'refresh', id: oChat.id });
      return { notice: 'Previous conversation context restored.' };
    }
    if (oBody.action === 'edit-prompt' && oChat) {
      if (!oBody.editId || oBody.editId !== oChat.rollback?.editId || !(await canRollbackChat(oChat))) {
        throw new Error('This stopped prompt is no longer available to edit.');
      }
      return { prompt: oChat.rollback.prompt, attachments: oChat.rollback.images.length + oChat.rollback.files.length };
    }
    if (oBody.action === 'rollback' && oChat) {
      if (oChat.busy) throw new Error('Wait for the current turn to stop before rolling back.');
      if (!(await canRollbackChat(oChat))) throw new Error('Rollback is only available for a stopped turn with no file edits.');
      const aBefore = await oChat.session.read();
      const oLastUser = [...aBefore].reverse().find((oMessage, iRev) => {
        const iIdx = aBefore.length - 1 - iRev;
        return oMessage.role === 'user' && !isInitialContextMessage(oMessage, iIdx);
      });
      const sPrompt = oChat.rollback?.prompt ?? oChat.turns.at(-1)?.prompt ?? oLastUser?.content ?? '';
      const aImages = oChat.rollback?.images ?? oLastUser?.images ?? [];
      const aFiles = oChat.rollback?.files ?? [];
      await oChat.session.undo();
      const aRestored = await oChat.session.read();
      if (!hasUserConversation(aRestored)) {
        const sRemovedId = oChat.id;
        const sProjectPath = oChat.session.workspace;
        oChats.delete(sRemovedId);
        archived.delete(sRemovedId);
        await serializeMutation(() => updateConfig(home, oCfg => {
          if (oCfg.archived) oCfg.archived = oCfg.archived.filter(s => s !== sRemovedId);
          if (oCfg.babysit) delete oCfg.babysit[sRemovedId];
        })).catch(() => {});
        await rm(oChat.session.directory, { recursive: true, force: true }).catch(() => {});
        publish({ type: 'index' });
        return { rolledBack: true, removed: true, project: sProjectPath, prompt: sPrompt, images: aImages, files: aFiles };
      }
      oChat.turns = oChat.turns.filter(o => o.userIndex < aRestored.length);
      await oChat.session.replaceTurns(oChat.turns).catch(() => {});
      oChat.stopped = aRestored.at(-1)?.content === 'Stopped by user.';
      oChat.rollback = null;
      oChat.error = ''; oChat.meter = null; oChat.reconnect = null; oChat.uncertain = false;
      oChat.needsInput = aRestored.at(-1)?.role === 'assistant' && replyNeedsInput(aRestored.at(-1).content);
      publish({ type: 'refresh', id: oChat.id });
      return { rolledBack: true, removed: false, id: oChat.id, project: oChat.session.workspace, prompt: sPrompt, images: aImages, files: aFiles };
    }
    if (oBody.action === 'delete-conversation') return serializeMutation(async () => {
      requireDeletableArchive(oChat);
      const { deleted, error } = await deleteArchived([oChat]);
      if (!deleted.length || error) throw new Error(error);
      return { deleted: true };
    });
    if (oBody.action === 'archive-cleanup') return serializeMutation(async () => {
      const { rules, ids } = oBody;
      if (!rules || typeof rules.project !== 'string' || typeof rules.keyword !== 'string' ||
          !(rules.before === null || Number.isFinite(rules.before)) ||
          !Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string')) {
        throw new Error('Preview archived conversations before deleting them.');
      }
      const filters = { ...rules, keyword: rules.keyword.trim().toLowerCase() };
      if (!filters.project && filters.before === null && !filters.keyword) throw new Error('Choose at least one cleanup rule.');
      const confirmed = new Set(ids);
      const matches = [...oChats.values()].filter(chat => matchesArchiveCleanup(summary(chat), filters));
      if (matches.length !== ids.length || matches.some(chat => !confirmed.has(chat.id))) {
        throw new Error('The archive matches have changed. Review the updated preview before deleting.');
      }
      matches.forEach(requireDeletableArchive);
      return deleteArchived(matches);
    });
    if ((oBody.action === 'archive' || oBody.action === 'unarchive') && oChat) return serializeMutation(async () => {
      requireChat(oChat);
      const bArchived = oBody.action === 'archive';
      if (!bArchived && hiddenProjects.has(oChat.session.workspace)) {
        throw new Error('Start a new conversation in this project before restoring archived conversations.');
      }
      await updateConfig(home, config => {
        const aIds = new Set(config.archived ?? []);
        if (bArchived) aIds.add(oChat.id); else aIds.delete(oChat.id);
        config.archived = [...aIds];
      });
      if (bArchived) archived.add(oChat.id); else archived.delete(oChat.id);
      publish({ type: 'index' });
      return summary(oChat);
    });
    if (oBody.action === 'mark-complete' && oChat) return serializeMutation(async () => {
      requireChat(oChat);
      oChat.needsInput = false;
      oChat.uncertain = false;
      const iAt = Math.max(Date.now(), oChat.updated || 0);
      oDismissedInput[oChat.id] = iAt;
      await updateConfig(home, config => {
        config.dismissedInput = { ...(config.dismissedInput ?? {}), [oChat.id]: iAt };
      });
      publish({ type: 'index' });
      return summary(oChat);
    });
    if (oBody.action === 'conversation-changes') return oChat ? conversationChanges(oChat.session, oBody.file) : [];
    if (oBody.action === 'detail' && oChat) {
      const aRawMessages = oChat.base ?? await oChat.session.read();
      const aMessages = oBody.slim ? slimDetailMessages(aRawMessages) : aRawMessages;
      const bCanRollback = await canRollbackChat(oChat);
      return { ...summary(oChat), started: oChat.started, messages: aMessages, live: oChat.live, sequence: oChat.sequence ?? 0,
        meter: oChat.meter, cost: oChat.meter ? oChat.cost : null, tokens: oChat.tokens,
        turns: oChat.turns, currentTurn: oChat.currentTurn, canRollback: bCanRollback,
        editablePrompt: bCanRollback && oChat.rollback?.editId ? { id: oChat.rollback.editId, userIndex: oChat.rollback.userIndex } : null,
        error: oChat.error, uncertain: oChat.uncertain };
    }
    if (oBody.action === 'context' && oChat) {
      const aMessages = await oChat.session.readModelContext();
      const sExtra = await instructions(home, oBody.setup === true);
      if (sExtra && aMessages[0]?.role === 'system') aMessages[0].content += `\n\n${sExtra}`;
      return { messages: addProjectScope(aMessages) };
    }
    if (oBody.action === 'export-conversations') {
      return exportConversationsBundle(home, {
        ids: Array.isArray(oBody.ids) ? oBody.ids : null,
        project: typeof oBody.exportProject === 'string' ? oBody.exportProject : '',
        includeArchived: oBody.includeArchived !== false
      });
    }
    if (oBody.action === 'import-conversations') {
      return serializeMutation(async () => {
        const sTargetProject = (typeof oBody.targetProject === 'string' && oBody.targetProject) || (typeof oBody.project === 'string' && oBody.project) || '';
        const oResult = await importConversationsBundle(home, oBody.bundle, {
          targetProject: sTargetProject,
          projectMap: oBody.projectMap && typeof oBody.projectMap === 'object' ? oBody.projectMap : {},
          onConflict: oBody.onConflict === 'duplicate' ? 'duplicate' : 'skip',
          includeDrafts: oBody.includeDrafts !== false
        });
        await syncImportedState(oResult, true);
        return oResult;
      });
    }
    if (oBody.action === 'import-external-file') {
      return serializeMutation(async () => {
        const sTargetProject = (typeof oBody.targetProject === 'string' && oBody.targetProject) || (typeof oBody.project === 'string' && oBody.project) || '';
        const oParsed = parseUploadedExternalFile(oBody.filename || '', oBody.content || '');
        const oBundle = oParsed.kind === 'bundle'
          ? oParsed.bundle
          : {
              format: 'thinloop-conversations',
              version: 1,
              conversations: oParsed.sessions.map(o => ({
                id: randomUUID(),
                workspace: o.workspace,
                started: o.started,
                updated: o.updated,
                harness: o.sourceLabel || null,
                selection: o.selection,
                title: o.title,
                messages: o.messages,
                turns: o.turns
              }))
            };
        const oResult = await importConversationsBundle(home, oBundle, {
          targetProject: sTargetProject,
          onConflict: oBody.onConflict === 'duplicate' ? 'duplicate' : 'skip',
          includeDrafts: oBody.includeDrafts !== false
        });
        await syncImportedState(oResult, true);
        return { ...oResult, detected: oParsed.kind === 'bundle' ? 'ThinLoop' : (oParsed.sessions[0]?.sourceLabel || 'External') };
      });
    }
    if (oBody.action === 'external-sessions-scan') {
      const sSource = ['all', 'vscode', 'copilot', 'codex', 'opencode'].includes(oBody.source) ? oBody.source : 'all';
      const iLimit = Math.min(200, Math.max(1, Number(oBody.limit) || 60));
      return discoverExternalSessions({ source: sSource, limit: iLimit, roots: externalRoots });
    }
    if (oBody.action === 'external-sessions-import') {
      return serializeMutation(async () => {
        const sTargetProject = (typeof oBody.targetProject === 'string' && oBody.targetProject) || (typeof oBody.project === 'string' && oBody.project) || '';
        const oResult = await importExternalSessions(home, oBody.keys, { targetProject: sTargetProject, roots: externalRoots });
        await syncImportedState(oResult, false);
        return oResult;
      });
    }
    if (oBody.action === 'file-stats') {
      const sTarget = oChat?.session.workspace ?? oBody.project;
      if (!aProjects.includes(sTarget)) throw new Error('Choose an available project.');
      return workspaceFileStats(sTarget, oChat?.session ?? null);
    }
    if (oBody.action === 'instructions-get') return readInstructions(home);
    if (oBody.action === 'instructions-save') return saveInstructions(home, { codeStandards: oBody.codeStandards ?? '', setup: oBody.setup ?? '' });
    if (oBody.action === 'system-prompt') {
      const prompt = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
      const sExtra = await instructions(home, oBody.setup === true);
      return { prompt: [prompt.trim(), sExtra, projectScope].filter(Boolean).join('\n\n') };
    }
    if (oBody.action === 'search') {
      const sQuery = String(oBody.query ?? '').toLowerCase().trim();
      const aTerms = sQuery ? sQuery.split(/\s+/).filter(Boolean) : [];
      const bIncludeResponses = oBody.includeResponses === true || oBody.scope === 'all' || oBody.scope === 'responses';
      const bIncludePrompts = oBody.scope !== 'responses';
      const bArchiveOnly = oBody.mailbox === 'Archive';
      const bIncludeArchived = bArchiveOnly || oBody.includeArchived === true;
      const iFrom = Number.isFinite(Number(oBody.from)) && Number(oBody.from) > 0 ? Number(oBody.from) : null;
      const iTo = Number.isFinite(Number(oBody.to)) && Number(oBody.to) > 0 ? Number(oBody.to) : null;
      const iLimit = Math.min(200, Math.max(1, Number(oBody.limit) || 100));
      const aMatches = [];
      const bHasFilters = Boolean(aTerms.length || iFrom || iTo || oBody.project || oBody.scope || oBody.includeArchived);
      if (bHasFilters) {
        const excerpt = (sText, sTerm) => {
          const sClean = sText.replace(/\s+/g, ' ').trim();
          const iPos = sTerm ? sClean.toLowerCase().indexOf(sTerm) : 0;
          if (iPos <= 0) return sClean.slice(0, 180);
          const iStart = Math.max(0, iPos - 55);
          const sSlice = sClean.slice(iStart, iStart + 180);
          return `${iStart > 0 ? '…' : ''}${sSlice}${iStart + 180 < sClean.length ? '…' : ''}`;
        };
        for (const oChat of [...oChats.values()].sort((a, b) => b.updated - a.updated)) {
          const bArchived = archived.has(oChat.id);
          if ((bArchiveOnly && !bArchived) || (!bIncludeArchived && bArchived) ||
              (!bArchiveOnly && hiddenProjects.has(oChat.session.workspace)) ||
              (oBody.project && oChat.session.workspace !== oBody.project)) continue;
          const iChatTime = oChat.updated || oChat.started || 0;
          if (iFrom && iChatTime < iFrom) continue;
          if (iTo && iChatTime > iTo) continue;
          let aSnippets = [];
          let iHits = 0;
          const oFoundTerms = new Set();
          try {
            const aMessages = await oChat.session.read();
            const oTurnPromptByIdx = new Map((oChat.turns ?? []).filter(o => Number.isFinite(o.userIndex) && o.prompt).map(o => [o.userIndex, o.prompt]));
            for (let iIdx = 0; iIdx < aMessages.length; iIdx++) {
              const oMessage = aMessages[iIdx];
              if (typeof oMessage.content !== 'string' || !oMessage.content.trim()) continue;
              const bIsUser = oMessage.role === 'user' && !isInitialContextMessage(oMessage, iIdx);
              const bIsAssistant = oMessage.role === 'assistant';
              if (bIsUser && !bIncludePrompts) continue;
              if (bIsAssistant && !bIncludeResponses) continue;
              if (!bIsUser && !bIsAssistant) continue;
              const sSearchText = bIsUser ? (oTurnPromptByIdx.get(iIdx) ?? oMessage.content) : oMessage.content;
              if (!aTerms.length) {
                if (!aSnippets.length) aSnippets.push({ role: bIsUser ? 'prompt' : 'response', text: excerpt(sSearchText, '') });
                continue;
              }
              const sLower = sSearchText.toLowerCase();
              let sMatchedTerm = '';
              for (const sTerm of aTerms) {
                if (sLower.includes(sTerm)) {
                  oFoundTerms.add(sTerm);
                  if (!sMatchedTerm) sMatchedTerm = sTerm;
                }
              }
              if (sMatchedTerm) {
                iHits++;
                if (aSnippets.length < 3) {
                  aSnippets.push({ role: bIsUser ? 'prompt' : 'response', text: excerpt(sSearchText, sMatchedTerm) });
                }
              }
            }
          } catch (oError) { if (oError.code !== 'ENOENT') console.error(`Search skipped ${oChat.id}: ${oError.message}`); }
          const bMatched = aTerms.length ? oFoundTerms.size === aTerms.length : true;
          if (bMatched && (aSnippets.length || !aTerms.length)) {
            aMatches.push({
              ...summary(oChat),
              started: oChat.started,
              snippet: aSnippets[0]?.text || oChat.title,
              snippets: aSnippets,
              hits: iHits
            });
          }
          if (aMatches.length >= iLimit) break;
        }
      }
      return { matches: aMatches };
    }
    if (oBody.action === 'hide-project') {
      const project = oBody.project;
      if (!aProjects.includes(project)) throw new Error('Choose an available project.');
      return serializeMutation(async () => {
        const aIds = [...oChats.values()].filter(chat => project === chat.session.workspace).map(chat => chat.id);
        await updateConfig(home, config => {
          config.projects = [...new Set([...(config.projects ?? []), project])];
          config.hiddenProjects = [...new Set([...(config.hiddenProjects ?? []), project])];
          config.archived = [...new Set([...(config.archived ?? []), ...aIds])];
        });
        hiddenProjects.add(project);
        aIds.forEach(id => archived.add(id));
        publish({ type: 'index' });
        return { hidden: true };
      });
    }
    const sProject = oChat?.session.workspace ?? oBody.project;
    if (!aProjects.includes(sProject)) throw new Error('Choose an available project.');
    if (oBody.action === 'mcp') return mcpCatalog(oConfig.mcpServers ?? {}, sProject);
    if (oBody.action === 'discard-draft') {
      await editDrafts(rows => rows.filter(row => row.key !== oBody.key));
      return { removed: true };
    }
    if (oBody.action === 'draft') {
      const selection = registry.selection(oBody.provider, oBody.model, oBody.effort);
      if (oBody.id && !oChat) throw new Error('Conversation unavailable.');
      if (!oBody.task?.trim()) throw new Error('Enter a prompt first.');
      if (oBody.runAt && (!Number.isFinite(oBody.runAt) || oBody.runAt <= Date.now())) throw new Error('Choose a future time.');
      const draftKeyValue = oBody.key || randomUUID();
      let afterConversationId = oBody.afterConversationId || null;
      if (afterConversationId) {
        if (typeof afterConversationId !== 'string' || !isSessionId(afterConversationId)) throw new Error('Choose a valid source conversation.');
        afterConversationId = afterConversationId.toLowerCase();
        requireAfterSource(afterConversationId, drafts, draftKeyValue);
        if (oBody.id || oBody.runAt) throw new Error('Start after requires a new chat and cannot be combined with a time schedule.');
        if (/^#\s*\S/.test(oBody.task.trim())) throw new Error('Enter a prompt to run, not a project memory command.');
      }
      if ((oBody.runAt || afterConversationId) && interactiveDraftCommand(oBody.task)) throw new Error('This command is interactive; save it as an unscheduled draft.');
      const draft = { key: draftKeyValue, project: sProject, id: oBody.id || '', task: oBody.task,
        ...selection, setup: !oChat && oBody.setup === true, ...(oBody.images?.length && { images: validateImages(oBody.images) }), ...(oBody.files?.length && { files: validateFiles(oBody.files) }), updated: Date.now(), runAt: oBody.runAt || null, ...(afterConversationId && { afterConversationId }), babysit: Boolean(oBody.babysit) };
      await editDrafts(rows => {
        if (oChat) requireChat(oChat);
        if (afterConversationId) requireAfterSource(afterConversationId, rows, draft.key);
        const previous = rows.find(row => row.key === oBody.key);
        if (oBody.key && !previous) throw new Error('Draft already dispatched or removed.');
        draft.created = previous?.created ?? previous?.updated ?? draft.updated;
        if (previous?.queued?.length) draft.queued = previous.queued;
        return [...rows.filter(row => row.key !== draft.key), draft];
      });
      return draft;
    }
    if (oBody.action === 'draft-queue') {
      if (!oBody.key) throw new Error('Save or select a draft first.');
      const sQueuedTask = oBody.task?.trim();
      if (!sQueuedTask) throw new Error('Enter a prompt first.');
      const oSelection = registry.selection(oBody.provider, oBody.model, oBody.effort);
      const aQueuedImages = validateImages(oBody.images);
      const aQueuedFiles = validateFiles(oBody.files);
      const oQueuedItem = {
        id: randomUUID(), task: sQueuedTask, prompt: sQueuedTask, ...oSelection,
        ...(aQueuedImages.length && { images: aQueuedImages }),
        ...(aQueuedFiles.length && { files: aQueuedFiles }),
        createdAt: Date.now()
      };
      let oUpdated = null;
      await editDrafts(aRows => aRows.map(oRow => {
        if (oRow.key !== oBody.key) return oRow;
        oUpdated = { ...oRow, queued: [...(oRow.queued ?? []), oQueuedItem], updated: Date.now() };
        return oUpdated;
      }));
      if (!oUpdated) throw new Error('Draft already dispatched or removed.');
      return draftSummary(oUpdated);
    }
    if (oBody.action === 'skills-folder') {
      const { aFolders } = await managedSkillFolders(home, sProject);
      const folder = aFolders[oBody.scope === 'project' ? 1 : 0];
      if (!folder) throw new Error('Trust this project first.');
      await mkdir(folder, { recursive: true });
      const child = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), [folder], { detached: true, stdio: 'ignore' });
      await once(child, 'spawn'); child.unref();
      return { opened: true, folder };
    }
    if (oBody.action === 'skill-index') {
      const aSkills = [...(await discover(sProject, home)).skills.values()].map(({ name, description, mode }) => ({ name, description, ...(mode && { mode }) }));
      const aCustom = Object.keys(oConfig.commands ?? {}).filter(sName => !aSkills.some(o => o.name === sName))
        .map(sName => ({ name: sName, description: 'Custom command', command: true }));
      return [...aSkills, ...aCustom];
    }
    if (oBody.action === 'skills-list') return listSkills(sProject, home);
    if (oBody.action === 'workspace-files') return workspaceIndex(sProject);
    if (oBody.action === 'skills-save') return { file: await saveSkill(home, sProject, oBody) };
    if (oBody.action === 'skills-delete') { await deleteSkill(home, sProject, oBody.file); return { deleted: true }; }
    if (oBody.action === 'skills-import') return { file: await importSkill(home, sProject, { scope: oBody.scope, source: oBody.folder }) };
    if (oBody.action === 'trust') {
      if (typeof oBody.value !== 'boolean') throw new Error('Choose trust or untrust.');
      await changeTrust(sProject, oBody.value, home);
      publish({ type: 'index' });
      return { trusted: oBody.value };
    }
    if (oBody.action !== 'send') return workspaceAction(sProject, { ...oBody, home });
    if (oChat?.otherOwner) throw new Error('This turn is running in another workbench.');
    if (oBody.id && !oChat) throw new Error('Unknown conversation.');
    let sTask = oBody.task?.trim();
    if (!sTask) throw new Error('Enter a message.');
    const replacement = oBody.editId && oChat?.rollback;
    if (oBody.editId && (!replacement || replacement.editId !== oBody.editId || oBody.key || oBody.queue || oBody.waiting)) {
      throw new Error('This stopped prompt is no longer available to edit.');
    }
    const setup = replacement ? replacement.setup : !oChat && oBody.setup === true;
    const sPrompt = sTask; // The typed text before skill and @mention expansion, reused for queued-prompt previews.
    const aImages = validateImages(replacement ? replacement.images : oBody.images);
    const aFiles = validateFiles(replacement ? replacement.files : oBody.files);
    const saved = oChat?.selection;
    const selection = saved && oBody.provider === undefined && oBody.model === undefined && oBody.effort === undefined
      ? registry.selection(saved.provider, saved.model, saved.effort)
      : registry.selection(oBody.provider, oBody.model, oBody.effort);
    let oDiscovery;
    const bHasSlashSkill = /(?:^|\s)\/[\w-]+/.test(sTask);
    if (!oChat || replacement || bHasSlashSkill) oDiscovery = await discover(sProject, home);
    if (replacement && (interactiveDraftCommand(sTask) || (sTask.startsWith('#') && sTask.slice(1).trim()))) throw new Error('Enter a prompt to run, not a settings command.');
    if (sTask === '/skills') {
      if (oBody.key) await editDrafts(rows => rows.filter(row => row.key !== oBody.key));
      return { notice: slashSkillIndex(oDiscovery.skills).map(({ name, description }) => `${name} | ${description}`).join('\n') || 'No skills found.' };
    }
    const remote = /^\/([\w-]+):([\w.-]+)(?:\s+([\s\S]+))?$/.exec(sTask);
    const commandName = sTask.startsWith('/') ? sTask.slice(1).split(/\s/, 1)[0] : '';
    const custom = commandName && Object.hasOwn(oConfig.commands ?? {}, commandName) ? oConfig.commands[commandName] : null;
    let sEphemeral = '';
    if (remote && !custom && !oDiscovery.skills.has(commandName)) {
      const args = remote[3] ? JSON.parse(remote[3]) : {};
      sTask += `\n\n${await mcpPrompt(oConfig.mcpServers ?? {}, sProject, remote[1], remote[2], args)}`;
    } else if (sTask.startsWith('/')) {
      const oSkill = oDiscovery.skills.get(commandName);
      if (!oSkill && typeof custom !== 'string') throw new Error('Unknown command or skill. Use /skills.');
      const args = sTask.slice(sTask.split(/\s/, 1)[0].length).trim();
      const source = oSkill ? await loadSkill(oSkill) : custom;
      const template = source.replace(/\$ARGUMENTS\b|\$(\d+)\b/g, (_, n) => n ? args.split(/\s+/)[Number(n) - 1] ?? '' : args);
      // Attach skill bodies via ephemeral inference context so the chat transcript keeps only the user's prompt.
      if (oSkill) sEphemeral = [sEphemeral, `${oSkill.file}\n\n${template}`].filter(Boolean).join('\n\n');
      else sTask += `\n\n${template}`;
    } else if (sTask.startsWith('#') && sTask.slice(1).trim()) {
      await editDrafts((rows, config) => {
        if (oBody.key && !rows.some(d => d.key === oBody.key)) throw new Error('Draft already dispatched or changed.');
        config.memory ??= {};
        (config.memory[sProject] ??= []).push(sTask.slice(1).trim());
        return rows.filter(d => d.key !== oBody.key);
      });
      return { notice: 'Project memory saved for future turns.' };
    }
    if (!sPrompt.startsWith('!') && !sPrompt.startsWith('/') && oDiscovery) {
      const aInlineSkills = new Set();
      for (const [, sSkillName] of sPrompt.matchAll(/(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s.,!?:;)])/g)) {
        if (aInlineSkills.has(sSkillName)) continue;
        const oSkill = oDiscovery.skills.get(sSkillName);
        if (!oSkill) continue;
        aInlineSkills.add(sSkillName);
        const sSource = await loadSkill(oSkill);
        sEphemeral = [sEphemeral, `${oSkill.file}\n\n${sSource}`].filter(Boolean).join('\n\n');
      }
    }
    if (!sPrompt.startsWith('!')) {
      const context = await conversationContext(sPrompt, oChat?.id);
      if (context) sEphemeral = [sEphemeral, context].filter(Boolean).join('\n\n');
      const oAttachedByName = new Map();
      for (const oFile of aFiles) {
        const sKey = oFile.name.toLowerCase();
        if (!oAttachedByName.has(sKey)) oAttachedByName.set(sKey, oFile);
      }
      const oConsumedFiles = new Set();
      const mentions = [...sPrompt.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s@]+))/g)];
      const paths = mentions.filter(([, quoted, plain]) => {
        if (/^(?:conversation:)?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(plain?.replace(/[.,!?:;)]+$/, '') ?? '')) return false;
        const token = /^image-(\d+)[.,!?:;)]*$/.exec(plain ?? '');
        if (token) {
          if (Number(token[1]) < 1 || Number(token[1]) > aImages.length) throw new Error('Missing attachment: paste the image again.');
          return false;
        }
        const sMentionName = quoted || (plain ?? '').replace(/[.,!?:;)]+$/, '');
        const oAttached = oAttachedByName.get(sMentionName.toLowerCase());
        if (oAttached) {
          if (!oConsumedFiles.has(oAttached)) {
            oConsumedFiles.add(oAttached);
            sTask += `\n\n${formatDroppedFileContext(oAttached)}`;
          }
          return false;
        }
        return true;
      });
      if (paths.length > 12) throw new Error('Attach up to twelve workspace paths.');
      for (const [, quoted, plain] of paths) {
        const file = quoted || plain;
        if (file === 'diff') { sTask += `\n\nGit diff:\n${(await workspaceAction(sProject, { action: 'changes' })).slice(0, 65536)}`; continue; }
        const resource = /^mcp:([\w-]+):(.+)$/.exec(file);
        if (resource) { sTask += `\n\n${file}:\n${await mcpResource(oConfig.mcpServers ?? {}, sProject, resource[1], resource[2])}`; continue; }
        const directory = (await stat(path.resolve(sProject, file))).isDirectory();
        const data = await workspaceAction(sProject, { action: directory ? 'files' : 'file', file });
        sTask += `\n\n${file}:\n${directory ? data.map(row => row.name).join('\n') : data}`;
      }
      for (const oFile of aFiles) {
        if (!oConsumedFiles.has(oFile)) sTask += `\n\n${formatDroppedFileContext(oFile)}`;
      }
    }
    const shell = oBody.task.trimStart().startsWith('!');
    if (!shell) {
      const memory = (await readConfig(home)).memory?.[sProject];
      if (memory?.length) sTask += `\n\nProject memory:\n${memory.join('\n')}`;
    }
    let aDraftFollowUps = [];
    function removeSentDraft(rows) {
      const row = rows.find(row => row.key === oBody.key);
      if (!row || ((oBody.waiting || oBody.runAt || oBody.afterConversationId) &&
        (row.runAt !== oBody.runAt || row.afterConversationId !== oBody.afterConversationId || row.updated !== oBody.updated))) throw new Error('Draft already dispatched or changed.');
      if (oBody.afterConversationId && !conversationFinished(oBody.afterConversationId)) {
        throw Object.assign(new Error('The source conversation is no longer complete.'), { code: 'SOURCE_ACTIVE' });
      }
      if (Array.isArray(row.queued) && row.queued.length) aDraftFollowUps = [...row.queued];
      return rows.filter(row => row.key !== oBody.key);
    }
    if (oChat?.controller?.signal.aborted) throw new Error('Conversation is stopping. Send again after it stops.');
    if (!oChat) {
      oChat = await serializeMutation(async () => {
        const bHidden = hiddenProjects.has(sProject);
        if (oBody.key) removeSentDraft(drafts); // Validate before creating the session.
        const sDesiredId = oBody.key && isSessionId(oBody.key) && !oChats.has(oBody.key.toLowerCase()) ? oBody.key.toLowerCase() : null;
        const oSession = await createSession(sProject, sSessions, sDesiredId);
        try {
          if (oDiscovery.context) await oSession.append([{ role: 'user', content: oDiscovery.context }]);
          if (bHidden || oBody.key || oBody.babysit) {
            let aDrafts = drafts;
            await updateConfig(home, config => {
              if (bHidden) config.hiddenProjects = (config.hiddenProjects ?? []).filter(s => s !== sProject);
              if (oBody.key) config.drafts = aDrafts = removeSentDraft(config.drafts ?? []);
              if (oBody.babysit) (config.babysit ??= {})[path.basename(oSession.directory)] = true;
            });
            drafts = aDrafts;
            hiddenProjects.delete(sProject);
          }
        } catch (error) {
          await rm(oSession.directory, { recursive: true, force: true }).catch(cleanup => console.error(cleanup.message));
          throw error;
        }
        const iNow = Date.now();
        const chat = register(oSession, oBody.task.trim().split(/\r?\n/, 1)[0], iNow, oSession.started ?? iNow);
        chat.babysit = Boolean(oBody.babysit);
        return chat;
      });
    } else {
      if (typeof oBody.babysit === 'boolean' && oBody.babysit !== oChat.babysit) await setBabysit(oChat, oBody.babysit);
      if (oBody.key) await serializeMutation(async () => {
        requireChat(oChat);
        let remaining;
        await updateConfig(home, config => {
          config.drafts = remaining = removeSentDraft(config.drafts ?? []);
          config.archived = (config.archived ?? []).filter(id => id !== oChat.id);
          config.hiddenProjects = (config.hiddenProjects ?? []).filter(project => project !== sProject);
        });
        drafts = remaining;
        archived.delete(oChat.id);
        hiddenProjects.delete(sProject);
      });
    }
    const bWaitingForCredits = !oBody.waiting && drafts.some(d => isWaitingForCredits(d) && d.id === oChat.id);
    const bQueueWhileWaiting = bWaitingForCredits && Boolean(oBody.queue);
    await rememberSelection(oChat, selection);
    if (bWaitingForCredits && !bQueueWhileWaiting) {
      await editDrafts(rows => rows.filter(d => !(d.waiting && d.id === oChat.id)));
    }
    requireChat(oChat);
    const oUser = { content: sTask, selection, ...(aImages.length && { images: aImages }) };
    if (oChat.replacingPrompt) throw new Error('A prompt is being replaced. Try again in a moment.');
    if (replacement) await replaceStoppedPrompt(oChat, replacement, sPrompt);
    if (oChat.controller?.signal.aborted) throw new Error('Conversation is stopping. Send again after it stops.');
    if (oChat.reconnect && !bQueueWhileWaiting) {
      // Preserve the outstanding turn when the user sends more work during a long outage.
      oChat.queue.unshift({ ...oChat.reconnect.task, recoveryId: oChat.reconnect.id });
      oChat.reconnect = null;
    }
    // Only steer an active inference or tool step, not context preparation or a paused turn.
    if (oChat.canSteer && !bWaitingForCredits && !oBody.queue && !shell && !sEphemeral && sameSelection(oChat.activeSelection, selection)) oChat.steer.push({ ...oUser, prompt: sPrompt });
    else if (oBody.waiting && oBody.key) oChat.queue.unshift({ task: sTask, userContent: oUser, selection, resume: true, ephemeral: sEphemeral });
    else oChat.queue.push({ id: randomUUID(), prompt: sPrompt, setup, task: sTask, userContent: oUser, ...(aFiles.length && { files: aFiles }), selection, shell, ephemeral: sEphemeral, startedAt: Date.now() });
    oChat.updated = Date.now();
    if (scheduled) scheduledConversations.add(oChat);
    if (!bQueueWhileWaiting) startDrain(oChat);
    if (aDraftFollowUps.length) {
      for (const oFollow of aDraftFollowUps) {
        await action({ action: 'send', id: oChat.id, project: sProject, task: oFollow.task, queue: true,
          provider: oFollow.provider, model: oFollow.model, effort: oFollow.effort,
          ...(oFollow.images?.length && { images: oFollow.images }), ...(oFollow.files?.length && { files: oFollow.files }) });
      }
    }
    publish({ type: 'index', id: oChat.id });
    return summary(oChat);
  }
  async function replaceStoppedPrompt(chat, replacement, prompt) {
    requireChat(chat);
    if (chat.rollback !== replacement || chat.busy || !chat.stopped || chat.otherOwner || chat.replacingPrompt) {
      throw new Error('This stopped prompt is no longer available to edit.');
    }
    chat.replacingPrompt = true;
    try {
      await chat.session.undo();
      const messages = await chat.session.read();
      chat.turns = chat.turns.filter(turn => turn.userIndex < messages.length);
      await chat.session.replaceTurns(chat.turns).catch(() => {});
      if (!hasUserConversation(messages)) chat.title = prompt.split(/\r?\n/, 1)[0];
      chat.error = ''; chat.meter = null; chat.uncertain = false; chat.needsInput = false;
      chat.rollback = null;
    } finally { chat.replacingPrompt = false; }
  }
  async function setBabysit(chat, enabled) {
    await serializeMutation(() => {
      requireChat(chat);
      return updateConfig(home, config => {
        config.babysit ??= {};
        config.babysit[chat.id] = enabled;
      });
    });
    chat.babysit = enabled;
    if (!enabled) await editDrafts(rows => rows.filter(row => !(row.waiting && row.id === chat.id)));
    publish({ type: 'index', id: chat.id });
  }
  const oLan = createLan(home, handleRequest, undefined, upgrade);
  const oServer = createServer(handleRequest);
  oServer.on('upgrade', upgrade);
  function upgrade(req, socket, head) {
    const local = req.socket.server === oServer;
    const host = local ? `127.0.0.1:${socket.localPort}` : oLan.host;
    const device = !local && oLan.device(req);
    if (bClosing || req.url !== '/terminal' || !host || req.headers.host !== host ||
        req.headers.origin !== `http://${host}` || (!local && !device)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    if (device) oLan.track(socket, device);
    oTerminals.handleUpgrade(req, socket, head, ws => oTerminals.emit('connection', ws));
  }
  let oShutdown;
  function shutdown() {
    bClosing = true;
    clearTimeout(oIdleTimer);
    return oShutdown ??= (async () => {
      for (const client of oTerminals.clients) client.terminate();
      await oLocalPreviews.close();
      const closed = new Promise(resolve => oServer.close(resolve));
      oServer.closeAllConnections();
      await closed;
    })();
  }
  function manageLan(body) {
    if (body.action === 'lan-status') return { ...oLan.status(), savedEnabled: savedLanEnabled };
    const enable = body.action === 'lan-enable';
    if (!enable && body.action !== 'lan-disable') return oLan.manage(body.action, body);
    return serializeMutation(async () => {
      const wasEnabled = oLan.status().enabled;
      if (enable) await oLan.manage(body.action, body);
      try { await updateConfig(home, config => { config.lanEnabled = enable; }); }
      catch (error) {
        if (enable && !wasEnabled) oLan.close();
        throw error;
      }
      savedLanEnabled = enable;
      const status = !enable && wasEnabled ? await oLan.manage(body.action, body) : oLan.status();
      return { ...status, savedEnabled: savedLanEnabled };
    });
  }
  async function handleRequest(req, res) {
    const bLocal = req.socket.server === oServer && ['127.0.0.1', '::1'].includes(req.socket.remoteAddress);
    const sHost = bLocal ? `127.0.0.1:${req.socket.localPort}` : oLan.host;
    const bOwner = bLocal && req.headers.authorization === `Bearer ${sToken}`;
    // The pairing page may be opened from a QR app whose sandboxed context posts Origin: null;
    // that origin is only ever accepted on /pair, never on the app or API.
    if (!sHost || req.headers.host !== sHost ||
        (req.headers.origin && req.headers.origin !== `http://${sHost}` &&
          !(!bLocal && req.url === '/pair' && req.method === 'POST' && req.headers.origin === 'null'))) {
      res.writeHead(403).end(); return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; frame-src 'self' http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'");
    try {
      let deviceId;
      if (!bLocal) {
        if (await oLan.pair(req, res)) return;
        deviceId = oLan.device(req);
        if (!deviceId) {
          if (req.method === 'GET' && req.url === '/') {
            res.writeHead(303, { Location: '/pair' }).end();
          }
          // Unpaired devices may still fetch PWA branding: Chrome fetches the
          // manifest and shortcut icons without a device cookie, and these
          // files carry no user data.
          else if (req.method === 'GET' && ['manifest.json', 'favicon.ico', 'icon.svg', 'icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-256.png'].some(sName => req.url === `/${sName}`)) {
            const [, sType] = oAssets.get(req.url);
            const sHeader = /^image\/(?:png|x-icon)$/.test(sType) ? sType : `${sType}; charset=utf-8`;
            res.writeHead(200, { 'Content-Type': sHeader }).end(await readAsset(req.url));
          }
          else res.writeHead(401).end();
          return;
        }
      }
      if (req.method === 'GET' && oAssets.has(req.url)) {
        const [, sType] = oAssets.get(req.url);
        const sHeader = /^image\/(?:png|x-icon)$/.test(sType) ? sType : `${sType}; charset=utf-8`;
        res.writeHead(200, { 'Content-Type': sHeader }).end(await readAsset(req.url)); return;
      }
      if (req.method === 'GET' && req.url.startsWith('/project-icon?')) {
        const oQuery = new URL(req.url, `http://${sHost}`).searchParams;
        const sRoot = oQuery.get('project') ?? '';
        const bKnown = aProjects.includes(sRoot) || [...oChats.values()].some(o => o.session.workspace === sRoot) || drafts.some(o => o.project === sRoot);
        if (!bKnown) { res.writeHead(404).end(); return; }
        try {
          const oIcon = await getProjectIcon(sRoot);
          if (!oIcon) { res.writeHead(404).end(); return; }
          const oBytes = await readFile(oIcon.path);
          res.setHeader('Cache-Control', 'private, max-age=60');
          res.writeHead(200, { 'Content-Type': oIcon.mime }).end(oBytes);
        } catch { res.writeHead(404).end(); }
        return;
      }
      // Project HTML preview for the side panel: /preview?project=...&file=... serves a
      // workspace .html/.htm inline. Only visible projects and paths inside them resolve,
      // and the response skips the app CSP so scripts and styles in the file run.
      if (req.method === 'GET' && req.url.startsWith('/preview?')) {
        const oQuery = new URL(req.url, `http://${sHost}`).searchParams;
        const sRoot = oQuery.get('project') ?? '';
        if (!aProjects.includes(sRoot)) { res.writeHead(404).end(); return; }
        try {
          const sPath = await realpath(path.resolve(sRoot, oQuery.get('file') ?? ''));
          if (!containsPath(sRoot, sPath) || !/\.(?:html?|svg)$/i.test(sPath)) { res.writeHead(404).end(); return; }
          res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'self' 'unsafe-inline' data:; img-src * data: blob:; font-src * data:; media-src *; connect-src *; frame-ancestors 'self'; object-src 'none'; base-uri 'none'");
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile(sPath));
        } catch { res.writeHead(404).end(); }
        return;
      }
      // Reject browser-form and cross-origin API calls even on trusted loopback.
      if (req.headers['sec-fetch-site'] === 'cross-site' || (req.method === 'POST' &&
          req.headers['content-type']?.split(';')[0] !== 'application/json' &&
          !bOwner)) { res.writeHead(403).end(); return; }
      if (req.url === '/events' && req.method === 'GET') {
        if (!bLocal) oLan.track(res, deviceId);
        res.workbenchOwner = bOwner;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n'); oClients.add(res);
        clearTimeout(oIdleTimer);
        res.on('close', () => {
          oClients.delete(res);
          // Reloading briefly disconnects the stream; only stop after the last UI leaves.
          if (stopWhenClosed && !oClients.size && oServer.listening) scheduleShutdown(8000);
        }); return;
      }
      if (req.url !== '/api' || req.method !== 'POST') { res.writeHead(404).end(); return; }
      const aChunks = [];
      let iSize = 0;
      for await (const oChunk of req) {
        iSize += oChunk.length;
        if (iSize > 100 * 1024 * 1024) throw new Error('Request too large.'); // Conversation exports and images can be large.
        aChunks.push(oChunk);
      }
      if (!bLocal && !oLan.device(req)) { res.writeHead(401).end(); return; }
      const oBody = JSON.parse(Buffer.concat(aChunks).toString());
      if (bClosing) throw new Error('Thinloop is closing.');
      if (['restart-app', 'shutdown-app'].includes(oBody.action)) {
        if (!bOwner) { res.writeHead(403).end(); return; }
        if (isWorking()) throw new Error('Thinloop is busy. Finish or stop active work and try again.');
        const bRestart = oBody.action === 'restart-app';
        if (bRestart && !restart) throw new Error('Restart is unavailable for this launcher.');
        bClosing = true;
        clearTimeout(oIdleTimer);
        res.once('close', () => { void shutdown().then(() => { if (bRestart) restart(); }); });
        publish({ type: 'closing', restart: bRestart });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      if (typeof oBody.action === 'string' && oBody.action.startsWith('local-preview-')) {
        if (!bOwner) { res.writeHead(403).end(); return; }
        const project = oBody.project;
        let result;
        if (oBody.action === 'local-preview-open') {
          const filePrefix = `http://${sHost}/preview?`;
          const preview = typeof oBody.url === 'string' && oBody.url.startsWith(filePrefix)
            ? new URL(oBody.url).href : localPreviewUrl(oBody.url, req.socket.localPort);
          await openPreviewBrowser(preview);
          result = { opened: true };
        } else {
          if (!aProjects.includes(project)) throw new Error('Choose an available project.');
          if (oBody.action === 'local-preview-launch') result = oLocalPreviews.launch(project);
          else if (oBody.action === 'local-preview-shutdown') result = await oLocalPreviews.stop(project);
          else if (oBody.action === 'local-preview-status') result = oLocalPreviews.status(project);
          else throw new Error('Unknown local preview action.');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
        return;
      }
      const bManage = typeof oBody.action === 'string' && oBody.action.startsWith('lan-');
      if ((bManage || oBody.action === 'update-app') && !bLocal) { res.writeHead(403).end(); return; }
      iActiveRequests++;
      try {
        const oResult = bManage ? await manageLan(oBody) : await action(oBody);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(oResult));
      } finally { iActiveRequests--; }
    } catch (oError) { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: oError.message })); }
  }
  // Fixed default port with automatic fallback while it is busy.
  for (let iOffset = 0; ; iOffset++) {
    const oFailure = await new Promise(resolve => {
      const onError = oError => { oServer.off('listening', onReady); resolve(oError); };
      const onReady = () => { oServer.off('error', onError); resolve(null); };
      oServer.once('error', onError);
      oServer.once('listening', onReady);
      oServer.listen(port + iOffset, '127.0.0.1');
    });
    if (!oFailure) break;
    if (oFailure.code !== 'EADDRINUSE') throw oFailure;
    if (iOffset >= 19) throw new Error(`Ports ${port} to ${port + 19} are all busy. Free one and retry.`);
  }
  const timer = setInterval(async () => {
    if (dispatching || bClosing) return;
    dispatching = true;
    try {
      for (const chat of oChats.values()) {
        if (!chat.busy && chat.reconnect?.retryAt <= Date.now()) {
          const marker = chat.reconnect;
          chat.reconnect = null;
          chat.queue.unshift({ ...marker.task, recoveryId: marker.id });
          startDrain(chat);
        }
        if (!chat.otherOwner || chat.busy) continue;
        const marker = await chat.session.activeTurn();
        if (marker) {
          chat.queue.unshift({ ...marker.task, recoveryId: marker.id });
          startDrain(chat);
        } else {
          chat.otherOwner = null;
          publish({ type: 'refresh', id: chat.id });
        }
      }
      const now = Date.now();
      const canDispatch = draft => {
        const chat = oChats.get(draft.id);
        return !(chat?.deleting || chat?.busy || chat?.uncertain || chat?.otherOwner || chat?.reconnect);
      };
      const due = drafts.filter(draft => !draft.waiting && !draft.error && (draft.afterConversationId
        ? (!oChats.has(draft.afterConversationId) && !draftSourceById(draft.afterConversationId)) || conversationFinished(draft.afterConversationId)
        : draft.runAt && draft.runAt <= now));
      // Ignore advertised reset dates on both new and legacy Babysit drafts.
      const waiting = now >= nextCreditCheckAt ? drafts.filter(draft => isWaitingForCredits(draft) && canDispatch(draft)) : [];
      if (waiting.length) {
        nextCreditCheckAt = now + creditPollIntervalMs;
        const usageRows = await usage(true).catch(() => []);
        waiting.forEach(draft => {
          const windows = creditWindows(usageRows, draft.provider);
          if (windows.length && windows.every(window => Number.isFinite(window.remaining) && window.remaining > 0)) due.push(draft);
        });
      }
      for (const draft of due) {
        if (bClosing) break;
        if (!drafts.includes(draft) || !canDispatch(draft)) continue;
        try {
          if (draft.afterConversationId) {
            const source = oChats.get(draft.afterConversationId);
            if (!source) {
              if (draftSourceById(draft.afterConversationId)) continue;
              throw new Error('The source conversation is no longer available.');
            }
            if (!conversationFinished(source.id) || await source.session.activeTurn() || !conversationFinished(source.id)) continue;
          }
          const scheduled = Boolean(draft.runAt || draft.afterConversationId || scheduledConversations.has(oChats.get(draft.id)));
          dispatchingScheduledPrompt = scheduled;
          const result = await action({ ...draft, action: 'send', queue: true }, { scheduled });
          if (!result.id && !result.notice) throw new Error('This command requires interactive input.');
          if (result.id) {
            const started = oChats.get(result.id);
            emitStatusToast({
              id: result.id,
              project: started?.session.workspace ?? draft.project,
              title: started?.title ?? draft.task.trim().split(/\r?\n/, 1)[0],
              kind: 'schedule-start',
              detail: draft.waiting ? 'Resumed after credits reset' : draft.afterConversationId ? 'Started after conversation finished' : ''
            });
          }
        } catch (error) {
          if (error.code === 'SOURCE_ACTIVE') continue;
          await editDrafts(rows => rows.map(row => row.key === draft.key && row.updated === draft.updated &&
            row.runAt === draft.runAt && row.afterConversationId === draft.afterConversationId
            ? { ...row, runAt: null, afterConversationId: undefined, error: error.message } : row));
          emitStatusToast({
            id: draft.id || '',
            project: draft.project,
            title: draft.task.trim().split(/\r?\n/, 1)[0],
            kind: 'error',
            detail: error.message
          });
        } finally {
          dispatchingScheduledPrompt = false;
          applyAwakeMode();
        }
      }
    } catch (error) { console.error(`Draft dispatch: ${error.message}`); }
    finally {
      dispatching = false;
      applyAwakeMode();
    }
  }, 2000);
  timer.unref();
  void refreshUpdate();
  const oUpdateTimer = setInterval(() => { void refreshUpdate(); }, 3600000);
  const heartbeat = setInterval(() => {
    for (const client of [...oClients]) {
      if (client.destroyed || client.writableEnded) { oClients.delete(client); continue; }
      try { if (!client.writableNeedDrain) client.write(': heartbeat\n\n'); }
      catch { oClients.delete(client); }
    }
  }, 10000);
  heartbeat.unref();
  oUpdateTimer.unref();
  oServer.once('close', () => {
    bClosing = true;
    applyAwakeMode();
    void oLocalPreviews.close();
    oLan.close();
    clearInterval(timer);
    clearInterval(oUpdateTimer);
    clearInterval(heartbeat);
    clearTimeout(oIdleTimer);
  });
  if (lan ?? savedLanEnabled) {
    try { await oLan.manage('lan-enable'); }
    catch (error) {
      if (lan) { oServer.close(); throw error; }
      console.warn(`Saved LAN access could not start: ${error.message}`);
    }
  }
  // A hidden launch may fail to open a browser; don't leave an orphan server.
  if (stopWhenClosed) scheduleShutdown(60000);
  const url = `http://127.0.0.1:${oServer.address().port}/#${sToken}`;
  return { url, server: oServer, lanUrl: oLan.status().url, shutdown };
}
