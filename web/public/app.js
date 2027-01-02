import { showTerminal } from '/terminal.js';
import { usageMetricsView } from '/metrics.js';
import { matchesArchiveCleanup } from '/archive-cleanup.js';
import { monthlyAllowance } from '/copilot-allowance.js';
import { projectMatches, searchableProjectPicker } from '/project-picker.js';
import { compareDraftRows, compareInboxRows, runningStatuses } from '/mailbox.js';
const byId = s => document.getElementById(s);
const sToken = location.hash.slice(1) || sessionStorage.getItem('thinloop.key');
if (location.hash) {
  sessionStorage.setItem('thinloop.key', sToken);
  history.replaceState(null, '', location.pathname);
}
// Import old origin-scoped settings once, without overwriting server choices.
function readLegacyPreferences() {
  const preferences = {};
  for (const key of ['theme', 'center', 'splitView', 'menuCollapsed', 'unreadOnly', 'width.sidebar', 'width.panel', 'pins', 'picker', 'projectIcons']) {
    try {
      const value = localStorage.getItem(`thinloop.${key}`);
      if (value != null) preferences[key] = key === 'theme' ? value : JSON.parse(value);
    } catch { /* Ignore corrupt legacy settings. */ }
  }
  return preferences;
}
const legacyPreferences = readLegacyPreferences();
let preferences = { ...legacyPreferences };
let preferencesImport;
const pendingPreferences = new Map();
let savingPreferences = Promise.resolve();
function savePreference(key, value) {
  if (JSON.stringify(preferences[key]) === JSON.stringify(value)) return;
  preferences[key] = value;
  const change = { value };
  pendingPreferences.set(key, change);
  savingPreferences = savingPreferences.then(() => api('preferences', { mode: 'update', preferences: { [key]: value } }))
    .catch(error => showError(error.message)).finally(() => {
      if (pendingPreferences.get(key) === change) pendingPreferences.delete(key);
    });
}
const aEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
let oState = { chats: [], projects: [], projectIcons: {}, projectNames: {}, hiddenProjects: [], providers: [] };
let sProject = '';
let sId = '';
let draftKey = '';
let draftRunAt = null;
let draftAfterConversationId = null;
let usageRows = [];
let mailboxFolder = 'Inbox';
let archiveCleanup = null;
let refreshCleanup = null;
let bUnreadOnly = preferences.unreadOnly === true;
function inboxChats() { return oState.chats.filter(row => !row.archived && !oState.hiddenProjects.includes(row.project)); }
function unseenCount() { return inboxChats().filter(isUnseenCompleted).length; }
const closedProjects = new Set();
const commitMessages = new Map();
const sChatNotesKey = 'thinloop.chatInputs';
const oChatNotes = (() => {
  try {
    const oSaved = JSON.parse(localStorage.getItem(sChatNotesKey) || '{}');
    return oSaved && typeof oSaved === 'object' ? oSaved : {};
  } catch { return {}; }
})();
function saveChatNotes() {
  try { localStorage.setItem(sChatNotesKey, JSON.stringify(oChatNotes)); } catch {}
}
function rememberChatInput(id = sId) {
  if (!id || draftKey) return;
  const sText = byId('task').value;
  if (sText) oChatNotes[id] = sText;
  else delete oChatNotes[id];
  saveChatNotes();
}
function clearChatInput(id = sId) {
  if (!id || !(id in oChatNotes)) return;
  delete oChatNotes[id];
  saveChatNotes();
}
let oDetail;
let iSplitSelected = -1; // -1 = follow latest prompt; >= 0 = pinned prompt index
let iSplitFollowEnd = -1; // -1 = latest follow-ups; otherwise 1-based end index into follow-ups
const iSplitPageSize = 3;
const aResponsePopups = new Set();
let oSplitFileStats = { project: '', available: false, added: null, edited: null, deleted: null, rowsAdded: null, rowsDeleted: null };
let iSplitStatsRequest = 0;
let iSplitRunTicker = 0;
const aExpandedShellSteps = new Set();
let oSeenCompleted = {};
let bSeenInitialized = false;
try {
  const oStoredSeen = JSON.parse(localStorage.getItem('thinloop.seenCompleted') || 'null');
  if (oStoredSeen && typeof oStoredSeen === 'object') {
    oSeenCompleted = oStoredSeen;
    bSeenInitialized = true;
  }
} catch { /* ignore corrupted storage */ }
function saveSeenCompleted() {
  try { localStorage.setItem('thinloop.seenCompleted', JSON.stringify(oSeenCompleted)); } catch { /* ignore */ }
}
function isUnseenCompleted(oRow) {
  if (!oRow || oRow.status !== 'Completed' || oRow.id === sId) return false;
  const iSeenAt = Number(oSeenCompleted[oRow.id] || 0);
  const iUpdated = Number(oRow.updated || 0);
  return iUpdated > 0 ? iUpdated > iSeenAt : !iSeenAt;
}
function markChatSeen(oRow) {
  if (!oRow || !oRow.id || oRow.status !== 'Completed') return false;
  const iMark = Number(oRow.updated || Date.now());
  if ((oSeenCompleted[oRow.id] || 0) >= iMark) return false;
  oSeenCompleted[oRow.id] = iMark;
  return true;
}
const oNarrow = matchMedia('(max-width:950px)');
const bMobileDevice = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
function usesMobileComposer() { return oNarrow.matches || bMobileDevice; }
function isSplitView() { return !oNarrow.matches && preferences.splitView === true; }
function usesConversationPanels() { return oNarrow.matches || isSplitView(); }
const mobileTabStrip = byId('mobileConversationTabs');
const mobileTabs = [...mobileTabStrip.children];
const mobileComposeTabId = 'mobileComposeTab';
const mobileLatestTabId = 'mobileLatestTab';
let mobileTab = mobileLatestTabId;
let mobilePromptIndex = -1;
function layoutMobileTabs() {
  const visible = oNarrow.matches && Boolean(sId);
  mobileTabStrip.hidden = !visible;
  mobileTabs.forEach(tab => {
    const selected = tab.id === mobileTab;
    const panel = byId(tab.getAttribute('aria-controls'));
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (visible) {
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      panel.tabIndex = 0;
      panel.hidden = !selected;
    } else {
      panel.removeAttribute('role');
      panel.removeAttribute('aria-labelledby');
      panel.removeAttribute('tabindex');
      panel.hidden = ['mobileLatest', 'mobileResponses'].includes(panel.id);
    }
  });
}
function revealMobileTab() {
  const selected = byId(mobileTab);
  if (!mobileTabStrip.clientWidth) return;
  const strip = mobileTabStrip.getBoundingClientRect();
  const tab = selected.getBoundingClientRect();
  const inset = getComputedStyle(mobileTabStrip);
  const left = strip.left + parseFloat(inset.paddingLeft);
  const right = strip.right - parseFloat(inset.paddingRight);
  const offset = tab.left < left ? tab.left - left : Math.max(0, tab.right - right);
  if (offset) mobileTabStrip.scrollLeft += offset;
}
function selectMobileTab(tabId) {
  mobileTab = tabId;
  layout();
  revealMobileTab();
  renderConversationPanels();
  if (mobileTab === 'mobileTotalsTab') void refreshSplitFileStats();
}
mobileTabs.forEach((tab, index) => {
  tab.onclick = () => selectMobileTab(tab.id);
  tab.onkeydown = event => {
    const destinations = { ArrowLeft: (index + mobileTabs.length - 1) % mobileTabs.length,
      ArrowRight: (index + 1) % mobileTabs.length, Home: 0, End: mobileTabs.length - 1 };
    if (!Object.hasOwn(destinations, event.key)) return;
    event.preventDefault();
    selectMobileTab(mobileTabs[destinations[event.key]].id);
    mobileTabs[destinations[event.key]].focus({ preventScroll: true });
  };
});
function setMobileView(sView) { document.body.dataset.mobileView = sView; }
function closePanel() {
  iPanelVersion++;
  byId('panel').hidden = true;
  byId('sideToggle').setAttribute('aria-expanded', 'false');
  setMobileView('chat');
}
function showMobileChat() {
  if (oNarrow.matches) closePanel();
}
function setMenuCollapsed(bCollapsed) {
  byId('sidebar').classList.toggle('collapsed', bCollapsed);
  const eToggle = byId('collapseMenu');
  eToggle.setAttribute('aria-expanded', String(!bCollapsed));
  eToggle.title = bCollapsed ? 'Expand menu' : 'Collapse menu';
  eToggle.setAttribute('aria-label', eToggle.title);
  eToggle.textContent = bCollapsed ? '»' : '«';
}
setMenuCollapsed(preferences.menuCollapsed === true);
byId('collapseMenu').onclick = () => {
  const bCollapsed = !byId('sidebar').classList.contains('collapsed');
  setMenuCollapsed(bCollapsed);
  savePreference('menuCollapsed', bCollapsed);
};
byId('openMenu').onclick = () => {
  byId('closeMenu').hidden = false;
  setMobileView('menu');
  byId('closeMenu').focus();
};
byId('closeMenu').onclick = () => { setMobileView('chat'); byId('openMenu').focus(); };
oNarrow.addEventListener('change', () => {
  if (oNarrow.matches) {
    bThreadRendered = false;
    if (!byId('panel').hidden) setMobileView('panel');
    else if (sId || bSettings) setMobileView('chat');
  }
  layout();
  if (usesConversationPanels()) {
    if (oNarrow.matches) revealMobileTab();
    renderConversationPanels();
    void refreshSplitFileStats();
  } else if (oDetail && !bThreadRendered) renderThreadFromDetail();
  if (bSettings) void renderSettings();
});
let sTab = 'Changes';
let sFolder = '';
let sFile = '';
const previewAddresses = new Map();
let updatePreview;
let bPhone = false;
let iPanelVersion = 0;
let iToast;
let bSettings = false;
let sModelsProvider = '';
let iSettingsVersion = 0;
let oSkills = null;
let oSkillDraft = null;
let oPick = { open: false, items: [], index: 0, trigger: '', at: 0, word: '', reason: '' };
const oPickerCache = new Map();
let iPickerRequest = 0;
function readStoredJson(sKey, vFallback) {
  try {
    const vParsed = JSON.parse(localStorage.getItem(sKey) || 'null');
    if (Array.isArray(vFallback)) return Array.isArray(vParsed) ? vParsed : vFallback;
    if (vFallback && typeof vFallback === 'object') return vParsed && typeof vParsed === 'object' && !Array.isArray(vParsed) ? vParsed : vFallback;
    return vParsed ?? vFallback;
  } catch { return vFallback; }
}
let aAttachments = [];
let aFileAttachments = [];
const aPins = new Set(Array.isArray(preferences.pins) ? preferences.pins : []);
function savePins() { savePreference('pins', [...aPins]); }
// Pin/unpin a conversation.
function toggleChatPin(sChatId) {
  const bPinned = aPins.has(sChatId);
  if (bPinned) aPins.delete(sChatId); else aPins.add(sChatId);
  savePins();
  renderIndex();
  return !bPinned;
}
// Composer prompt history: the last ten sent prompts, cycled with ArrowUp/Down when the input is blank.
const aPromptHistory = readStoredJson('thinloop.prompts', []);
let iHistoryIndex = -1; // -1 = not browsing; otherwise an index into aPromptHistory.
const oScheme = matchMedia('(prefers-color-scheme: light)');
const oPicker = preferences.picker && typeof preferences.picker === 'object' && !Array.isArray(preferences.picker) ? structuredClone(preferences.picker) : {};
oPicker.models ??= {};
let legacyHiddenModels = oPicker.hidden;
delete oPicker.hidden;
oPicker.selected ??= {};
oPicker.effort ??= {};
function savePicker() {
  savePreference('picker', structuredClone(oPicker));
}
let modelVisibilityImport;
function importModelVisibility(state) {
  if (!legacyHiddenModels) return;
  if (modelVisibilityImport) return modelVisibilityImport;
  const legacy = Object.fromEntries(state.providers.filter(({ id }) =>
    !Object.hasOwn(state.hiddenModels, id) && Array.isArray(legacyHiddenModels[id]))
    .map(({ id }) => [id, legacyHiddenModels[id].filter(model =>
      typeof model === 'string' && model.length <= 256 && model.trim() && !/[\r\n]/.test(model))]));
  if (!Object.keys(legacy).length) return;
  modelVisibilityImport = api('model-visibility', { mode: 'import', legacy }).then(() => true)
    .catch(() => false).finally(() => { modelVisibilityImport = null; });
  return modelVisibilityImport;
}
function hiddenModelIds(provider) {
  return oState.hiddenModels?.[provider] ?? (Array.isArray(legacyHiddenModels?.[provider]) ? legacyHiddenModels[provider] : []);
}
function syncModelVisibility() {
  const list = byId('modelChoices');
  if (!list) return;
  const hidden = new Set(hiddenModelIds(list.dataset.provider));
  list.querySelectorAll('input[data-model]:enabled').forEach(check => { check.checked = !hidden.has(check.dataset.model); });
}
async function saveModelVisibility(provider, mode, fields = {}) {
  await api('model-visibility', { provider, mode, ...fields });
  await index();
}

function theme() {
  const sChoice = preferences.theme || 'dark';
  const sTheme = sChoice === 'system' ? (oScheme.matches ? 'light' : 'dark') : sChoice;
  document.documentElement.dataset.theme = sTheme;
  for (const oWin of [...aResponsePopups]) {
    if (oWin.closed) { aResponsePopups.delete(oWin); continue; }
    try { oWin.document.documentElement.dataset.theme = sTheme; } catch { /* ignore */ }
  }
}
theme();
oScheme.addEventListener('change', theme);

function showError(text) {
  const error = element('article');
  error.dataset.type = 'error';
  error.setAttribute('role', 'alert');
  error.append(element('strong', 'ERROR'), Object.assign(element('div', text), { className: 'message' }));
  if (byId('dialog').open) byId('dialogBody').prepend(error);
  else if (bSettings) byId('settingsInner').prepend(error);
  else if (oNarrow.matches) notice(text);
  else if (sId && isSplitView()) {
    closeDiff();
    const eFeed = byId('splitFeed');
    const eItem = element('div');
    eItem.className = 'splitFeedItem error';
    eItem.setAttribute('role', 'alert');
    eItem.append(
      Object.assign(element('span', 'Error'), { className: 'splitFeedLabel' }),
      Object.assign(element('pre', text), { className: 'splitFeedText' })
    );
    eFeed.append(eItem);
    eFeed.scrollTop = eFeed.scrollHeight;
    return;
  } else {
    closeDiff();
    const thread = byId('thread');
    thread.hidden = false;
    thread.append(error);
  }
  error.scrollIntoView({ block: 'nearest' });
}
function notice(sText) {
  const eNotice = byId('notice');
  eNotice.hidden = false;
  eNotice.textContent = sText;
  clearTimeout(iToast);
  iToast = setTimeout(() => { eNotice.hidden = true; }, 6000);
}
const oToastLabels = {
  complete: 'Complete',
  question: 'Question',
  error: 'Error',
  'schedule-start': 'Scheduled start'
};
function showStatusToast(oEvent) {
  const eStack = byId('toastStack');
  if (!eStack) return;
  const sKind = Object.hasOwn(oToastLabels, oEvent.kind) ? oEvent.kind : 'complete';
  const eToast = element('div');
  eToast.className = `toast kind-${sKind}${oEvent.id ? ' clickable' : ''}`;
  eToast.dataset.kind = sKind;
  eToast.setAttribute('role', sKind === 'error' ? 'alert' : 'status');
  const eHead = element('div');
  eHead.className = 'toastHead';
  const eBadge = element('span', oToastLabels[sKind]);
  eBadge.className = 'toastBadge';
  eHead.append(eBadge);
  if (oEvent.project) {
    const eProj = element('span', `· ${projectName(oEvent.project)}`);
    eProj.className = 'toastProject';
    eHead.append(eProj);
  }
  const eTitle = element('div', oEvent.title || 'Conversation');
  eTitle.className = 'toastTitle';
  const eClose = element('button', '×');
  eClose.type = 'button';
  eClose.className = 'toastClose';
  eClose.title = 'Dismiss notification';
  eClose.setAttribute('aria-label', 'Dismiss notification');
  let iTimer;
  const dismiss = () => {
    clearTimeout(iTimer);
    eToast.remove();
  };
  eClose.onclick = oClick => { oClick.stopPropagation(); dismiss(); };
  eToast.append(eHead, eClose, eTitle);
  if (oEvent.detail) {
    const eDetail = element('div', oEvent.detail);
    eDetail.className = 'toastDetail';
    eToast.append(eDetail);
  }
  if (oEvent.id) {
    eToast.onclick = () => {
      dismiss();
      void selectChat(oEvent.id).catch(oError => showError(oError.message));
    };
  }
  const iDuration = sKind === 'error' ? 10000 : 7000;
  const startTimer = () => {
    clearTimeout(iTimer);
    iTimer = setTimeout(dismiss, iDuration);
  };
  eToast.onmouseenter = () => clearTimeout(iTimer);
  eToast.onmouseleave = startTimer;
  eStack.append(eToast);
  while (eStack.children.length > 5) eStack.firstElementChild.remove();
  startTimer();
}
function listen(eElement, sEvent, fn) {
  eElement.addEventListener(sEvent, oEvent => Promise.resolve().then(() => fn(oEvent)).catch(oError => showError(oError.message)));
}
function element(sTag, sText = '') {
  const eNew = document.createElement(sTag);
  eNew.textContent = sText;
  return eNew;
}
function button(sText, fn) {
  const eButton = element('button', sText);
  listen(eButton, 'click', fn);
  return eButton;
}
function input(sType, sValue = '') {
  const eInput = element('input');
  eInput.type = sType;
  eInput.value = sValue;
  return eInput;
}
function dialog(sTitle, ...aElements) {
  byId('dialog').classList.remove('imageReview');
  byId('dialogTitle').textContent = sTitle;
  byId('dialogBody').replaceChildren(...aElements);
  if (!byId('dialog').open) byId('dialog').showModal();
}
function closeDialog() { byId('dialog').close(); }
byId('closeDialog').onclick = closeDialog;
async function api(action, oFields = {}) {
  const oResponse = await fetch('/api', { method: 'POST', headers: {
    ...(sToken && { Authorization: `Bearer ${sToken}` }), 'Content-Type': 'application/json'
  }, signal: ['state', 'detail', 'selection', 'send', 'stop', 'queue-drop', 'draft', 'discard-draft', 'model-visibility'].includes(action) ? AbortSignal.timeout(20000) : undefined,
    body: JSON.stringify({ action, project: sProject, id: sId, ...oFields }) });
  if (oResponse.status === 401) {
    location.replace('/pair');
    throw new Error('Device pairing required.');
  }
  if (oResponse.status === 403) throw new Error('This request is not allowed from this window.');
  const oData = await oResponse.json().catch(() => { throw new Error(`Request failed (HTTP ${oResponse.status}).`); });
  if (!oResponse.ok) throw Object.assign(new Error(oData.error || 'Request failed.'), { status: oResponse.status });
  return oData;
}
async function copyText(sText) {
  try { await navigator.clipboard.writeText(sText); return true; }
  catch { try { await api('copy', { text: sText }); return true; } catch { return false; } }
}
function copyIconButton(sText, sLabel = 'Copy code') {
  const eCopy = button('⧉', async () => { await copyText(sText); notice(`${sLabel}: copied to the clipboard.`); });
  eCopy.className = 'iconButton';
  eCopy.title = sLabel;
  eCopy.setAttribute('aria-label', sLabel);
  return eCopy;
}
const basename = sPath => sPath.split(/[\\/]/).filter(Boolean).at(-1) || sPath;
const projectName = folder => oState.projectNames?.[folder] || basename(folder);
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fuzzyScore(sText, sNeedle) {
  // Case-insensitive subsequence score: 0 = no match; exact-prefix scores highest,
  // substring next, then the subsequence with a small bonus for consecutive runs.
  const sHaystack = sText.toLowerCase();
  const sWord = sNeedle.toLowerCase();
  if (!sWord) return 1;
  const iPrefix = sHaystack.startsWith(sWord) ? 1000 : 0;
  const iSubstring = sHaystack.includes(sWord) ? 500 : 0;
  let iIndex = 0;
  let iRun = 0;
  let iBestRun = 0;
  for (const sChar of sWord) {
    const iFound = sHaystack.indexOf(sChar, iIndex);
    if (iFound === -1) return 0;
    iRun = iFound === iIndex ? iRun + 1 : 1;
    iBestRun = Math.max(iBestRun, iRun);
    iIndex = iFound + 1;
  }
  return iPrefix + iSubstring + iBestRun * 2 + (1 - iIndex / sHaystack.length);
}

// ---- Provider connections and the composer picker ----
const oConnections = new Map();
const oRuns = new Map();
function currentProfile() {
  const aProfiles = oState.providers ?? [];
  return aProfiles.find(o => o.id === oPicker.provider)
    ?? aProfiles.find(o => o.id === oState.selection?.provider)
    ?? aProfiles[0];
}
function connectionStatus(oProfile) {
  if (oProfile.id === 'copilot' && !Object.hasOwn(oState, 'copilotAccount')) return 'Restart Thinloop to enable GitHub sign-in';
  const sChecked = oConnections.get(oProfile.id);
  if (oProfile.id === 'copilot') {
    if (!oState.copilotAccount) return 'Not signed in';
    return `@${oState.copilotAccount} · ${sChecked || 'Signed in to GitHub'}`;
  }
  if (sChecked) return sChecked;
  if (oProfile.id === 'openai-responses') return oState.codexLoginSaved ? 'Signed in to ChatGPT' : 'Not signed in';
  if (oProfile.id === 'opencode-go') return oState.opencodeGoConnected ? 'Connected' : 'Not connected';
  if (oProfile.hasKey) return 'Key set · connection not checked';
  return 'No API key set';
}
function showConnections() {
  document.querySelectorAll('[data-connection]').forEach(e => {
    const o = oState.providers.find(p => p.id === e.dataset.connection);
    if (o) e.textContent = connectionStatus(o);
  });
}
function discoverModels(oProfile) {
  const oRun = (async () => {
    oConnections.set(oProfile.id, 'Checking…');
    showConnections();
    try {
      const aModels = await api('models', { provider: oProfile.id });
      oConnections.set(oProfile.id, `Connected · ${aModels.length} ${aModels.length === 1 ? 'model' : 'models'} available`);
      await index();
    } catch (oError) {
      oConnections.set(oProfile.id, oError.message === 'fetch failed' ? `Cannot reach ${oProfile.endpoint}` : oError.message);
    }
    showConnections();
  })();
  oRuns.set(oProfile.id, oRun);
  return oRun;
}
function checkSelectedProvider() {
  const o = currentProfile();
  if (!o || oConnections.has(o.id) || oRuns.has(o.id)) return;
  if (o.id === 'copilot' && oState.copilotAccount) void discoverModels(o);
  if (o.id === 'openai-responses' && oState.codexLoginSaved) void discoverModels(o);
  if (o.id === 'opencode-go' && oState.opencodeGoConnected) void discoverModels(o);
}
function modelIds(oProfile) {
  return [...new Set([...oProfile.models, ...(oPicker.models[oProfile.id] || [])])];
}
function renderEffort() {
  const oProfile = currentProfile();
  const eEffort = byId('effort');
  if (!oProfile) {
    eEffort.disabled = true;
    eEffort.replaceChildren(new Option('Reasoning', ''));
    return;
  }
  eEffort.disabled = false;
  const aAllowed = oProfile.levels?.[byId('model').value];
  const aOptions = aAllowed === undefined ? aEfforts : aAllowed;
  const sSaved = oPicker.effort[oProfile.id] || '';
  eEffort.title = 'Reasoning effort (capability level)';
  eEffort.replaceChildren(new Option('Reasoning: default', ''), ...aOptions.map(s => new Option(`Reasoning: ${s}`, s)));
  eEffort.value = aOptions.includes(sSaved) ? sSaved : '';
}
function renderPicker() {
  const oProfile = currentProfile();
  drawUsage(usageRows);
  const eProvider = byId('provider');
  const eModel = byId('model');
  eProvider.disabled = eModel.disabled = !oProfile;
  if (!oProfile) {
    eProvider.replaceChildren(new Option('Server default', ''));
    eModel.replaceChildren(new Option(oState.model || 'Server model', oState.model || ''));
    renderEffort();
    return;
  }
  eProvider.replaceChildren(...oState.providers.map(o => new Option(o.label, o.id)));
  eProvider.value = oProfile.id;
  const hidden = new Set(hiddenModelIds(oProfile.id));
  const aVisible = modelIds(oProfile).filter(s => !hidden.has(s));
  // A saved conversation may use a custom model or one not yet discovered after restart.
  const saved = draftKey ? oState.drafts?.find(d => d.key === draftKey) : oState.chats.find(c => c.id === sId)?.selection;
  if (saved?.provider === oProfile.id && saved.model === oPicker.selected[oProfile.id] && !aVisible.includes(saved.model)) aVisible.push(saved.model);
  eModel.replaceChildren(...aVisible.map(s => new Option(s, s)));
  if (aVisible.includes(oPicker.selected[oProfile.id])) eModel.value = oPicker.selected[oProfile.id];
  if (!aVisible.length) eModel.add(new Option('No models selected', ''));
  renderEffort();
}
function restoreSelection(selection) {
  if (!selection || !oState.providers.some(p => p.id === selection.provider)) return;
  oPicker.provider = selection.provider;
  oPicker.selected[selection.provider] = selection.model;
  oPicker.effort[selection.provider] = selection.effort || '';
}
let savingSelection = Promise.resolve();
function rememberPicker() {
  const chat = oState.chats.find(c => c.id === sId);
  if (!chat || draftKey || !byId('model').value) return;
  const selection = { provider: byId('provider').value, model: byId('model').value, effort: byId('effort').value };
  chat.selection = selection;
  mailbox(mailboxFolder);
  savingSelection = savingSelection.then(() => api('selection', { id: chat.id, project: chat.project, ...selection }))
    .then(result => {
      const current = oState.chats.find(c => c.id === result.id);
      if (current) current.selection = result.selection;
    })
    .catch(error => showError(error.message));
}
byId('provider').onchange = () => {
  oPicker.provider = byId('provider').value; savePicker(); renderPicker(); rememberPicker(); checkSelectedProvider();
};
byId('model').onchange = () => {
  const oProfile = currentProfile();
  if (oProfile) { oPicker.selected[oProfile.id] = byId('model').value; savePicker(); }
  renderEffort(); rememberPicker();
};
byId('effort').onchange = () => {
  const oProfile = currentProfile();
  if (oProfile) { oPicker.effort[oProfile.id] = byId('effort').value; savePicker(); rememberPicker(); }
};

// ---- Conversation index ----
const sPinSvg = '<svg class="pinGlyph" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6l1 6 3 3v2h-6v7l-1 2-1-2v-7H5v-2l3-3z"/></svg>';
const sPinnedSvg = '<svg class="pinGlyph" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6l1 6 3 3v2h-6v7l-1 2-1-2v-7H5v-2l3-3z"/></svg>';
function pinIconButton(bPinned, sLabel, fn) {
  const ePin = button('', fn);
  ePin.innerHTML = bPinned ? sPinnedSvg : sPinSvg;
  ePin.className = `mailAction pinIcon${bPinned ? ' pinned' : ''}`;
  ePin.title = bPinned ? `Unpin ${sLabel}` : `Pin ${sLabel}`;
  ePin.setAttribute('aria-label', ePin.title);
  ePin.setAttribute('aria-pressed', String(bPinned));
  return ePin;
}
function triggerSourceId(oTarget) {
  return oTarget.id || oTarget.key || '';
}
function triggerSourceTitle(oTarget) {
  return oTarget.title || (oTarget.task || '').split(/\r?\n/, 1)[0] || triggerSourceId(oTarget);
}
function closeConversationMenu() {
  const menu = byId('conversationMenu');
  if (menu.matches(':popover-open')) menu.hidePopover();
}
async function copyConversationId(id) {
  if (canManageServer()) return copyText(id);
  try { await navigator.clipboard.writeText(id); return true; }
  catch { return false; }
}
function openConversationMenu(oTarget, anchor, x, y) {
  const sSourceId = triggerSourceId(oTarget);
  const menu = byId('conversationMenu');
  closeConversationMenu();
  const copy = button('Copy ID', async () => {
    menu.hidePopover();
    const copied = await copyConversationId(sSourceId);
    if (copied) {
      anchor.focus();
      notice('Conversation ID copied. Paste it into a prompt to include recent context.');
    } else {
      const id = input('text', sSourceId);
      id.readOnly = true;
      dialog('Conversation ID', field('Copy this ID', id));
      id.select();
    }
  });
  const start = button('Start after', async () => {
    menu.hidePopover();
    await reset(oTarget.project);
    draftAfterConversationId = sSourceId;
    renderScheduleButton();
  });
  copy.setAttribute('role', 'menuitem');
  start.setAttribute('role', 'menuitem');
  menu.replaceChildren(copy, start);
  menu.showPopover();
  const bounds = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x ?? bounds.left, window.innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y ?? bounds.bottom, window.innerHeight - menu.offsetHeight - 4))}px`;
  menu.onkeydown = event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      menu.hidePopover();
      anchor.focus();
      if (event.key === 'Escape') event.preventDefault();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      (document.activeElement === copy ? start : copy).focus();
    }
  };
  copy.focus();
}
function conversationMenuButton(oTarget, row, main) {
  const more = button('⋯', () => openConversationMenu(oTarget, more));
  more.className = 'mailAction';
  more.title = 'Conversation actions';
  more.setAttribute('aria-label', `Conversation actions: ${triggerSourceTitle(oTarget)}`);
  more.setAttribute('aria-haspopup', 'menu');
  row.addEventListener('contextmenu', event => {
    event.preventDefault();
    openConversationMenu(oTarget, main, event.clientX || undefined, event.clientY || undefined);
  });
  main.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    event.preventDefault();
    openConversationMenu(oTarget, main);
  });
  return more;
}
function chatButton(oChat) {
  const eButton = button(oChat.title, () => selectChat(oChat.id));
  eButton.title = `${oChat.project} · ${oChat.title}`;
  eButton.setAttribute('aria-current', String(oChat.id === sId));
  eButton.className = statusFlag(oChat);
  return eButton;
}
function chatRow(oChat) {
  const eRow = element('div');
  eRow.className = 'chatRow';
  const eArchive = button('🗄', async () => { await api('archive', { id: oChat.id }); await index(); });
  eArchive.className = 'mailAction';
  eArchive.title = 'Archive conversation';
  eArchive.setAttribute('aria-label', 'Archive conversation');
  const ePin = pinIconButton(aPins.has(oChat.id), 'conversation', () => {
    toggleChatPin(oChat.id);
    notice(aPins.has(oChat.id) ? 'Conversation pinned.' : 'Conversation unpinned.');
  });
  const eActions = element('div');
  eActions.className = 'chatActions';
  const main = chatButton(oChat);
  eActions.append(eArchive, ePin, conversationMenuButton(oChat, eRow, main));
  eRow.append(main, eActions);
  return eRow;
}
function confirmHideProject(sFolder) {
  const eHide = button('Hide project', async () => {
    eHide.disabled = true;
    try {
      if (sProject === sFolder) await autosave();
      await api('hide-project', { project: sFolder });
      await index();
      if (sProject === sFolder) await reset(oState.projects[0] ?? '', false);
      closeDialog();
      notice('Project hidden and conversations archived.');
    } finally { eHide.disabled = false; }
  });
  dialog(`Hide ${projectName(sFolder)}?`, element('p',
    'This archives every conversation in this project. To bring it back, add its folder via Choose project… and send a message in a new conversation.'), eHide);
}
function renderIndex() {
  let aChats = oState.chats.filter(o => !o.archived && !oState.hiddenProjects.includes(o.project)).sort((a, b) => b.updated - a.updated);
  if (bUnreadOnly) aChats = aChats.filter(o => isUnseenCompleted(o));
  const aPinnedChats = aChats.filter(o => aPins.has(o.id) && matchesSidebarProject(o));
  const sPinnedKey = '__pinned__';
  const ePinnedGroup = element('details');
  ePinnedGroup.open = !closedProjects.has(sPinnedKey);
  const ePinnedSummary = element('summary');
  ePinnedSummary.className = 'projectSummary pinnedProjectSummary';
  ePinnedSummary.title = 'Pinned conversations';
  const ePinnedName = element('span', 'Pinned');
  ePinnedName.className = 'projectName';
  ePinnedSummary.append(ePinnedName);
  ePinnedGroup.ontoggle = () => { if (ePinnedGroup.isConnected) ePinnedGroup.open ? closedProjects.delete(sPinnedKey) : closedProjects.add(sPinnedKey); };
  const ePinnedList = element('div');
  ePinnedList.className = 'projectChats';
  if (aPinnedChats.length) ePinnedList.append(...aPinnedChats.map(chatRow));
  else {
    const eNote = element('p', 'No pinned conversations');
    eNote.className = 'empty';
    ePinnedList.append(eNote);
  }
  ePinnedGroup.append(ePinnedSummary, ePinnedList);
  const aProjectGroups = oState.projects.filter(s => matchesSidebarProject({ project: s })).map(s => {
    const group = element('details');
    group.open = !closedProjects.has(s);
    const title = element('summary');
    title.className = 'projectSummary';
    title.title = s;
    const name = element('span', projectName(s));
    name.className = 'projectName';
    const add = button('+', () => reset(s));
    add.className = 'projectNew';
    add.title = `New conversation in ${projectName(s)}`;
    add.setAttribute('aria-label', `New conversation in ${projectName(s)}`);
    add.addEventListener('click', oEvent => { oEvent.preventDefault(); oEvent.stopPropagation(); });
    title.append(name, add);
    group.ontoggle = () => { if (group.isConnected) group.open ? closedProjects.delete(s) : closedProjects.add(s); };
    const list = element('div');
    list.className = 'projectChats';
    list.append(...aChats.filter(c => c.project === s).map(chatRow),
      ...(oState.drafts ?? []).filter(d => d.project === s && !d.waiting).map(draftButton),
      button('Hide project…', () => confirmHideProject(s)));
    group.append(title, list);
    return group;
  });
  byId('projects').replaceChildren(ePinnedGroup, ...aProjectGroups);
  if (!oState.projects.length) byId('projects').append(Object.assign(
    element('p', 'No visible projects. Use Choose project… to start a conversation.'), { className: 'empty' }));
  renderUnreadFilter();
  renderSearchProject();
  refreshCleanup?.();
  mailbox(mailboxFolder);
  renderScheduleButton();
  byId('updateDot').hidden = !(oState.update && oState.update.upToDate === false);
  const eProjectPath = byId('projectPath');
  eProjectPath.textContent = sProject ? projectName(sProject) : 'Choose project…';
  byId('project').title = sProject ? `Project: ${sProject} (click to change)` : 'Choose project…';
  byId('settings').setAttribute('aria-current', String(bSettings));
  renderPicker();
  if (!bSettings) setCrumb([projectName(sProject), oState.chats.find(o => o.id === sId)?.title || 'New conversation'].filter(Boolean).join('  /  '));
}
function setCrumb(sText) {
  const eCrumb = byId('crumb');
  eCrumb.textContent = eCrumb.title = sText;
}
let iStateRequest = 0;
let iRenderedState = 0;
function syncPreferences(saved) {
  const next = { ...saved, ...Object.fromEntries([...pendingPreferences].map(([key, change]) => [key, change.value])) };
  const pickerChanged = JSON.stringify(next.picker) !== JSON.stringify(preferences.picker);
  const layoutChanged = next.splitView !== preferences.splitView;
  const summariesChanged = (next.reasoningSummaries !== false) !== (preferences.reasoningSummaries !== false);
  preferences = next;
  if (pickerChanged) {
    const picker = structuredClone(preferences.picker ?? {});
    Object.assign(oPicker, { provider: picker.provider, models: picker.models ?? {}, selected: picker.selected ?? {}, effort: picker.effort ?? {} });
    restoreSelection(oState.chats.find(chat => chat.id === sId)?.selection);
  }
  aPins.clear();
  for (const id of preferences.pins ?? []) aPins.add(id);
  bUnreadOnly = preferences.unreadOnly === true;
  setMenuCollapsed(!archiveCleanup && preferences.menuCollapsed === true);
  const themeControl = byId('appearanceTheme');
  if (themeControl) themeControl.value = preferences.theme || 'dark';
  const centerControl = byId('appearanceCenter');
  if (centerControl) centerControl.checked = preferences.center === true;
  const splitControl = byId('appearanceSplit');
  if (splitControl) splitControl.checked = preferences.splitView === true;
  const summariesControl = byId('reasoningSummaries');
  if (summariesControl) summariesControl.checked = preferences.reasoningSummaries !== false;
  if (summariesChanged) refreshReasoningDisplay();
  byId('canvas').classList.toggle('centerFocus', preferences.center === true);
  syncRailWidths();
  theme();
  if (layoutChanged) {
    layout();
    if (usesConversationPanels()) renderConversationPanels();
    else if (oDetail && !bThreadRendered) renderThreadFromDetail();
  }
}
async function index() {
  const iRequest = ++iStateRequest;
  let state = await api('state');
  if (state.hiddenModels && legacyHiddenModels) {
    if (await importModelVisibility(state)) state = await api('state');
    // Only discard a legacy entry after the server confirms it has a preference.
    if (iRequest >= iRenderedState) {
      legacyHiddenModels = Object.fromEntries(Object.entries(legacyHiddenModels)
        .filter(([id]) => !Object.hasOwn(state.hiddenModels, id)));
      if (!Object.keys(legacyHiddenModels).length) legacyHiddenModels = null;
      if (!legacyHiddenModels) {
        if (legacyPreferences.picker?.hidden) delete legacyPreferences.picker.hidden;
        if (!legacyPreferences.picker) { try { localStorage.removeItem('thinloop.picker'); } catch {} }
      }
    }
  }
  if (state.preferences && Object.keys(legacyPreferences).length) {
    preferencesImport ??= api('preferences', { mode: 'import', preferences: legacyPreferences }).then(() => {
      for (const key of Object.keys(legacyPreferences)) {
        // Leave legacy hidden-model migration to the model visibility endpoint.
        if (key === 'picker' && legacyHiddenModels) continue;
        try { localStorage.removeItem(`thinloop.${key}`); } catch { /* Already saved on the host. */ }
      }
      for (const key of Object.keys(legacyPreferences)) delete legacyPreferences[key];
      return true;
    }).catch(() => false).finally(() => { preferencesImport = null; });
    if (await preferencesImport) state = await api('state');
  }
  if (iRequest < iRenderedState) return;
  iRenderedState = iRequest;
  const bUpdateChanged = oState.installedVersion !== state.installedVersion || oState.updateChannel !== state.updateChannel ||
    oState.update?.latest !== state.update?.latest || oState.update?.upToDate !== state.update?.upToDate;
  oState = state;
  if (state.preferences) syncPreferences(state.preferences);
  syncModelVisibility();
  if (bSettings && bUpdateChanged && !bInstallingUpdate) renderUpdateCard();
  if (sId && !oState.chats.some(o => o.id === sId)) await reset(sProject, false);
  if (!bSeenInitialized) {
    for (const oRow of oState.chats) {
      if (oRow.status === 'Completed') oSeenCompleted[oRow.id] = Number(oRow.updated || Date.now());
    }
    bSeenInitialized = true;
    saveSeenCompleted();
  } else if (sId) {
    const oCurrent = oState.chats.find(o => o.id === sId);
    if (markChatSeen(oCurrent)) saveSeenCompleted();
  }
  byId('settings').disabled = false;
  const eSearchBtn = byId('searchConversations');
  if (eSearchBtn) eSearchBtn.disabled = false;
  byId('shutdown').hidden = !canManageServer();
  sProject ||= oState.projects[0] ?? '';
  renderIndex();
  queueSearch(false, false);
  byId('project').disabled = false;
  showConnections();
  checkSelectedProvider();
}
function layout() {
  const stop = byId('stopTurn');
  stop.hidden = !oDetail?.busy || oDetail.id !== sId;
  stop.disabled = oDetail?.status === 'Stopping';
  stop.textContent = stop.disabled ? 'Stopping…' : '■ Stop';
  const eRollback = byId('rollbackTurn');
  if (eRollback) {
    eRollback.hidden = !(oDetail && oDetail.id === sId && !oDetail.busy && oDetail.canRollback);
    eRollback.disabled = false;
  }
  byId('canvas').hidden = bSettings || !byId('diffView').hidden;
  byId('settingsView').hidden = !bSettings;
  byId('back').hidden = !bSettings;
  if (bSettings) setCrumb('Settings');
  const bSplit = isSplitView() && Boolean(sId);
  const mobileConversation = oNarrow.matches && Boolean(sId);
  layoutMobileTabs();
  byId('meter').hidden = mobileConversation && mobileTab !== mobileComposeTabId;
  byId('welcome').hidden = Boolean(sId);
  byId('thread').hidden = bSplit || mobileConversation || (!sId && !byId('thread').childElementCount);
  if (!mobileConversation) byId('splitLeft').hidden = !bSplit;
  byId('splitRight').hidden = !(bSplit || (mobileConversation && ['mobileTotalsTab', 'mobileWorkTab'].includes(mobileTab)));
  byId('splitResponseSection').hidden = mobileConversation;
  byId('canvas').classList.toggle('mobileConversation', mobileConversation);
  if (!oDetail?.busy) byId('activity').hidden = true;
  byId('canvas').classList.toggle('active', Boolean(sId));
  byId('canvas').classList.toggle('splitView', bSplit);
  byId('task').enterKeyHint = usesMobileComposer() ? 'enter' : 'send';
  byId('task').placeholder = !sProject ? 'Choose a project folder to start…' :
    draftKey ? 'Edit draft · Ctrl+Enter to queue a follow-up prompt…' :
    oDetail?.status === 'Waiting for credits' ? 'Waiting for credits · Ctrl+Enter to queue next prompt…' :
    oDetail?.busy ? 'Steer this turn, or Ctrl+Enter to queue…' : 'Ask anything about your workspace…';
  renderQueue();
}
// ---- Queued prompts: a compact outbox above the composer input ----
function activeDraftRecord() {
  return draftKey ? (oState.drafts ?? []).find(o => o.key === draftKey) ?? null : null;
}
function renderQueue() {
  const eBox = byId('queueBox');
  const oActiveDraft = activeDraftRecord();
  const aSteer = oDetail?.steerPreview ?? [];
  const aQueue = oActiveDraft?.queuePreview?.length ? oActiveDraft.queuePreview : (oDetail?.queuePreview ?? []);
  const bDraftQueue = Boolean(oActiveDraft?.queuePreview?.length);
  eBox.hidden = !aSteer.length && !aQueue.length;
  if (eBox.hidden) return;
  const aChildren = [];
  if (aSteer.length) {
    const steerLabel = element('span', 'STEERING NEXT STEP');
    steerLabel.className = 'eyebrow';
    steerLabel.setAttribute('aria-hidden', 'true');
    aChildren.push(steerLabel, ...aSteer.map((sText, i) => {
      const row = element('div');
      row.className = 'queueRow';
      const item = element('span', `${i + 1}. ${sText}`);
      item.className = 'queueText';
      row.append(item);
      return row;
    }));
  }
  if (aQueue.length) {
    const label = element('span', bDraftQueue ? 'QUEUED AFTER DRAFT' : 'QUEUED');
    label.className = 'eyebrow';
    label.setAttribute('aria-hidden', 'true');
    aChildren.push(label, ...aQueue.map((o, i) => {
      const row = element('div');
      row.className = 'queueRow';
      const edit = button(`${i + 1}. ${o.text}`, async () => {
        if (!bDraftQueue && byId('task').value.trim()) throw new Error('The composer already holds a message. Send or clear it first.');
        const oDrop = bDraftQueue ? { draftKey, queueId: o.id } : { queueId: o.id };
        const removed = await api('queue-drop', oDrop);
        if (bDraftQueue) {
          await index();
          renderQueue();
          const eEdit = element('textarea');
          eEdit.rows = 4; eEdit.value = removed.prompt;
          dialog('Edit queued prompt', eEdit, button('Re-queue', async () => {
            await queueOnDraft(draftKey, eEdit.value, removed.images, removed.files);
            closeDialog();
            notice('Queued prompt updated.');
          }));
          eEdit.focus();
          return;
        }
        byId('task').value = removed.prompt;
        rememberChatInput();
        restoreAttachments(removed.images, removed.files);
        await detail();
        focusComposer();
        notice('Queued prompt is back in the composer.');
      });
      edit.type = 'button';
      edit.className = 'queueText';
      edit.title = bDraftQueue ? 'Edit this queued follow-up prompt' : 'Pull this queued prompt back into the composer';
      edit.setAttribute('aria-label', `Edit queued prompt ${i + 1}`);
      const cancel = button('×', async () => {
        await api('queue-drop', bDraftQueue ? { draftKey, queueId: o.id } : { queueId: o.id });
        if (bDraftQueue) { await index(); renderQueue(); }
        else await detail();
        notice('Queued prompt cancelled.');
      });
      cancel.type = 'button';
      cancel.className = 'mailAction';
      cancel.title = 'Cancel this queued prompt';
      cancel.setAttribute('aria-label', `Cancel queued prompt ${i + 1}`);
      row.append(edit, cancel);
      return row;
    }));
  }
  eBox.replaceChildren(...aChildren);
}
async function reset(sNew = sProject, save = true) {
  closeConversationMenu();
  if (save) await autosave();
  showMobileChat();
  closeDiff(); byId('setup').checked = false;
  draftKey = ''; draftRunAt = null; draftAfterConversationId = null; renderScheduleButton(); byId('babysit').checked = false;
  if (sProject !== sNew) byId('terminal').hidden = true;
  cancelStreamRender(); bThreadRendered = false; sId = ''; oDetail = null; iSplitSelected = -1; iSplitFollowEnd = -1; aExpandedShellSteps.clear(); sProject = sNew; sFile = ''; sFolder = '';
  byId('meter').textContent = ''; byId('thread').replaceChildren();
  byId('canvas').scrollTop = 0;
  byId('task').value = '';
  clearAttachments(); closePicker();
  closeDialog(); closeSettings(); layout(); renderIndex(); byId('task').focus();
  if (!byId('panel').hidden) return showPanel(sTab);
}
// ---- Markdown rendering for assistant replies ----
const oInlinePattern = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\n]+?)\*|~~([^~\n]+?)~~|_([^_\n]+?)_/g;
function inlineMarkdown(eParent, sText) {
  if (!sText) return;
  const oRe = new RegExp(oInlinePattern.source, 'g');
  let iLast = 0;
  let oMatch;
  while ((oMatch = oRe.exec(sText)) !== null) {
    if (oMatch.index > iLast) eParent.append(document.createTextNode(sText.slice(iLast, oMatch.index)));
    if (oMatch[1] !== undefined) {
      eParent.append(element('code', oMatch[1]));
    } else if (oMatch[2] !== undefined) {
      const eLink = element('a', oMatch[2]);
      eLink.href = oMatch[3]; eLink.target = '_blank'; eLink.rel = 'noopener noreferrer';
      eParent.append(eLink);
    } else if (oMatch[4] !== undefined || oMatch[5] !== undefined) {
      const e = element('strong');
      inlineMarkdown(e, oMatch[4] ?? oMatch[5]);
      eParent.append(e);
    } else if (oMatch[6] !== undefined || oMatch[8] !== undefined) {
      const e = element('em');
      inlineMarkdown(e, oMatch[6] ?? oMatch[8]);
      eParent.append(e);
    } else if (oMatch[7] !== undefined) {
      const e = element('del');
      inlineMarkdown(e, oMatch[7]);
      eParent.append(e);
    }
    iLast = oRe.lastIndex;
  }
  if (iLast < sText.length) eParent.append(document.createTextNode(sText.slice(iLast)));
}
function splitTableRow(sRow) {
  return sRow.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(s => s.trim());
}
function isTableDivider(sRow) {
  if (!sRow.includes('-') || !sRow.includes('|')) return false;
  const aCells = splitTableRow(sRow);
  return aCells.some(s => s) && aCells.every(s => !s || /^:?-{2,}:?$/.test(s));
}
// Build message body entirely from DOM nodes (textContent only), so model output
// can never inject markup. Re-running on each stream chunk keeps live updates safe.
function markdownBlocks(sSource) {
  const aLines = sSource.replace(/\r\n?/g, '\n').split('\n');
  const aNodes = [];
  let i = 0;
  while (i < aLines.length) {
    const sLine = aLines[i];
    if (!sLine.trim()) { i++; continue; }
    const oFence = /^\s*(```+|~~~+)\s*(\S*)\s*$/.exec(sLine);
    if (oFence) {
      const aCode = [];
      let j = i + 1;
      while (j < aLines.length && !aLines[j].trim().startsWith(oFence[1][0].repeat(3))) { aCode.push(aLines[j]); j++; }
      const ePre = element('pre');
      ePre.className = 'code';
      if (oFence[2] && oFence[2] !== oFence[1][0].repeat(3)) ePre.dataset.lang = oFence[2];
      ePre.textContent = aCode.join('\n');
      aNodes.push(ePre);
      i = Math.min(j + 1, aLines.length);
      continue;
    }
    const oHeading = /^(#{1,6})\s+(.*)$/.exec(sLine);
    if (oHeading) {
      const eHeading = element(`h${oHeading[1].length}`);
      inlineMarkdown(eHeading, oHeading[2].trim());
      aNodes.push(eHeading);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(sLine)) { aNodes.push(element('hr')); i++; continue; }
    if (/^\s*>/.test(sLine)) {
      const aQuote = [];
      while (i < aLines.length && /^\s*>/.test(aLines[i])) { aQuote.push(aLines[i].replace(/^\s*>\s?/, '')); i++; }
      const eQuote = element('blockquote');
      eQuote.append(...markdownBlocks(aQuote.join('\n')));
      aNodes.push(eQuote);
      continue;
    }
    if (sLine.includes('|') && i + 1 < aLines.length && isTableDivider(aLines[i + 1])) {
      const aHeaders = splitTableRow(sLine);
      const aBody = [];
      let j = i + 2;
      while (j < aLines.length && aLines[j].includes('|') && aLines[j].trim()) { aBody.push(splitTableRow(aLines[j])); j++; }
      const eTable = element('table');
      const eHeadRow = element('tr');
      for (const sHeader of aHeaders) { const eTh = element('th'); inlineMarkdown(eTh, sHeader); eHeadRow.append(eTh); }
      const eHead = element('thead');
      eHead.append(eHeadRow);
      eTable.append(eHead);
      const eBody = element('tbody');
      for (const aCells of aBody) {
        const eRow = element('tr');
        for (let k = 0; k < aHeaders.length; k++) { const eTd = element('td'); inlineMarkdown(eTd, aCells[k] ?? ''); eRow.append(eTd); }
        eBody.append(eRow);
      }
      eTable.append(eBody);
      aNodes.push(eTable);
      i = j;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(sLine)) {
      const eList = element(/^\s*\d+[.)]\s+/.test(sLine) ? 'ol' : 'ul');
      while (i < aLines.length && /^\s*([-*+]|\d+[.)])\s+/.test(aLines[i])) {
        const eItem = element('li');
        inlineMarkdown(eItem, aLines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
        i++;
        while (i < aLines.length && aLines[i].trim() &&
            !/^\s*([-*+]|\d+[.)])\s|^\s*(#{1,6}\s|>|```|~~~)/.test(aLines[i])) {
          inlineMarkdown(eItem, ` ${aLines[i].trim()}`);
          i++;
        }
        eList.append(eItem);
      }
      aNodes.push(eList);
      continue;
    }
    const aPara = [sLine.trim()];
    i++;
    while (i < aLines.length && aLines[i].trim() &&
        !/^\s*(#{1,6}\s|>|```|~~~)|\s*([-*+]|\d+[.)])\s|^\s*([-*_])(\s*\3){2,}\s*$/.test(aLines[i])) {
      aPara.push(aLines[i].trim());
      i++;
    }
    const ePara = element('p');
    inlineMarkdown(ePara, aPara.join(' '));
    aNodes.push(ePara);
  }
  return aNodes;
}
function scrollThread(eCanvas, eThread) {
  eCanvas.scrollTop = eCanvas.scrollHeight;
  eThread.scrollTop = eThread.scrollHeight;
}
function refreshReasoningDisplay() {
  if (oDetail?.busy) {
    const summary = byId('activitySummary');
    summary.replaceChildren();
    summary.hidden = true;
    showActivity('user');
    oDetail.live.forEach(event => showActivity(event.type, event.text));
  }
  if (usesConversationPanels()) renderConversationPanels();
}
function showActivity(type, text = '') {
  if (type === 'summary' && preferences.reasoningSummaries === false) return;
  const labels = { user: 'Waiting for model', summary: 'Model summary', command: 'Running shell command', result: 'Waiting for model', text: 'Writing reply' };
  const label = type === 'recovery' ? text : labels[type];
  if (!label) return;
  const summary = byId('activitySummary');
  if (type === 'summary') {
    if (!text) return;
    summary.append(document.createTextNode(text));
  } else if (summary.firstChild) {
    summary.replaceChildren();
  }
  const bHasSummary = Boolean(summary.textContent.trim());
  summary.hidden = !bHasSummary;
  if (type === 'summary' && !bHasSummary) return;
  if (byId('activityLabel').textContent !== label) byId('activityLabel').textContent = label;
  byId('activity').hidden = false;
}
function formatShellResultError(sText) {
  let oResult;
  try { oResult = JSON.parse(sText); } catch { return ''; }
  if (!oResult) return '';
  const sStatus = oResult.timedOut ? 'Shell command timed out.' : oResult.stopped ? 'Shell command cancelled.' :
    oResult.signal ? `Shell terminated by ${oResult.signal}.` : '';
  const sTermination = oResult.terminationFailed ? 'Shell process termination could not be confirmed.' : '';
  if (sStatus || sTermination) return [sStatus, sTermination, oResult.error || oResult.stderr].filter(Boolean).join('\n');
  return oResult.error || (oResult.exitCode ? oResult.stderr || `Shell exited with code ${oResult.exitCode}.` : '');
}
function updateShellGroupSummary(eGroup) {
  const iCount = Number(eGroup.dataset.commands || 0);
  const iIssues = Number(eGroup.dataset.issues || 0);
  const sBase = iCount === 1 ? '1 shell command' : `${iCount} shell commands`;
  eGroup.firstElementChild.textContent = iIssues > 0
    ? `${sBase} · ${iIssues} ${iIssues === 1 ? 'non-zero exit' : 'non-zero exits'}`
    : sBase;
}
function ensureShellGroup(eThread) {
  let eGroup = eThread.lastElementChild;
  if (!eGroup?.matches('details.shellGroup')) {
    eGroup = element('details');
    eGroup.className = 'shellGroup';
    eGroup.dataset.commands = '0';
    eGroup.dataset.issues = '0';
    eGroup.append(element('summary'));
    eThread.append(eGroup);
  }
  return eGroup;
}
function displayCommand(eThread, sCommand) {
  const eGroup = ensureShellGroup(eThread);
  const ePre = element('pre', sCommand);
  ePre.className = 'shellCmd';
  eGroup.append(ePre);
  eGroup.dataset.commands = String(Number(eGroup.dataset.commands || 0) + 1);
  updateShellGroupSummary(eGroup);
}
function displayShellIssue(eThread, sError) {
  const eGroup = ensureShellGroup(eThread);
  const eOut = element('pre', sError);
  eOut.className = 'shellIssue';
  eGroup.append(eOut);
  eGroup.dataset.issues = String(Number(eGroup.dataset.issues || 0) + 1);
  updateShellGroupSummary(eGroup);
}
function display(sType, sText, bContinue = false, oImages = null, selection = null, bAutoScroll = true) {
  const eThread = byId('thread');
  const eCanvas = byId('canvas');
  // Model shell activity stays in the conversation thread; the terminal
  // panel is the user's own PowerShell session and stays clean.
  if (sType === 'result') {
    const sIssue = formatShellResultError(sText);
    if (!sIssue) return;
    const bScrollIssue = bAutoScroll && [eCanvas, eThread].every(e => e.scrollHeight - e.scrollTop - e.clientHeight < 90);
    displayShellIssue(eThread, sIssue);
    if (bScrollIssue) scrollThread(eCanvas, eThread);
    return;
  }
  if (sType === 'summary' || sType === 'recovery') return;
  if (sType === 'user' && !sText.trim() && !(oImages ?? []).length) return;
  const eLast = eThread.lastElementChild;
  const bScroll = bAutoScroll && [eCanvas, eThread].every(e => e.scrollHeight - e.scrollTop - e.clientHeight < 90);
  if (sType === 'command') {
    displayCommand(eThread, sText);
  } else if (bContinue && eLast?.dataset.type === sType && sType === 'text') {
    eLast.dataset.raw = (eLast.dataset.raw || '') + sText;
    renderMarkdown(eLast.lastElementChild, eLast.dataset.raw);
  } else {
    const eArticle = element('article');
    eArticle.dataset.type = sType;
    if (sType === 'user' && selection) {
      const sProvider = providerLabel(selection.provider);
      eArticle.title = `Provider: ${sProvider} · Model: ${selection.model || 'Default'} · Reasoning: ${selection.effort || 'default'}`;
      eArticle.tabIndex = 0;
    }
    const eContent = element('div');
    if (sType === 'user' && oImages?.length) {
      const eStrip = element('div');
      eStrip.className = 'sentImages';
      for (const oImage of oImages) {
        eStrip.append(promptImage(oImage));
      }
      eArticle.append(eStrip);
      if (!sText.trim()) { eThread.append(eArticle); if (bScroll) scrollThread(eCanvas, eThread); return; }
    }
    eContent.className = 'message';
    if (sType === 'text') {
      eContent.classList.add('markdown');
      eArticle.dataset.raw = sText;
      renderMarkdown(eContent, sText);
    } else eContent.textContent = sText;
    eArticle.append(element('strong', { user: 'YOU', text: 'THINLOOP', error: 'ERROR' }[sType]), eContent);
    eThread.append(eArticle);
  }
  if (bScroll) {
    eCanvas.scrollTop = eCanvas.scrollHeight;
    eThread.scrollTop = eThread.scrollHeight;
  }
}
function renderMarkdown(eTarget, sSource) {
  eTarget.replaceChildren(...markdownBlocks(sSource));
}
// ---- Optional 2-column split conversation view ----
function isContextBootstrap(oMessage, iIndex) {
  return iIndex === 1 && oMessage.role === 'user' &&
    /^(Skills:\n|Installed CLI notes:\n|[A-Z]:\\[^\n]+\.md\n)/i.test(oMessage.content ?? '');
}
function cleanPromptText(sText) {
  const sRaw = String(sText ?? '');
  // Legacy transcripts may have an expanded SKILL.md frontmatter block appended after the typed prompt.
  const oSkillBlock = /\r?\n\r?\n---[ \t]*\r?\nname:[ \t]*[a-z0-9-]+\r?\ndescription:/i.exec(sRaw);
  return oSkillBlock ? sRaw.slice(0, oSkillBlock.index).trimEnd() : sRaw;
}
function formatShortTime(iMs) {
  if (!Number.isFinite(iMs)) return '';
  const oDate = new Date(iMs);
  if (!Number.isFinite(+oDate)) return '';
  const bToday = oDate.toDateString() === new Date().toDateString();
  return bToday
    ? oDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : oDate.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function formatCount(iValue) {
  if (!Number.isFinite(iValue)) return '—';
  return iValue.toLocaleString();
}
function formatCompactCount(iValue) {
  if (!Number.isFinite(iValue)) return '—';
  if (iValue < 1000) return String(Math.round(iValue));
  if (iValue < 1e6) return `${(iValue / 1e3).toFixed(iValue < 10000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(iValue / 1e6).toFixed(iValue < 10e6 ? 1 : 0).replace(/\.0$/, '')}M`;
}
function formatDuration(iMs) {
  if (!Number.isFinite(iMs) || iMs < 0) return '—';
  const iTotalSec = Math.round(iMs / 1000);
  if (iTotalSec < 1) return `${Math.max(0, Math.round(iMs))}ms`;
  const iHours = Math.floor(iTotalSec / 3600);
  const iMins = Math.floor((iTotalSec % 3600) / 60);
  const iSecs = iTotalSec % 60;
  if (iHours > 0) return `${iHours}h ${iMins}m`;
  if (iMins > 0) return `${iMins}m ${iSecs}s`;
  return `${iSecs}s`;
}
function computeTimeRanMs(oDet) {
  if (!oDet) return null;
  let iTotal = 0;
  let bAny = false;
  for (const oTurn of oDet.turns ?? []) {
    if (Number.isFinite(oTurn?.elapsedMs) && oTurn.elapsedMs >= 0) {
      iTotal += oTurn.elapsedMs;
      bAny = true;
    } else if (Number.isFinite(oTurn?.startedAt) && Number.isFinite(oTurn?.finishedAt) && oTurn.finishedAt >= oTurn.startedAt) {
      iTotal += oTurn.finishedAt - oTurn.startedAt;
      bAny = true;
    }
  }
  if (oDet.busy && Number.isFinite(oDet.currentTurn?.startedAt)) {
    iTotal += Math.max(0, Date.now() - oDet.currentTurn.startedAt);
    bAny = true;
  }
  if (!bAny && Number.isFinite(oDet.meter?.elapsedMs) && oDet.meter.elapsedMs >= 0) {
    iTotal = oDet.meter.elapsedMs;
    bAny = true;
  }
  return bAny ? iTotal : null;
}
function providerSvg(sProviderId) {
  const sNs = 'http://www.w3.org/2000/svg';
  const eSvg = document.createElementNS(sNs, 'svg');
  eSvg.setAttribute('viewBox', '0 0 16 16');
  eSvg.setAttribute('fill', 'none');
  eSvg.setAttribute('stroke', 'currentColor');
  eSvg.setAttribute('stroke-width', '1.4');
  eSvg.setAttribute('stroke-linecap', 'round');
  eSvg.setAttribute('stroke-linejoin', 'round');
  const add = (sTag, oAttrs) => {
    const e = document.createElementNS(sNs, sTag);
    for (const [k, v] of Object.entries(oAttrs)) e.setAttribute(k, v);
    eSvg.append(e);
  };
  if (sProviderId === 'copilot') {
    // Stylized GitHub/Copilot visor icon
    add('rect', { x: '2', y: '4.5', width: '12', height: '7', rx: '3.2' });
    add('circle', { cx: '5.8', cy: '8', r: '1.1', fill: 'currentColor', stroke: 'none' });
    add('circle', { cx: '10.2', cy: '8', r: '1.1', fill: 'currentColor', stroke: 'none' });
    add('path', { d: 'M5 4.5C5.6 3 6.7 2.5 8 2.5s2.4.5 3 2' });
  } else if (sProviderId === 'openai-responses' || sProviderId === 'compatible') {
    // Stylized OpenAI/Codex hexagonal knot
    add('polygon', { points: '8,1.8 13.4,4.9 13.4,11.1 8,14.2 2.6,11.1 2.6,4.9' });
    add('circle', { cx: '8', cy: '8', r: '2.2' });
  } else if (sProviderId === 'opencode-go') {
    // Stylized OpenCode Go terminal/chevron
    add('rect', { x: '2', y: '2.5', width: '12', height: '11', rx: '2.2' });
    add('path', { d: 'M5 6.2L7.3 8 5 9.8M8.5 9.8h2.6' });
  } else {
    // Generic model spark
    add('path', { d: 'M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4' });
  }
  return eSvg;
}
function providerLabel(sProviderId) {
  if (!sProviderId) return 'Model';
  return oState.providers?.find(p => p.id === sProviderId)?.label ?? sProviderId;
}
function buildSplitExchanges(oData) {
  const aExchanges = [];
  const aTurns = oData.turns ?? [];
  const oByIndex = new Map();
  for (const oTurn of aTurns) {
    if (Number.isFinite(oTurn.userIndex)) oByIndex.set(oTurn.userIndex, oTurn);
  }
  let iFallbackTurn = 0;
  let oCurrent = null;
  const aMessages = oData.messages ?? [];
  for (let i = 0; i < aMessages.length; i++) {
    const oMsg = aMessages[i];
    if (oMsg.role === 'system' || isContextBootstrap(oMsg, i)) continue;
    if (oMsg.role === 'user') {
      const bIsSteer = Boolean(oCurrent && (oMsg.steer || (oByIndex.size > 0 && !oByIndex.has(i))));
      if (bIsSteer) {
        const iSteerIdx = oCurrent.steers.length;
        const oSteerMeta = oCurrent.turnSteers?.[iSteerIdx] ?? null;
        const sSteerPrompt = oSteerMeta?.prompt ?? cleanPromptText(oMsg.content ?? '');
        oCurrent.steers.push({
          prompt: sSteerPrompt,
          startedAt: oSteerMeta?.startedAt ?? null,
          images: oMsg.images ?? oSteerMeta?.images ?? []
        });
        oCurrent.work.push({ kind: 'steer', label: 'Steer', text: sSteerPrompt });
        continue;
      }
      const oMeta = oByIndex.get(i) ?? (!oByIndex.size ? aTurns[iFallbackTurn] : null) ?? null;
      iFallbackTurn++;
      oCurrent = {
        index: aExchanges.length,
        userIndex: i,
        prompt: oMeta?.prompt ?? cleanPromptText(oMsg.content ?? ''),
        fullPrompt: oMsg.content ?? '',
        images: oMsg.images ?? [],
        startedAt: oMeta?.startedAt ?? null,
        finishedAt: oMeta?.finishedAt ?? null,
        provider: oMeta?.provider ?? oMsg.selection?.provider ?? null,
        model: oMeta?.model ?? oMsg.selection?.model ?? null,
        effort: oMeta?.effort || oMsg.selection?.effort || '',
        shell: Boolean(oMeta?.shell),
        summary: oMeta?.summary ?? '',
        summaries: Array.isArray(oMeta?.summaries) ? oMeta.summaries : [],
        turnSteers: Array.isArray(oMeta?.steers) ? oMeta.steers : [],
        steers: [],
        shellCount: 0,
        summaryCursor: 0,
        work: [],
        response: '',
        live: false
      };
      if (!oCurrent.summaries.length && oCurrent.summary) {
        oCurrent.work.push({ kind: 'reasoning', label: 'Reasoning', text: oCurrent.summary });
      }
      aExchanges.push(oCurrent);
    } else if (oMsg.role === 'assistant') {
      if (!oCurrent) continue;
      const flushSummariesUpTo = iCount => {
        while (oCurrent.summaryCursor < oCurrent.summaries.length &&
            (oCurrent.summaries[oCurrent.summaryCursor]?.beforeShell ?? 0) <= iCount) {
          const sTxt = oCurrent.summaries[oCurrent.summaryCursor++]?.text ?? '';
          if (sTxt.trim()) oCurrent.work.push({ kind: 'reasoning', label: 'Reasoning', text: sTxt.trim() });
        }
      };
      if (oMsg.tool_calls?.length) {
        flushSummariesUpTo(oCurrent.shellCount);
        if (oCurrent.response) {
          oCurrent.work.push({ kind: 'status', label: 'Progress', text: oCurrent.response });
          oCurrent.response = '';
        }
        if (oMsg.content) oCurrent.work.push({ kind: 'status', label: 'Progress', text: oMsg.content });
        for (const oCall of oMsg.tool_calls) {
          flushSummariesUpTo(oCurrent.shellCount);
          let sCmd = oCall.function?.arguments ?? '';
          try { sCmd = JSON.parse(sCmd).command ?? sCmd; } catch { /* keep raw */ }
          oCurrent.work.push({ kind: 'command', label: 'Shell', text: sCmd });
          oCurrent.shellCount++;
        }
      } else if (oMsg.content) {
        flushSummariesUpTo(Infinity);
        oCurrent.response = oCurrent.response ? `${oCurrent.response}\n\n${oMsg.content}` : oMsg.content;
      }
    } else if (oMsg.role === 'tool' && oCurrent && oMsg.content) {
      const sErr = formatShellResultError(oMsg.content);
      if (sErr) {
        const oCmdStep = oCurrent.work.findLast(o => o.kind === 'command' && !o.issue);
        if (oCmdStep) oCmdStep.issue = sErr;
        else oCurrent.work.push({ kind: 'command', label: 'Shell', text: '', issue: sErr });
      }
    }
    if (oMsg.turnError && oCurrent) {
      oCurrent.work.push({ kind: 'error', label: 'Error', text: oMsg.turnError });
    }
  }
  // Fold in active live stream events when a turn is in progress.
  if (oData.live?.length) {
    const oCurMeta = oData.currentTurn ?? null;
    let bSeenLiveUser = false;
    for (const oEv of oData.live) {
      if (oEv.type === 'user') {
        const bIsSteer = Boolean(oEv.steer || (bSeenLiveUser && oCurrent));
        if (bIsSteer && oCurrent) {
          const sSteerPrompt = oEv.prompt ?? oEv.text ?? '';
          oCurrent.steers.push({
            prompt: sSteerPrompt,
            startedAt: oEv.startedAt ?? null,
            images: oEv.images ?? []
          });
          oCurrent.work.push({ kind: 'steer', label: 'Steer', text: sSteerPrompt });
          continue;
        }
        bSeenLiveUser = true;
        oCurrent = {
          index: aExchanges.length,
          userIndex: oCurMeta?.userIndex ?? aMessages.length,
          prompt: oCurMeta?.prompt ?? oEv.prompt ?? cleanPromptText(oEv.text ?? ''),
          fullPrompt: oEv.text ?? '',
          images: oEv.images ?? [],
          startedAt: oCurMeta?.startedAt ?? Date.now(),
          finishedAt: null,
          provider: oCurMeta?.provider ?? null,
          model: oCurMeta?.model ?? null,
          effort: oCurMeta?.effort ?? '',
          shell: Boolean(oCurMeta?.shell),
          summary: '',
          steers: [],
          work: [],
          response: '',
          live: true
        };
        aExchanges.push(oCurrent);
      } else if (oEv.type === 'recovery') {
        if (!oCurrent) {
          oCurrent = {
            index: aExchanges.length,
            userIndex: oCurMeta?.userIndex ?? aMessages.length,
            prompt: oCurMeta?.prompt ?? 'Resuming turn…',
            fullPrompt: oCurMeta?.prompt ?? '',
            images: [],
            startedAt: oCurMeta?.startedAt ?? Date.now(),
            finishedAt: null,
            provider: oCurMeta?.provider ?? null,
            model: oCurMeta?.model ?? null,
            effort: oCurMeta?.effort ?? '',
            shell: Boolean(oCurMeta?.shell),
            summary: '',
            steers: [],
            work: [],
            response: '',
            live: true
          };
          aExchanges.push(oCurrent);
        }
        oCurrent.work.push({ kind: 'status', label: 'Recovery', text: oEv.text });
      } else if (oEv.type === 'summary') {
        if (!oCurrent) continue;
        oCurrent.summary += oEv.text;
        const oLast = oCurrent.work.at(-1);
        if (oLast?.kind === 'reasoning') oLast.text += oEv.text;
        else oCurrent.work.push({ kind: 'reasoning', label: 'Reasoning', text: oEv.text });
      } else if (oEv.type === 'command') {
        if (!oCurrent) continue;
        if (oCurrent.response) {
          oCurrent.work.push({ kind: 'status', label: 'Progress', text: oCurrent.response });
          oCurrent.response = '';
        }
        oCurrent.work.push({ kind: 'command', label: 'Shell', text: oEv.text });
      } else if (oEv.type === 'result') {
        if (!oCurrent) continue;
        const sErr = formatShellResultError(oEv.text);
        if (sErr) {
          const oCmdStep = oCurrent.work.findLast(o => o.kind === 'command' && !o.issue);
          if (oCmdStep) oCmdStep.issue = sErr;
          else oCurrent.work.push({ kind: 'command', label: 'Shell', text: '', issue: sErr });
        }
      } else if (oEv.type === 'text') {
        if (!oCurrent) continue;
        oCurrent.response += oEv.text;
      }
    }
  }
  for (const oEx of aExchanges) {
    while (oEx.summaries && oEx.summaryCursor < oEx.summaries.length) {
      const sTxt = oEx.summaries[oEx.summaryCursor++]?.text ?? '';
      if (sTxt.trim()) oEx.work.push({ kind: 'reasoning', label: 'Reasoning', text: sTxt.trim() });
    }
  }
  return aExchanges;
}
function countShellCalls(oData) {
  let iCount = 0;
  for (const oMsg of oData.messages ?? []) {
    if (oMsg.role === 'assistant' && oMsg.tool_calls?.length) iCount += oMsg.tool_calls.length;
  }
  for (const oEv of oData.live ?? []) {
    if (oEv.type === 'command') iCount++;
  }
  return iCount;
}
function editPromptButton(userIndex) {
  const editable = oDetail?.id === sId && !oDetail.busy && oDetail.editablePrompt;
  if (!editable || editable.userIndex !== userIndex) return null;
  const id = sId;
  const editId = editable.id;
  const edit = button('', async () => {
    const { prompt, attachments } = await api('edit-prompt', { id, editId });
    if (sId !== id) return;
    const draft = element('textarea');
    draft.rows = 7;
    draft.className = 'editPromptInput';
    draft.setAttribute('aria-label', 'Revised prompt');
    draft.value = prompt;
    const resubmit = button('Resubmit prompt', async () => {
      const task = draft.value.trim();
      if (!task) { draft.focus(); return; }
      resubmit.disabled = true;
      try {
        await savingSelection;
        await savingPreferences;
        await api('send', { id, editId, task });
        closeDialog();
        rememberPrompt(task);
        if (sId === id) {
          iSplitSelected = -1;
          iSplitFollowEnd = -1;
          await detail();
        }
      } finally { resubmit.disabled = false; }
    });
    dialog('Edit stopped prompt', element('p', 'Resubmitting replaces this prompt and its partial response. Earlier turns stay in the conversation.'),
      ...(attachments ? [element('p', `${attachments} original attachment${attachments === 1 ? '' : 's'} will be kept.`)] : []),
      draft, resubmit);
    draft.focus();
  });
  edit.type = 'button';
  edit.className = 'iconButton editPrompt';
  edit.title = 'Edit and resubmit prompt';
  edit.setAttribute('aria-label', edit.title);
  edit.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m14 5 5 5M4 20l1-5L16 4a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L9 19z"/></svg>';
  edit.addEventListener('click', event => event.stopPropagation());
  return edit;
}

// Keep the prompt nodes in place while dragging or holding a text selection.
const promptTextSelector = '.splitPromptBody, article[data-type="user"] .message';
let selectingPrompt = false;
let threadRenderDeferred = false;
let splitPromptsDeferred = false;
function hasPromptSelection(root = document) {
  const selection = getSelection();
  if (!selection || selection.isCollapsed) return false;
  return [selection.anchorNode, selection.focusNode].some(node => {
    const text = (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(promptTextSelector);
    return text && root.contains(text);
  });
}
function resumePromptRenders() {
  if (selectingPrompt || hasPromptSelection()) return;
  if (threadRenderDeferred) { threadRenderDeferred = false; if (!usesConversationPanels()) renderThreadFromDetail(); }
  if (splitPromptsDeferred) { splitPromptsDeferred = false; renderConversationPanels(); }
}
document.addEventListener('pointerdown', event => {
  selectingPrompt = Boolean(event.target.closest(promptTextSelector));
});
for (const event of ['pointerup', 'pointercancel']) window.addEventListener(event, () => {
  selectingPrompt = false;
  requestAnimationFrame(resumePromptRenders);
});
document.addEventListener('selectionchange', resumePromptRenders);

function renderPromptCard(eTarget, oExchange, bPrimary, bSelected, onSelect) {
  eTarget.className = `splitCard${bPrimary ? ' splitPrimary' : ''}${bSelected ? ' selected' : ''}`;

  if (oExchange.provider || oExchange.model) {
    eTarget.title = `Provider: ${providerLabel(oExchange.provider)} · Model: ${oExchange.model || 'Default'} · Reasoning: ${oExchange.effort || 'default'}`;
  }
  const eHead = element('div');
  eHead.className = 'splitPromptHead';
  const select = onSelect ?? (() => {
    iSplitSelected = oExchange.index;
    renderConversationPanels();
  });
  const eTag = button(bPrimary ? 'INITIAL PROMPT' : `PROMPT #${oExchange.index + 1}`, () => {
    select();
    if (!onSelect) eTarget.querySelector('[data-prompt-select]')?.focus({ preventScroll: true });
  });
  eTag.dataset.promptSelect = '';
  eTag.setAttribute('aria-pressed', String(bSelected));
  eTag.className = 'splitPromptTag';
  eHead.append(eTag);
  const sTime = formatShortTime(oExchange.startedAt);
  if (sTime) eHead.append(element('time', sTime));
  if (oExchange.provider || oExchange.model) {
    const eModel = element('span');
    eModel.className = 'splitMetaPill';
    eModel.title = `${providerLabel(oExchange.provider)}${oExchange.model ? ` · ${oExchange.model}` : ''}`;
    const eIcon = element('span');
    eIcon.className = 'splitProviderIcon';
    eIcon.setAttribute('aria-hidden', 'true');
    eIcon.append(providerSvg(oExchange.provider));
    eModel.append(eIcon, document.createTextNode(oExchange.model || providerLabel(oExchange.provider)));
    eHead.append(eModel);
  }
  if (oExchange.effort) {
    const eEffort = element('span', `reasoning: ${oExchange.effort}`);
    eEffort.className = 'splitMetaPill';
    eHead.append(eEffort);
  } else if (oExchange.provider || oExchange.model) {
    const eEffort = element('span', 'reasoning: default');
    eEffort.className = 'splitMetaPill';
    eHead.append(eEffort);
  }
  const edit = editPromptButton(oExchange.userIndex);
  if (edit) eHead.append(edit);
  const aChildren = [eHead];
  if (oExchange.images?.length) {
    const eStrip = element('div');
    eStrip.className = 'sentImages';
    for (const oImage of oExchange.images) {
      eStrip.append(promptImage(oImage));
    }
    aChildren.push(eStrip);
  }
  const eBody = element('div', oExchange.prompt || '(empty prompt)');
  eBody.className = 'splitPromptBody';
  aChildren.push(eBody);
  if (oExchange.steers?.length) {
    for (const oSteer of oExchange.steers) {
      const eSteerHead = element('div');
      eSteerHead.className = 'splitSteerHead';
      const eSteerTag = element('span', 'Steer');
      eSteerTag.className = 'splitSteerTag';
      eSteerHead.append(eSteerTag);
      const sSteerTime = formatShortTime(oSteer.startedAt);
      if (sSteerTime) eSteerHead.append(element('time', sSteerTime));
      aChildren.push(eSteerHead);
      if (oSteer.images?.length) {
        const eSteerStrip = element('div');
        eSteerStrip.className = 'sentImages';
        for (const oImage of oSteer.images) {
          eSteerStrip.append(promptImage(oImage));
        }
        aChildren.push(eSteerStrip);
      }
      const eSteerBody = element('div', oSteer.prompt || '(empty steer)');
      eSteerBody.className = 'splitPromptBody';
      aChildren.push(eSteerBody);
    }
  }
  const promptKey = JSON.stringify([sId, oExchange.index]);
  const scrollTop = eTarget.dataset.promptKey === promptKey ? eTarget.scrollTop : 0;
  eTarget.dataset.promptKey = promptKey;
  eTarget.replaceChildren(...aChildren);
  eTarget.scrollTop = scrollTop;
  eTarget.onclick = event => {
    if (!event.target.closest(`button, ${promptTextSelector}`) && !hasPromptSelection(eTarget)) select();
  };
}
function openResponsePopup(oExchange) {
  if (!oExchange) return;
  const sTitle = `Thinloop · Prompt #${oExchange.index + 1} response`;
  const sResponse = oExchange.response || 'No response yet.';
  const oPopup = window.open('', '_blank', 'width=860,height=720,resizable=yes,scrollbars=yes');
  if (!oPopup) {
    const eDialog = byId('responseDialog');
    eDialog.setAttribute('aria-label', sTitle);
    const eBody = byId('responseDialogBody');
    renderMarkdown(eBody, sResponse);
    if (!eDialog.open) eDialog.showModal();
    eBody.scrollTop = 0;
    return;
  }
  const oDoc = oPopup.document;
  const sTheme = document.documentElement.dataset.theme || 'dark';
  oDoc.open();
  oDoc.write(`<!doctype html><html lang="en" data-theme="${escapeHtml(sTheme)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(sTitle)}</title><link rel="stylesheet" href="${location.origin}/style.css"></head><body><main class="popupBody message markdown" tabindex="0" aria-label="Response"></main></body></html>`);
  oDoc.close();
  aResponsePopups.add(oPopup);
  oPopup.addEventListener('beforeunload', () => aResponsePopups.delete(oPopup), { once: true });
  renderMarkdown(oDoc.querySelector('.popupBody'), sResponse);
  oPopup.focus();
}
byId('closeResponseDialog').onclick = () => byId('responseDialog').close();
async function refreshSplitFileStats() {
  if (!usesConversationPanels() || !sId || !sProject || (oNarrow.matches && mobileTab !== 'mobileTotalsTab')) return;
  const iReq = ++iSplitStatsRequest;
  const sTarget = sProject;
  const sChatId = sId;
  try {
    const oData = await api('file-stats', { id: sChatId, project: sTarget });
    if (iReq !== iSplitStatsRequest || sTarget !== sProject || sChatId !== sId) return;
    oSplitFileStats = { project: sTarget, id: sChatId, ...oData };
    renderConversationPanels();
  } catch { /* keep previous stats */ }
}
function openMobileResponse(index) {
  mobilePromptIndex = index;
  selectMobileTab('mobileResponsesTab');
  const response = byId('mobileResponses').children[index];
  response?.focus({ preventScroll: true });
  if (response) byId('mobileResponses').scrollTop = response.offsetTop - 4;
}
function renderMobilePrompts(exchanges) {
  if (selectingPrompt || hasPromptSelection()) { splitPromptsDeferred = true; return; }
  const initial = byId('splitMainPrompt');
  const list = byId('splitFollowList');
  const focusedIndex = document.activeElement?.closest('[data-prompt-index]')?.dataset.promptIndex;
  initial.hidden = !exchanges.length;
  if (exchanges.length) {
    initial.dataset.promptIndex = '0';
    renderPromptCard(initial, exchanges[0], true, mobilePromptIndex === 0, () => openMobileResponse(0));
  }
  list.replaceChildren(...(exchanges.length ? exchanges.slice(1).map(exchange => {
    const card = element('div');
    card.dataset.promptIndex = exchange.index;
    renderPromptCard(card, exchange, false, mobilePromptIndex === exchange.index, () => openMobileResponse(exchange.index));
    return card;
  }) : [Object.assign(element('p', 'No prompts yet.'), { className: 'empty' })]));
  if (focusedIndex !== undefined) {
    const card = Number(focusedIndex) === 0 ? initial : list.children[Number(focusedIndex) - 1];
    card?.querySelector('[data-prompt-select]')?.focus({ preventScroll: true });
  }
}
function renderMobileResponses(exchanges) {
  const list = byId('mobileResponses');
  if (!exchanges.length) {
    list.replaceChildren(Object.assign(element('p', 'No responses yet.'), { className: 'empty' }));
    return;
  }
  exchanges.forEach(exchange => {
    let card = list.children[exchange.index];
    if (!card?.classList.contains('mobileResponse')) {
      card = element('article');
      card.className = 'mobileResponse';
      card.tabIndex = -1;
      const heading = element('h2', `Response #${exchange.index + 1}`);
      heading.className = 'eyebrow';
      heading.id = `mobileResponseHeading${exchange.index}`;
      card.setAttribute('aria-labelledby', heading.id);
      const time = element('span');
      time.className = 'splitSectionMeta';
      const header = element('div');
      header.className = 'splitSectionBar';
      header.append(heading, time);
      const body = element('div');
      body.className = 'message markdown';
      card.append(header, body);
      list.children[exchange.index]?.remove();
      list.append(card);
    }
    const selected = exchange.index === mobilePromptIndex;
    card.classList.toggle('selected', selected);
    if (selected) card.setAttribute('aria-current', 'true');
    else card.removeAttribute('aria-current');
    const streaming = exchange.live && oDetail.busy;
    card.firstElementChild.lastElementChild.textContent = streaming ? 'In progress' : formatShortTime(exchange.finishedAt ?? exchange.startedAt);
    const body = card.lastElementChild;
    const text = exchange.response || (streaming ? 'Waiting for response…' : 'No response for this prompt yet.');
    if (body.dataset.rendered !== text) {
      renderMarkdown(body, text);
      body.dataset.rendered = text;
    }
  });
  while (list.childElementCount > exchanges.length) list.lastElementChild.remove();
}
function renderMobileLatest(exchanges) {
  const latest = exchanges.at(-1);
  const prompt = byId('mobileLatestPrompt');
  const response = byId('mobileLatestResponse');
  const recentResponse = exchanges.findLast(exchange => exchange.response);
  const promptKey = JSON.stringify([latest?.index, latest?.prompt, latest?.steers, latest?.images,
    latest?.provider, latest?.model, latest?.effort, latest?.startedAt, oDetail.editablePrompt?.id]);
  if (prompt.dataset.rendered !== promptKey) {
    if (selectingPrompt || hasPromptSelection(prompt)) splitPromptsDeferred = true;
    else {
      if (latest) renderPromptCard(prompt, latest, latest.index === 0, false, () => openMobileResponse(latest.index));
      else prompt.replaceChildren(element('p', 'No prompts yet.'));
      prompt.dataset.rendered = promptKey;
    }
  }
  byId('mobileLatestResponseHeading').textContent = recentResponse ? `LATEST RESPONSE · #${recentResponse.index + 1}` : 'LATEST RESPONSE';
  const text = recentResponse?.response || (oDetail.busy ? 'Waiting for response…' : 'No responses yet.');
  if (response.dataset.rendered !== text) {
    renderMarkdown(response, text);
    response.dataset.rendered = text;
  }
}
function renderConversationPanels() {
  if (!usesConversationPanels() || !sId || oDetail?.id !== sId) return;
  if (oNarrow.matches && mobileTab === mobileComposeTabId) return;
  const exchanges = buildSplitExchanges(oDetail);
  const total = exchanges.length;
  if (oNarrow.matches) {
    if (mobileTab === mobileLatestTabId) renderMobileLatest(exchanges);
    else if (mobileTab === 'mobilePromptsTab') renderMobilePrompts(exchanges);
    else if (mobileTab === 'mobileResponsesTab') renderMobileResponses(exchanges);
    else if (mobileTab === 'mobileTotalsTab') renderSplitTotals(total);
    else {
      const active = exchanges[mobilePromptIndex] ?? exchanges.at(-1);
      renderSplitWork(active, active?.index ?? -1, total);
    }
    return;
  }
  const activeIndex = iSplitSelected >= 0 && iSplitSelected < total ? iSplitSelected : total - 1;
  renderSplitPrompts(exchanges, activeIndex);
  renderSplitTotals(total);
  renderSplitWork(exchanges[activeIndex], activeIndex, total);
  renderSplitResponse(exchanges[activeIndex], activeIndex === total - 1);
}
function renderSplitPrompts(aExchanges, iActive) {
  if (selectingPrompt || hasPromptSelection()) { splitPromptsDeferred = true; return; }
  // Left column top: initial prompt
  const eMain = byId('splitMainPrompt');
  if (aExchanges.length) {
    eMain.hidden = false;
    renderPromptCard(eMain, aExchanges[0], true, iActive === 0);
  } else {
    eMain.hidden = true;
    eMain.replaceChildren();
  }

  // Left column middle: paginated follow-on prompts (latest shown by default)
  const aFollows = aExchanges.slice(1);
  const iFollowCount = aFollows.length;
  let iEnd = iSplitFollowEnd < 0 || iSplitFollowEnd > iFollowCount ? iFollowCount : iSplitFollowEnd;
  if (iFollowCount > 0 && iEnd < Math.min(iSplitPageSize, iFollowCount)) iEnd = Math.min(iSplitPageSize, iFollowCount);
  const iStart = Math.max(0, iEnd - iSplitPageSize);
  const aVisible = aFollows.slice(iStart, iEnd);

  const ePrev = byId('splitPrev');
  const eNext = byId('splitNext');
  const ePage = byId('splitPage');
  ePrev.disabled = iStart <= 0;
  eNext.disabled = iEnd >= iFollowCount;
  ePage.textContent = iFollowCount ? `${iStart + 1}–${iEnd} of ${iFollowCount}` : '0';
  ePrev.onclick = () => {
    iSplitFollowEnd = Math.max(Math.min(iSplitPageSize, iFollowCount), iEnd - iSplitPageSize);
    renderConversationPanels();
  };
  eNext.onclick = () => {
    const iNextEnd = Math.min(iFollowCount, iEnd + iSplitPageSize);
    iSplitFollowEnd = iNextEnd >= iFollowCount ? -1 : iNextEnd;
    renderConversationPanels();
  };

  const eFollowList = byId('splitFollowList');
  if (!aVisible.length) {
    const eEmpty = element('p', aExchanges.length ? 'No follow-up prompts yet.' : 'Send a prompt below to begin.');
    eEmpty.className = 'empty';
    eFollowList.replaceChildren(eEmpty);
  } else {
    eFollowList.replaceChildren(...aVisible.map(oEx => {
      const eCard = element('div');
      renderPromptCard(eCard, oEx, false, oEx.index === iActive);
      return eCard;
    }));
  }

}
function renderSplitTotals(iTotal) {
  const oStats = oSplitFileStats.project === sProject && (!oSplitFileStats.id || oSplitFileStats.id === sId) ? oSplitFileStats : {};
  const iShellCalls = countShellCalls(oDetail);
  const oTok = oDetail.tokens;
  const iTotalTokens = oTok ? (oTok.input + oTok.output) : null;
  const sTokensVal = oTok ? `${formatCompactCount(oTok.input)}/${formatCompactCount(oTok.output)}/${Number.isFinite(oTok.cached) ? formatCompactCount(oTok.cached) : '—'}` : '—';
  const sStarted = formatShortTime(oDetail.started) || '—';
  const iTimeRanMs = computeTimeRanMs(oDetail);
  const aStatRows = [
    ['Shell calls', formatCount(iShellCalls), ''],
    ['Edited files', oStats.available ? formatCount(oStats.edited) : '—', 'edited'],
    ['Deleted files', oStats.available ? formatCount(oStats.deleted) : '—', 'deleted'],
    ['Added files', oStats.available ? formatCount(oStats.added) : '—', 'added'],
    ['Rows', '', 'rows'],
    ['Prompts', formatCount(iTotal), ''],
    ['Started', sStarted, ''],
    ['Time ran', iTimeRanMs != null ? formatDuration(iTimeRanMs) : '—', ''],
    ['Tok in/out/⚡', sTokensVal, 'tokens'],
    ['Total tokens', iTotalTokens != null ? formatCompactCount(iTotalTokens) : '—', 'totalTokens']
  ];
  const eStats = byId('splitStats');
  eStats.replaceChildren(...aStatRows.map(([sLabel, sVal, sCls]) => {
    const eCell = element('div');
    eCell.className = `splitStat${sCls ? ` ${sCls}` : ''}`;
    const eVal = element('strong', sVal);
    if (sCls === 'rows') {
      if (oStats.available) {
        const eDel = element('span', `-${formatCount(oStats.rowsDeleted)}`);
        eDel.className = 'statDel';
        const eSep = element('span', ' / ');
        eSep.className = 'statSep';
        const eAdd = element('span', `+${formatCount(oStats.rowsAdded)}`);
        eAdd.className = 'statAdd';
        eVal.append(eDel, eSep, eAdd);
        eVal.title = `${formatCount(oStats.rowsDeleted)} rows deleted / ${formatCount(oStats.rowsAdded)} rows added`;
      } else {
        eVal.textContent = '—';
        eVal.title = 'Git status unavailable for this folder';
      }
    } else if ((sCls === 'tokens' || sCls === 'totalTokens') && oTok) {
      const sCache = Number.isFinite(oTok.cached) ? ` / ${oTok.cached.toLocaleString()} cached (${oTok.input ? Math.round((oTok.cached / oTok.input) * 100) : 0}%)` : ' / cache n/a';
      eVal.title = `${oTok.input.toLocaleString()} in / ${oTok.output.toLocaleString()} out${sCache} · ${iTotalTokens.toLocaleString()} total`;
    } else if (sLabel === 'Started' && Number.isFinite(oDetail.started)) {
      eVal.title = new Date(oDetail.started).toLocaleString();
    } else if (sLabel === 'Time ran' && iTimeRanMs != null) {
      eVal.title = `Active model & tool run time: ${(iTimeRanMs / 1000).toFixed(1)}s (excludes idle wait for user input)`;
      eVal.dataset.stat = 'timeRan';
    } else if (['Edited files', 'Deleted files', 'Added files'].includes(sLabel) && !oStats.available) {
      eVal.title = 'Git status unavailable for this folder';
    }
    eCell.append(element('small', sLabel), eVal);
    return eCell;
  }));
  if (oDetail.busy && Number.isFinite(oDetail.currentTurn?.startedAt)) {
    if (!iSplitRunTicker) {
      iSplitRunTicker = setInterval(() => {
        if (!usesConversationPanels() || !sId || !oDetail?.busy || (oNarrow.matches && mobileTab !== 'mobileTotalsTab')) {
          clearInterval(iSplitRunTicker);
          iSplitRunTicker = 0;
          return;
        }
        const eRun = byId('splitStats')?.querySelector('[data-stat="timeRan"]');
        const iMs = computeTimeRanMs(oDetail);
        if (eRun && iMs != null) {
          eRun.textContent = formatDuration(iMs);
          eRun.title = `Active model & tool run time: ${(iMs / 1000).toFixed(1)}s (excludes idle wait for user input)`;
        }
      }, 1000);
    }
  } else if (iSplitRunTicker) {
    clearInterval(iSplitRunTicker);
    iSplitRunTicker = 0;
  }

}
function renderSplitWork(oActive, iActive, iTotal) {
  const eFeed = byId('splitFeed');
  const eFeedState = byId('splitFeedState');
  const bFeedNearBottom = eFeed.scrollHeight - eFeed.scrollTop - eFeed.clientHeight < 60;
  const work = (oActive?.work ?? []).filter(step => preferences.reasoningSummaries !== false || step.kind !== 'reasoning');
  eFeedState.textContent = oActive?.live && oDetail.busy ? (byId('activityLabel').textContent || 'Working') :
    oActive ? `Prompt #${oActive.index + 1} · ${work.length} step${work.length === 1 ? '' : 's'}` : '';
  const sFeedSig = `${oDetail.id}:${iActive}:${oDetail.busy ? 1 : 0}:${oDetail.error || ""}:${work.map(s => `${s.kind}:${(s.text || "").length}:${(s.issue || "").length}`).join(",")}`;
  if (eFeed.dataset.rendered !== sFeedSig) {
  const shellPreview = sCmd => {
    const aLines = String(sCmd ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const sFirst = aLines[0] || '(empty command)';
    const sShort = sFirst.length > 90 ? `${sFirst.slice(0, 89)}…` : sFirst;
    return aLines.length > 1 ? `${sShort}  (+${aLines.length - 1} line${aLines.length - 1 === 1 ? '' : 's'})` : sShort;
  };
  const aFeedNodes = [];
  if (oActive) {
    oActive.work.forEach((oStep, iStep) => {
      if (oStep.kind === 'reasoning' && preferences.reasoningSummaries === false) return;
      if (oStep.kind === 'command') {
        const sKey = `${oActive.index}:${iStep}`;
        const eDet = element('details');
        eDet.className = `splitFeedItem command splitFeedDetails${oStep.issue ? ' hasIssue' : ''}`;
        eDet.open = aExpandedShellSteps.has(sKey);
        eDet.ontoggle = () => {
          if (eDet.open) aExpandedShellSteps.add(sKey);
          else aExpandedShellSteps.delete(sKey);
        };
        const eSum = element('summary');
        eSum.className = 'splitFeedSummary';
        const eLbl = element('span', oStep.label);
        eLbl.className = 'splitFeedLabel';
        const ePrev = element('span', shellPreview(oStep.text || oStep.issue));
        ePrev.className = 'splitFeedPreview';
        eSum.append(eLbl, ePrev);
        if (oStep.issue) {
          const eBadge = element('span', 'non-zero');
          eBadge.className = 'splitFeedIssueBadge';
          eBadge.title = oStep.issue;
          eSum.append(eBadge);
        }
        eDet.append(eSum);
        if (oStep.text) {
          const eTxt = element('pre', oStep.text);
          eTxt.className = 'splitFeedText';
          eDet.append(eTxt);
        }
        if (oStep.issue) {
          const eIssue = element('pre', oStep.issue);
          eIssue.className = 'splitFeedText splitFeedIssue';
          eDet.append(eIssue);
        }
        aFeedNodes.push(eDet);
        return;
      }
      const eItem = element('div');
      eItem.className = `splitFeedItem ${oStep.kind}`;
      const eLbl = element('span', oStep.label);
      eLbl.className = 'splitFeedLabel';
      if (oStep.kind === 'reasoning' || oStep.kind === 'status') {
        const eBody = element('div');
        eBody.className = 'splitFeedMarkdown markdown';
        renderMarkdown(eBody, oStep.text);
        eItem.append(eLbl, eBody);
      } else {
        const eTxt = element('pre', oStep.text);
        eTxt.className = 'splitFeedText';
        eItem.append(eLbl, eTxt);
      }
      aFeedNodes.push(eItem);
    });
  }
  if (oDetail.error && oDetail.error !== oDetail.messages.at(-1)?.turnError && (!oActive || iActive === iTotal - 1)) {
    const eErr = element('div');
    eErr.className = 'splitFeedItem error';
    eErr.setAttribute('role', 'alert');
    eErr.append(Object.assign(element('span', oDetail.uncertain ? 'Warning' : 'Error'), { className: 'splitFeedLabel' }),
      Object.assign(element('pre', oDetail.error), { className: 'splitFeedText' }));
    aFeedNodes.push(eErr);
  }
  if (!aFeedNodes.length) {
    const eEmpty = element('p', oDetail.busy && oActive?.live ? 'Waiting for model or tool activity…' : 'No activity to show for this prompt.');
    eEmpty.className = 'empty';
    aFeedNodes.push(eEmpty);
  }
  eFeed.replaceChildren(...aFeedNodes);
  eFeed.dataset.rendered = sFeedSig;
  if (bFeedNearBottom) eFeed.scrollTop = eFeed.scrollHeight;
  }

}
function renderSplitResponse(oActive, bLatest) {
  const eRespSection = byId('splitResponseSection');
  const eRespHead = byId('splitResponseHeading');
  const eRespMeta = byId('splitResponseMeta');
  const eResp = byId('splitResponse');
  const bRespNearBottom = eResp.scrollHeight - eResp.scrollTop - eResp.clientHeight < 60;
  eRespHead.textContent = oActive ? (bLatest ? `LAST RESPONSE · #${oActive.index + 1}` : `RESPONSE · #${oActive.index + 1}`) : 'RESPONSE';
  const sRespTime = oActive ? formatShortTime(oActive.finishedAt ?? (oActive.live ? null : oActive.startedAt)) : '';
  eRespMeta.textContent = oActive?.live && oDetail.busy ? 'Streaming… · double-click to pop out' :
    [sRespTime, 'Double-click to pop out'].filter(Boolean).join(' · ');
  if (oActive?.response) {
    if (eResp.dataset.rendered !== oActive.response) {
      renderMarkdown(eResp, oActive.response);
      eResp.dataset.rendered = oActive.response;
    }
  } else {
    delete eResp.dataset.rendered;
    const eWait = element('p', oActive?.live && oDetail.busy ? 'Waiting for response…' : 'No response for this prompt yet.');
    eWait.className = 'empty';
    eResp.replaceChildren(eWait);
  }
  if (bRespNearBottom && oActive?.live) eResp.scrollTop = eResp.scrollHeight;
  eRespSection.ondblclick = () => openResponsePopup(oActive);
}
let iDetailRequest = 0;
let iRenderedDetail = 0;
let bThreadRendered = false;
let iStreamRenderTimer = 0;
let bStreamSplitDirty = false;
let aPendingDisplayEvents = [];
function flushStreamRender() {
  iStreamRenderTimer = 0;
  const aEvents = aPendingDisplayEvents.splice(0);
  const bSplit = usesConversationPanels();
  if (!bSplit && aEvents.length) {
    // Coalesce consecutive text deltas before rendering markdown once per frame.
    const aCoalesced = [];
    for (const oEv of aEvents) {
      const oPrev = aCoalesced.at(-1);
      if (oEv.type === 'text' && oEv.bContinue && oPrev?.type === 'text') {
        oPrev.text += oEv.text;
      } else {
        aCoalesced.push({ ...oEv });
      }
    }
    for (const oEv of aCoalesced) {
      display(oEv.type, oEv.text, oEv.bContinue, oEv.images, oEv.selection);
    }
  }
  if (bStreamSplitDirty) {
    bStreamSplitDirty = false;
    if (bSplit) renderConversationPanels();
  }
}
function scheduleStreamRender(oDisplayEvent = null, bSplit = false) {
  if (oDisplayEvent) aPendingDisplayEvents.push(oDisplayEvent);
  if (bSplit) bStreamSplitDirty = true;
  if (iStreamRenderTimer) return;
  iStreamRenderTimer = setTimeout(() => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flushStreamRender);
    else flushStreamRender();
  }, 50);
}
function cancelStreamRender() {
  if (iStreamRenderTimer) { clearTimeout(iStreamRenderTimer); iStreamRenderTimer = 0; }
  bStreamSplitDirty = false;
  aPendingDisplayEvents.length = 0;
}
function renderThreadFromDetail(openGroups = []) {
  if (!oDetail) return;
  if (selectingPrompt || hasPromptSelection()) { threadRenderDeferred = true; return; }
  const eThread = byId('thread');
  const eCanvas = byId('canvas');
  eThread.replaceChildren();
  const oTurnPromptByIdx = new Map((oDetail.turns ?? []).filter(oTurn => Number.isFinite(oTurn.userIndex) && oTurn.prompt).map(oTurn => [oTurn.userIndex, oTurn.prompt]));
  oDetail.messages.forEach((o, i) => {
    if (o.role === 'system' || (i === 1 && o.role === 'user' && /^(Skills:\n|Installed CLI notes:\n|[A-Z]:\\[^\n]+\.md\n)/i.test(o.content))) return;
    const sDisplayText = o.role === 'user' ? (oTurnPromptByIdx.get(i) ?? cleanPromptText(o.content ?? '')) : (o.content ?? '');
    if (sDisplayText || o.images?.length) display(o.role === 'tool' ? 'result' : o.role === 'user' ? 'user' : 'text', sDisplayText, false, o.images, o.selection, false);
    if (o.role === 'user' && (sDisplayText || o.images?.length)) {
      const edit = editPromptButton(i);
      if (edit) eThread.lastElementChild.prepend(edit);
    }
    for (const oCall of o.tool_calls ?? []) {
      let sArgs = oCall.function.arguments;
      try { sArgs = JSON.parse(sArgs).command ?? sArgs; } catch { /* Preserve the original tool input. */ }
      display('command', sArgs, false, null, null, false);
    }
    if (o.turnError) display('error', o.turnError, false, null, null, false);
  });
  oDetail.live.forEach(o => {
    const sLiveText = o.type === 'user' ? (o.prompt ?? oDetail.currentTurn?.prompt ?? cleanPromptText(o.text ?? '')) : o.text;
    display(o.type, sLiveText, false, o.images, o.selection, false);
  });
  if (oDetail.error && oDetail.error !== oDetail.messages.at(-1)?.turnError) display('error', oDetail.error, false, null, null, false);
  eThread.querySelectorAll('.shellGroup').forEach((group, i) => { group.open = Boolean(openGroups[i]); });
  scrollThread(eCanvas, eThread);
  bThreadRendered = true;
}
async function detail() {
  const id = sId;
  if (!id) return;
  const iRequest = ++iDetailRequest;
  const oNew = await api('detail', { slim: true });
  if (id !== sId || iRequest < iRenderedDetail) return;
  iRenderedDetail = iRequest;
  cancelStreamRender();
  const bSplit = usesConversationPanels();
  const openGroups = !bSplit && oDetail?.id === id ? [...byId('thread').querySelectorAll('.shellGroup')].map(group => group.open) : [];
  oDetail = oNew;
  drawUsage(usageRows);
  byId('activitySummary').replaceChildren();
  byId('activitySummary').hidden = true;
  if (oDetail.busy) {
    showActivity('user');
    oDetail.live.forEach(o => {
      const sLiveText = o.type === 'user' ? (o.prompt ?? oDetail.currentTurn?.prompt ?? cleanPromptText(o.text ?? '')) : o.text;
      showActivity(o.type, sLiveText);
    });
  }
  if (bSplit) {
    byId('thread').replaceChildren();
    bThreadRendered = false;
  } else {
    renderThreadFromDetail(openGroups);
  }
  const m = oDetail.meter;
  const sCost = m?.estimatedUsd == null ? 'cost unknown' : `${m.estimatedUsd.toFixed(6)}`;
  byId('meter').textContent = oDetail.retryAt ? `Waiting for connection · retry at ${new Date(oDetail.retryAt).toLocaleTimeString()}` :
    (oDetail.status === 'Stopped' ? 'Stopped by user.' : oDetail.busy ? `${oDetail.status} · ${oDetail.queued} queued · ${oDetail.steering} steering` :
    m ? `${m.status} · ${m.contextBytes} B · ${m.inputTokens ?? '?'} in${Number.isFinite(m.cachedInputTokens) ? ` (${m.cachedInputTokens} cached · ${Math.round((m.cacheHitRatio ?? m.cachedInputTokens / m.inputTokens) * 100)}% hit)` : ''} / ${m.outputTokens ?? '?'} out · ${sCost} · ${m.elapsedMs} ms` : '');
  layout();
  if (bSplit) {
    renderConversationPanels();
    void refreshSplitFileStats();
  }
}
function prepareMobileConversation() {
  byId('splitMainPrompt').hidden = true;
  byId('splitFollowList').replaceChildren(Object.assign(element('p', 'Loading conversation…'), { className: 'empty' }));
  byId('splitStats').replaceChildren();
  delete byId('splitFeed').dataset.rendered;
  byId('splitFeed').replaceChildren();
  byId('splitFeedState').textContent = '';
  layout();
  byId('splitLeft').scrollTop = 0;
}
async function selectChat(id, save = true) {
  closeConversationMenu();
  await savingSelection;
  const oChat = oState.chats.find(o => o.id === id);
  if (!oChat) return;
  if (save) await autosave();
  const fromMailbox = oNarrow.matches && document.body.dataset.mobileView === 'menu';
  showMobileChat();
  draftKey = ''; draftRunAt = null; draftAfterConversationId = null; byId('task').value = oChatNotes[id] || ''; clearAttachments(); closePicker();
  byId('babysit').checked = Boolean(oChat.babysit);
  closeDialog();
  if (sProject !== oChat.project) { sFile = ''; sFolder = ''; }
  if (sProject !== oChat.project) byId('terminal').hidden = true;
  closeDiff(); byId('setup').checked = false;
  cancelStreamRender(); bThreadRendered = false; sProject = oChat.project; sId = id; oDetail = null; iSplitSelected = -1; iSplitFollowEnd = -1; aExpandedShellSteps.clear();
  mobileTab = mobileLatestTabId;
  mobilePromptIndex = -1;
  delete byId('mobileLatestPrompt').dataset.rendered;
  byId('mobileLatestPrompt').replaceChildren();
  delete byId('mobileLatestResponse').dataset.rendered;
  byId('mobileLatestResponse').replaceChildren();
  byId('mobileLatest').scrollTop = 0;
  byId('mobileResponses').replaceChildren();
  if (oNarrow.matches) {
    prepareMobileConversation();
    mobileTabStrip.scrollLeft = 0;
  }
  if (markChatSeen(oChat)) saveSeenCompleted();
  restoreSelection(oChat.selection);
  // Picking a conversation from the sidebar means leaving Settings: auto-hide it.
  if (bSettings) closeSettings();
  renderIndex();
  checkSelectedProvider();
  byId('canvas').scrollTop = 0;
  await detail();
  if (fromMailbox && sId === id && document.body.dataset.mobileView === 'chat') byId(mobileTab).focus();
  if (!byId('panel').hidden) await showPanel(sTab);
}
// ---- Attached images & dropped files: thumbnail/chip strip + @image-N / @filename tokens ----
const oImageMimeByExt = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const aImageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const iMaxFileReadBytes = 256 * 1024;
function imageMimeForFile(oFile) {
  if (aImageTypes.includes(oFile.type)) return oFile.type;
  const sExt = String(oFile.name || '').split('.').pop()?.toLowerCase() ?? '';
  return oImageMimeByExt[sExt] || '';
}
function dataUrlBytes(sUrl) {
  return Math.ceil((String(sUrl || '').split(',')[1] || '').length * 3 / 4);
}
function formatMentionToken(sName) {
  return /\s/.test(sName) ? `@"${sName}"` : `@${sName}`;
}
function formatFileSize(iBytes) {
  if (!Number.isFinite(iBytes) || iBytes <= 0) return '';
  if (iBytes < 1024) return `${iBytes} B`;
  if (iBytes < 1024 * 1024) return `${(iBytes / 1024).toFixed(iBytes < 10240 ? 1 : 0)} KB`;
  return `${(iBytes / (1024 * 1024)).toFixed(1)} MB`;
}
function uniqueFileAttachmentName(sRawName) {
  const sClean = String(sRawName || 'file').replace(/[\r\n\0"]/g, '').trim() || 'file';
  const oExisting = new Set(aFileAttachments.map(o => o.name.toLowerCase()));
  if (!oExisting.has(sClean.toLowerCase())) return sClean;
  const iDot = sClean.lastIndexOf('.');
  const sBase = iDot > 0 ? sClean.slice(0, iDot) : sClean;
  const sExt = iDot > 0 ? sClean.slice(iDot) : '';
  for (let iNum = 2; ; iNum++) {
    const sCandidate = `${sBase}-${iNum}${sExt}`;
    if (!oExisting.has(sCandidate.toLowerCase())) return sCandidate;
  }
}
function clearAttachments() {
  aAttachments = [];
  aFileAttachments = [];
  renderAttachments();
}
function restoreAttachments(aImages = [], aFiles = []) {
  aAttachments = (aImages ?? []).map((oImage, iIdx) => ({
    ...oImage,
    token: `@image-${iIdx + 1}`,
    bytes: dataUrlBytes(oImage.url)
  }));
  aFileAttachments = (aFiles ?? []).map(oFile => ({
    ...oFile,
    token: formatMentionToken(oFile.name)
  }));
  renderAttachments();
}
function addAttachment(sToken, sUrl, sName = '', iBytes = 0) {
  aAttachments.push({ token: sToken, url: sUrl, name: sName, bytes: iBytes });
  renderAttachments();
}
function removeAttachment(sToken) {
  const iRemoved = Number(sToken.slice(7));
  byId('task').value = byId('task').value.replace(/@image-(\d+)\b/g, (token, n) =>
    Number(n) === iRemoved ? '' : Number(n) > iRemoved ? `@image-${Number(n) - 1}` : token);
  aAttachments = aAttachments.filter(o => o.token !== sToken);
  aAttachments.forEach((o, i) => { o.token = `@image-${i + 1}`; });
  renderAttachments();
  rememberChatInput();
}
function removeFileAttachment(sName) {
  const oRemoved = aFileAttachments.find(o => o.name === sName);
  aFileAttachments = aFileAttachments.filter(o => o.name !== sName);
  if (oRemoved) {
    const sEscaped = oRemoved.token.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    byId('task').value = byId('task').value.replace(new RegExp(`(?:^|(?<=\\s))${sEscaped}(?=$|\\s|[.,!?:;)])`, 'g'), '').replace(/ {2,}/g, ' ').trimStart();
  }
  renderAttachments();
  rememberChatInput();
}
function promptImage(image) {
  const thumbnail = element('img');
  thumbnail.src = image.url;
  thumbnail.alt = image.name || 'Prompt image';
  const trigger = button('', event => { if (event.detail === 0) openPromptImage(thumbnail); });
  trigger.type = 'button';
  trigger.className = 'promptImageTrigger';
  trigger.title = 'Double-click to preview image';
  trigger.setAttribute('aria-label', `Preview ${thumbnail.alt}`);
  trigger.ondblclick = event => { event.stopPropagation(); openPromptImage(thumbnail); };
  trigger.append(thumbnail);
  return trigger;
}
function openPromptImage(thumbnail) {
  const preview = element('img');
  preview.src = thumbnail.src;
  preview.alt = thumbnail.alt;
  preview.className = 'promptImagePreview';
  dialog(thumbnail.alt, preview);
  byId('dialog').classList.add('imageReview');
}
function renderAttachments() {
  const eBox = byId('attachments');
  const aImageNodes = aAttachments.map(o => {
    const eItem = element('div');
    eItem.className = 'attachment';
    const imageTrigger = promptImage(o);
    const sSize = formatFileSize(o.bytes);
    const eMeta = element('small', o.name ? `${o.name.slice(0, 40)}${sSize ? ` · ${sSize}` : ''}` : o.token);
    eMeta.title = o.name || o.token;
    const eRemove = button('×', () => { removeAttachment(o.token); focusComposer(); });
    eRemove.type = 'button';
    eRemove.title = 'Remove this image';
    eRemove.setAttribute('aria-label', `Remove ${o.token}`);
    eItem.append(imageTrigger, eMeta, eRemove);
    return eItem;
  });
  const aFileNodes = aFileAttachments.map(o => {
    const eItem = element('div');
    eItem.className = 'attachment attachmentFile';
    const eToken = element('span', o.token);
    eToken.className = 'attachmentToken';
    eToken.title = o.name;
    const sSize = formatFileSize(o.size);
    const eMeta = element('small', [sSize, o.encoding === 'base64' ? 'binary' : '', o.truncated ? 'truncated' : ''].filter(Boolean).join(' · '));
    const eRemove = button('×', () => { removeFileAttachment(o.name); focusComposer(); });
    eRemove.type = 'button';
    eRemove.title = 'Remove this file';
    eRemove.setAttribute('aria-label', `Remove ${o.token}`);
    eItem.append(eToken, ...(eMeta.textContent ? [eMeta] : []), eRemove);
    return eItem;
  });
  eBox.replaceChildren(...aImageNodes, ...aFileNodes);
  eBox.hidden = !aAttachments.length && !aFileAttachments.length;
}
function attachmentUrls() { return aAttachments.map(o => ({ url: o.url, ...(o.name && { name: o.name }) })); }
function attachmentFiles() {
  return aFileAttachments.map(({ name, content, encoding, mime, size, truncated }) => ({
    name, content, encoding, ...(mime && { mime }), size, ...(truncated && { truncated })
  }));
}
function readBlobAsDataUrl(oBlob) {
  return new Promise((resolve, reject) => {
    const oReader = new FileReader();
    oReader.onload = () => resolve(String(oReader.result || ''));
    oReader.onerror = () => reject(oReader.error || new Error('The file could not be read.'));
    oReader.readAsDataURL(oBlob);
  });
}
function readBlobAsArrayBuffer(oBlob) {
  return new Promise((resolve, reject) => {
    const oReader = new FileReader();
    oReader.onload = () => resolve(oReader.result);
    oReader.onerror = () => reject(oReader.error || new Error('The file could not be read.'));
    oReader.readAsArrayBuffer(oBlob);
  });
}
function uint8ToBase64(aBytes) {
  let sBinary = '';
  const iChunk = 0x8000;
  for (let i = 0; i < aBytes.length; i += iChunk) {
    sBinary += String.fromCharCode(...aBytes.subarray(i, i + iChunk));
  }
  return btoa(sBinary);
}
async function acceptPaste(oEvent) {
  const aFiles = [...(oEvent.clipboardData?.files ?? [])];
  const aImages = aFiles.filter(oFile => Boolean(imageMimeForFile(oFile)));
  const bHtmlImage = oEvent.clipboardData?.getData?.('text/html')?.includes('<img');
  if (!aImages.length && !bHtmlImage) return false;
  oEvent.preventDefault();
  for (const oFile of aImages) await attachImageFile(oFile);
  if (!aImages.length && bHtmlImage) showError('The clipboard did not include image data. Copy the image itself or drag the image file here.');
  return true;
}
async function attachImageFile(oFile) {
  const sMime = imageMimeForFile(oFile);
  if (!sMime) return attachAnyFile(oFile);
  if (aAttachments.length >= 8) { showError('Up to eight images per message.'); return; }
  let sName = oFile.name || '';
  if (!sName) {
    const sExt = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[sMime] || 'png';
    sName = `pasted-image.${sExt}`;
  }
  const iBytes = oFile.size;
  if (iBytes > 10 * 1024 * 1024) { showError(`${sName} is over 10 MB.`); return; }
  const aCurrent = aAttachments;
  let sUrl;
  try {
    const oTyped = oFile.type === sMime ? oFile : new Blob([await readBlobAsArrayBuffer(oFile)], { type: sMime });
    sUrl = await readBlobAsDataUrl(oTyped);
  } catch (oError) { showError(oError.message); return; }
  if (aAttachments !== aCurrent || aAttachments.length >= 8) return;
  if (aAttachments.reduce((sum, o) => sum + o.bytes, iBytes) > 12 * 1024 * 1024) { showError('Attachments together must stay under 12 MB.'); return; }
  const sToken = `@image-${aAttachments.length + 1}`;
  addAttachment(sToken, sUrl, sName, iBytes);
  insertTextAtCursor(` ${sToken} `);
  rememberChatInput();
  focusComposer();
}
async function attachAnyFile(oFile) {
  if (aFileAttachments.length >= 12) { showError('Attach up to twelve files per message.'); return; }
  const sName = uniqueFileAttachmentName(oFile.name);
  const iBytes = oFile.size;
  const bTruncated = iBytes > iMaxFileReadBytes;
  const oSlice = bTruncated ? oFile.slice(0, iMaxFileReadBytes) : oFile;
  const aCurrent = aFileAttachments;
  let oBuf;
  try { oBuf = await readBlobAsArrayBuffer(oSlice); }
  catch (oError) { showError(oError.message); return; }
  if (aFileAttachments !== aCurrent || aFileAttachments.length >= 12) return;
  const aBytes = new Uint8Array(oBuf);
  // Treat files containing NUL bytes as binary (base64); otherwise decode as UTF-8 text.
  let bBinary = false;
  for (let i = 0; i < Math.min(aBytes.length, 8192); i++) {
    if (aBytes[i] === 0) { bBinary = true; break; }
  }
  const sEncoding = bBinary ? 'base64' : 'utf8';
  const sContent = bBinary ? uint8ToBase64(aBytes) : new TextDecoder('utf-8').decode(aBytes);
  const sToken = formatMentionToken(sName);
  aFileAttachments.push({
    name: sName, token: sToken, content: sContent, encoding: sEncoding,
    mime: oFile.type || '', size: iBytes, truncated: bTruncated
  });
  renderAttachments();
  insertTextAtCursor(` ${sToken} `);
  rememberChatInput();
  focusComposer();
}
async function attachDroppedFile(oFile) {
  if (imageMimeForFile(oFile)) return attachImageFile(oFile);
  return attachAnyFile(oFile);
}
function insertTextAtCursor(sText) {
  const eTask = byId('task');
  const iStart = eTask.selectionStart ?? eTask.value.length;
  const iEnd = eTask.selectionEnd ?? iStart;
  eTask.value = eTask.value.slice(0, iStart) + sText + eTask.value.slice(iEnd);
  const iCursor = iStart + sText.length;
  eTask.setSelectionRange(iCursor, iCursor);
}
function focusComposer() {
  if (oNarrow.matches && sId && mobileTab !== mobileComposeTabId) selectMobileTab(mobileComposeTabId);
  if (!byId('popup').hidden) return;
  byId('task').focus();
}
document.querySelector('.skip').addEventListener('click', event => {
  if (!oNarrow.matches || document.body.dataset.mobileView !== 'chat' || byId('canvas').hidden) return;
  event.preventDefault();
  focusComposer();
});

// ---- Composer autocomplete: / skills, @ files ----
function pickerData(action) {
  const key = `${sProject}:${action}`;
  if (!oPickerCache.has(key)) oPickerCache.set(key, api(action).catch(error => {
    oPickerCache.delete(key); throw error;
  }));
  return oPickerCache.get(key);
}
function pickerTrigger() {
  const eTask = byId('task');
  const iCursor = eTask.selectionStart ?? eTask.value.length;
  const sUpToCursor = eTask.value.slice(0, iCursor);
  const oSlash = /(?:^|\s)\/([\w-]*)$/.exec(sUpToCursor);
  if (oSlash) return { trigger: '/', at: iCursor - oSlash[1].length - 1, word: oSlash[1] };
  const oAt = /(?:^|\s)@([^\s@"]*)$/.exec(sUpToCursor);
  if (oAt && !/image-\d+$|attachment-\d+$|diff$/i.test(oAt[1]) && !aFileAttachments.some(o => o.name.toLowerCase() === oAt[1].toLowerCase())) {
    return { trigger: '@', at: iCursor - oAt[1].length - 1, word: oAt[1] };
  }
  return null;
}
async function applyPickerTrigger() {
  const request = ++iPickerRequest;
  const oTrigger = pickerTrigger();
  if (oTrigger?.word === '' || oPick.trigger !== oTrigger?.trigger) oPickerCache.clear();
  if (!oTrigger) { closePicker(); return; }
  oPick.trigger = oTrigger.trigger;
  oPick.at = oTrigger.at;
  oPick.word = oTrigger.word;
  if (oTrigger.trigger === '@') {
    if (!sProject) { closePicker(); return; }
    const files = await pickerData('workspace-files');
    if (request !== iPickerRequest) return;
    oPick.items = scoreItems(files.map(o => ({ label: o.file })), oPick.word);
  } else {
    let skills = [];
    if (sProject) {
      try { skills = await pickerData('skill-index'); }
      catch { skills = []; }
    }
    if (request !== iPickerRequest) return;
    const aBuiltin = [
      { name: 'help', description: 'List composer commands and prefixes' },
      { name: 'model', description: 'Pick or switch the model' },
      { name: 'theme', description: 'dark · light · system' },
      { name: 'context', description: 'Show the full session context' },
      { name: 'undo', description: 'Restore the previous conversation state' },
      { name: 'skills', description: 'List every skill (Enter) and open Skills settings (Ctrl+Enter)' },
      { name: 'mcp', description: 'List configured MCP prompts' },
      { name: 'clear', description: 'Start a new conversation' },
      { name: 'quit', description: 'Start a new conversation' }
    ];
    const bAtStart = oTrigger.at === 0 || /^\s*$/.test(byId('task').value.slice(0, oTrigger.at));
    const aPool = bAtStart ? [...skills, ...aBuiltin] : skills.filter(oSkill => !oSkill.command);
    oPick.items = oPick.word ? scoreItems(aPool, oPick.word) : (bAtStart ? [...scoreItems(skills, ''), ...aBuiltin] : scoreItems(aPool, ''));
  }
  if (!oPick.items.length) { closePicker(); return; }
  oPick.index = 0;
  oPick.reason = oPick.trigger === '/' ? 'Skills' : 'Project files';
  renderPickerPopup();
}
function scoreItems(aItems, sWord) {
  const aScored = aItems.map(o => ({ item: o, score: fuzzyScore(o.label ?? o.name, sWord) }))
    .filter(o => o.score > 0);
  aScored.sort((a, b) => b.score - a.score || String(a.item.label ?? a.item.name).localeCompare(String(b.item.label ?? b.item.name)));
  return aScored.slice(0, 100).map(o => o.item);
}
function renderPickerPopup() {
  const ePopup = byId('popup');
  if (!oPick.items.length) { closePicker(); return; }
  const aRows = oPick.items.map((o, i) => {
    const eLi = element('li');
    eLi.setAttribute('role', 'option');
    eLi.setAttribute('aria-selected', String(i === oPick.index));
    if (i === oPick.index) eLi.id = 'popupActive';
    const eLabel = element('strong', oPick.trigger === '/' ? `/${o.name}` : o.label);
    eLi.append(eLabel);
    const sDetail = oPick.trigger === '/' ? o.description : '';
    if (sDetail) eLi.append(element('small', sDetail));
    eLi.onclick = () => { commitPick(i); };
    return eLi;
  });
  const eList = element('ul');
  eList.append(...aRows);
  const eHint = element('div');
  eHint.className = 'pickerHint';
  eHint.innerHTML = `<span>${escapeHtml(oPick.reason)}</span><span><kbd>↑↓</kbd> choose <kbd>Enter</kbd> insert <kbd>Esc</kbd> close</span>`;
  ePopup.replaceChildren(eHint, eList);
  const rect = byId('composer').getBoundingClientRect();
  ePopup.style.maxHeight = `${Math.max(100, Math.min(345, rect.top - 16))}px`;
  ePopup.hidden = false;
  byId('task').setAttribute('aria-activedescendant', 'popupActive');
  const eActive = ePopup.querySelector('#popupActive');
  if (eActive) eActive.scrollIntoView({ block: 'nearest' });
}
function commitPick(iIndex) {
  const oItem = oPick.items[iIndex];
  if (!oItem) return;
  const eTask = byId('task');
  const sValue = eTask.value;
  let sInsert;
  if (oPick.trigger === '@') sInsert = /\s/.test(oItem.label) ? `@"${oItem.label}" ` : `@${oItem.label} `;
  else sInsert = `/${oItem.name} `;
  const iBefore = oPick.at;
  const sBefore = sValue.slice(0, iBefore);
  const sAfter = sValue.slice(iBefore + oPick.word.length + 1);
  eTask.value = sBefore + sInsert + sAfter;
  const iCursor = (sBefore + sInsert).length;
  eTask.setSelectionRange(iCursor, iCursor);
  closePicker();
  focusComposer();
}
function closePicker() {
  iPickerRequest++;
  oPick = { open: false, items: [], index: 0, trigger: '', at: 0, word: '', reason: '' };
  byId('popup').hidden = true;
  byId('task').removeAttribute('aria-activedescendant');
}
function moveSelection(iStep) {
  if (!oPick.items.length) return;
  oPick.index = (oPick.index + iStep + oPick.items.length) % oPick.items.length;
  renderPickerPopup();
}
function interceptKeys(oEvent) {
  const ePopup = byId('popup');
  const bActive = !ePopup.hidden;
  if (bActive) {
    if (oEvent.key === 'ArrowDown') { oEvent.preventDefault(); moveSelection(1); return true; }
    if (oEvent.key === 'ArrowUp') { oEvent.preventDefault(); moveSelection(-1); return true; }
    if (oEvent.key === 'Tab') { oEvent.preventDefault(); commitPick(oPick.index); return true; }
    if (oEvent.key === 'Enter' && !oEvent.shiftKey && !oEvent.ctrlKey && !oEvent.isComposing) {
      oEvent.preventDefault();
      commitPick(oPick.index);
      return true;
    }
    if (oEvent.key === 'Escape') { oEvent.preventDefault(); closePicker(); return true; }
  }
  if (oEvent.key === 'Escape' && (aAttachments.length || aFileAttachments.length)) {
    oEvent.preventDefault();
    [...aAttachments].reverse().forEach(o => removeAttachment(o.token));
    [...aFileAttachments].forEach(o => removeFileAttachment(o.name));
    notice('Removed all attachments.');
    return true;
  }
  return false;
}

let bSending = false;
async function send(bQueue) {
  const eTask = byId('task');
  const sText = eTask.value;
  const aImages = attachmentUrls();
  const aFiles = attachmentFiles();
  if (bSending) return;
  if (!sText.trim() && !aImages.length && !aFiles.length) return;
  if ((aImages.length || aFiles.length) && !sText.trim()) throw new Error('Add a message describing the attached items.');
  if (!sProject) throw new Error('Choose a project folder first.');
  closePicker();
  bSending = true;
  try {
    if (oSavingDraft) throw new Error('Wait for the draft to finish saving before sending.');
    if (draftAfterConversationId) {
      await persistDraft(null);
      rememberPrompt(sText);
      await reset(sProject, false);
      notice('Prompt queued to start after the conversation finishes.');
      return;
    }
    const key = draftKey;
    if (await localCommand(sText.trim())) {
      rememberPrompt(sText);
      if (key) await api('discard-draft', { key });
      clearChatInput(sId);
      draftKey = ''; draftRunAt = null; eTask.value = ''; renderScheduleButton(); return;
    }
    const model = byId('model').value;
    const oProfile = currentProfile();
    if (oProfile && !model) throw new Error('Select a model in Settings first.');
    const oSelection = oProfile ? { provider: oProfile.id, model, effort: byId('effort').value } : {};
    const target = { id: sId, setup: !sId && byId('setup').checked, project: sProject, babysit: byId('babysit').checked };
    await savingSelection;
    await savingPreferences;
    const oReply = await api('send', { ...target, task: sText, queue: bQueue, ...oSelection, key, ...(aImages.length && { images: aImages }), ...(aFiles.length && { files: aFiles }) });
    rememberPrompt(sText);
    clearChatInput(sId);
    draftKey = ''; draftRunAt = null; renderScheduleButton();
    if (eTask.value === sText) eTask.value = '';
    clearAttachments();
    if (oReply.notice) { dialog('Workbench', element('pre', oReply.notice)); return; }
    await index();
    if (key) mailbox('Inbox');
    iSplitSelected = -1; iSplitFollowEnd = -1;
    await selectChat(oReply.id, false);
    if (!oNarrow.matches && !byId('canvas').classList.contains('centerFocus')) eTask.focus();
  } finally { bSending = false; }
}
byId('composer').onsubmit = oEvent => { oEvent.preventDefault(); send(false).catch(o => showError(o.message)); };
listen(byId('stopTurn'), 'click', async () => {
  if (!oDetail?.busy || oDetail.id !== sId) return;
  await api('stop', { runId: oDetail.runId });
  await detail();
});
listen(byId('rollbackTurn'), 'click', async () => {
  if (!oDetail || oDetail.id !== sId || oDetail.busy || !oDetail.canRollback) return;
  const eBtn = byId('rollbackTurn');
  eBtn.disabled = true;
  try {
    const oRes = await api('rollback');
    if (oRes.removed) {
      await index();
      await reset(oRes.project || sProject, false);
    } else {
      await index();
      await detail();
    }
    byId('task').value = oRes.prompt || '';
    rememberChatInput();
    restoreAttachments(oRes.images, oRes.files);
    focusComposer();
    notice('Turn rolled back and prompt returned to the composer.');
  } finally {
    eBtn.disabled = false;
  }
});
listen(byId('babysit'), 'change', async () => {
  if (sId && !draftKey) {
    try { await api('babysit', { babysit: byId('babysit').checked }); }
    catch (error) { byId('babysit').checked = !byId('babysit').checked; throw error; }
  }
});
// ---- Composer prompt history ----
function rememberPrompt(sText) {
  const sTrimmed = sText.trim();
  if (!sTrimmed) return;
  // Deduplicate against the most recent entry, keep the last ten, newest first.
  const aRest = aPromptHistory.filter(s => s !== sTrimmed);
  aRest.unshift(sTrimmed);
  aPromptHistory.splice(0, aRest.length, ...aRest);
  aPromptHistory.length = Math.min(aPromptHistory.length, 10);
  localStorage.setItem('thinloop.prompts', JSON.stringify(aPromptHistory));
  iHistoryIndex = -1;
}

function browsePromptHistory(oEvent) {
  const eTask = byId('task');
  // Start browsing only from a blank composer; keep browsing while the recalled prompt is unedited.
  if ((eTask.value !== '' && iHistoryIndex < 0) || !aPromptHistory.length) return false;
  if (oEvent.key === 'ArrowUp') {
    oEvent.preventDefault();
    iHistoryIndex = Math.min(iHistoryIndex + 1, aPromptHistory.length - 1);
  } else if (oEvent.key === 'ArrowDown') {
    if (iHistoryIndex < 0) return false;
    oEvent.preventDefault();
    iHistoryIndex--;
    if (iHistoryIndex < 0) { eTask.value = ''; return true; }
  } else return false;
  eTask.value = aPromptHistory[iHistoryIndex] ?? '';
  // Put the cursor at the start so a further ArrowUp moves through older entries.
  eTask.setSelectionRange(0, 0);
  return true;
}

async function queueOnDraft(sKey, sQueuedText, aImgs = [], aFiles = []) {
  const oProfile = currentProfile();
  const sModel = byId('model').value;
  const oSelection = oProfile && sModel ? { provider: oProfile.id, model: sModel, effort: byId('effort').value } : {};
  await api('draft-queue', { key: sKey, task: sQueuedText, ...oSelection,
    ...(aImgs?.length && { images: aImgs }), ...(aFiles?.length && { files: aFiles }) });
  await index();
  renderQueue();
}
function openDraftQueueDialog() {
  const eQueued = element('textarea');
  eQueued.rows = 4;
  eQueued.placeholder = 'Follow-up prompt to run after this draft…';
  dialog('Queue prompt after draft', eQueued, button('Queue prompt', async () => {
    const sText = eQueued.value.trim();
    if (!sText) throw new Error('Enter a prompt first.');
    await saveDraft(draftRunAt);
    await queueOnDraft(draftKey, sText);
    closeDialog();
    notice('Prompt queued after draft.');
  }));
  eQueued.focus();
}
byId('task').onkeydown = oEvent => {
  if (usesMobileComposer() && oEvent.key === 'Enter' && !oEvent.ctrlKey) {
    if (!oEvent.isComposing) closePicker();
    return; // The textarea inserts a newline using the native keyboard behavior.
  }
  if (interceptKeys(oEvent)) return;
  if (browsePromptHistory(oEvent)) return;
  if (oEvent.key === 'Enter' && !oEvent.shiftKey && !oEvent.isComposing) {
    oEvent.preventDefault();
    if (oEvent.ctrlKey && draftKey) { openDraftQueueDialog(); return; }
    // The first prompt has no conversation to queue into: Ctrl+Enter saves it as a draft instead.
    if (oEvent.ctrlKey && !sId) queueFirstPromptDraft().catch(error => showError(error.message));
    else send(oEvent.ctrlKey).catch(o => showError(o.message));
  }
};

// Ctrl+Enter on the first prompt behaves like the Draft button: save and clear the composer.
async function queueFirstPromptDraft() {
  const sText = byId('task').value;
  if (!sText.trim()) return;
  if (!sProject) throw new Error('Choose a project folder first.');
  await saveDraft(draftRunAt);
  clearChatInput(sId);
  await reset(sProject, false);
  notice('Saved to Drafts.');
}

document.addEventListener('pointerdown', event => {
  if (!event.target.closest('#popup, #task')) closePicker();
});
byId('task').oninput = () => { iHistoryIndex = -1; rememberChatInput(); void applyPickerTrigger().catch(o => showError(o.message)); };
byId('task').addEventListener('keyup', oEvent => {
  if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(oEvent.key)) return;
  if (oEvent.key === 'ArrowLeft' || oEvent.key === 'ArrowRight' || oEvent.key === 'Home' || oEvent.key === 'End') {
    void applyPickerTrigger().catch(o => showError(o.message));
  }
});
byId('task').onpaste = oEvent => { void acceptPaste(oEvent).catch(o => showError(o.message)); };
// Dragging images or any file onto the canvas/composer attaches them into context.
function hasDraggedFiles(oEvent) {
  const aTypes = [...(oEvent.dataTransfer?.types ?? [])];
  return aTypes.includes('Files') || (oEvent.dataTransfer?.files?.length ?? 0) > 0;
}
function extractDroppedFiles(oDataTransfer) {
  if (oDataTransfer?.files?.length) return [...oDataTransfer.files];
  if (oDataTransfer?.items?.length) {
    return [...oDataTransfer.items].filter(oItem => oItem.kind === 'file').map(oItem => oItem.getAsFile()).filter(Boolean);
  }
  return [];
}
let iDragDepth = 0;
function setComposerDragOver(bActive) {
  byId('composer').classList.toggle('dragOver', bActive);
}
// Prevent the browser from navigating away if a file is dropped anywhere in the window.
window.addEventListener('dragover', oEvent => {
  if (!hasDraggedFiles(oEvent)) return;
  oEvent.preventDefault();
  if (oEvent.dataTransfer) oEvent.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('drop', oEvent => {
  if (!hasDraggedFiles(oEvent)) return;
  oEvent.preventDefault();
  iDragDepth = 0;
  setComposerDragOver(false);
});
const eDropTarget = byId('canvas');
eDropTarget.addEventListener('dragenter', oEvent => {
  if (!hasDraggedFiles(oEvent)) return;
  oEvent.preventDefault();
  iDragDepth++;
  setComposerDragOver(true);
});
eDropTarget.addEventListener('dragover', oEvent => {
  if (!hasDraggedFiles(oEvent)) return;
  oEvent.preventDefault();
  if (oEvent.dataTransfer) oEvent.dataTransfer.dropEffect = 'copy';
  setComposerDragOver(true);
});
eDropTarget.addEventListener('dragleave', oEvent => {
  if (!hasDraggedFiles(oEvent)) return;
  iDragDepth = Math.max(0, iDragDepth - 1);
  if (!iDragDepth) setComposerDragOver(false);
});
eDropTarget.addEventListener('drop', oEvent => {
  const aFiles = extractDroppedFiles(oEvent.dataTransfer);
  iDragDepth = 0;
  setComposerDragOver(false);
  if (!aFiles.length) return;
  oEvent.preventDefault();
  oEvent.stopPropagation();
  void (async () => {
    for (const oFile of aFiles) await attachDroppedFile(oFile);
  })().catch(o => showError(o.message));
});
byId('composer').addEventListener('click', oEvent => {
  if (oEvent.target === oEvent.currentTarget) byId('task').focus();
});
listen(byId('new'), 'click', () => reset());
// Sidebar unread filter: show only completed conversations not seen yet.
function renderUnreadFilter() {
  const eBtn = byId('unreadFilter');
  if (!eBtn) return;
  eBtn.setAttribute('aria-pressed', String(bUnreadOnly));
  const count = unseenCount();
  eBtn.dataset.badge = bUnreadOnly ? '' : String(count || '');
  byId('markAllRead').disabled = !count;
}
byId('unreadFilter').onclick = () => {
  clearCleanupPreview();
  bUnreadOnly = !bUnreadOnly;
  savePreference('unreadOnly', bUnreadOnly);
  renderUnreadFilter();
  if (mailboxFolder === 'Projects') renderIndex();
  queueSearch();
};
byId('markAllRead').onclick = () => {
  const unread = inboxChats().filter(isUnseenCompleted);
  if (!unread.length) return;
  dialog('Mark all as read?', element('p',
    `Mark ${conversationCount(unread.length)} in the Inbox as read?`),
  button('Cancel', closeDialog), button('Mark all as read', () => {
    unread.forEach(markChatSeen);
    saveSeenCompleted();
    closeDialog();
    renderIndex();
    queueSearch();
    notice(`Marked ${conversationCount(unread.length)} as read.`);
  }));
};
async function switchProjectPreservingDraft(project) {
  if (!project) return;
  const sDraft = byId('task').value;
  const setup = byId('setup').checked;
  const key = draftKey, runAt = draftRunAt, afterConversationId = draftAfterConversationId, images = aAttachments, files = aFileAttachments, babysit = byId('babysit').checked;
  await reset(project, false);
  byId('setup').checked = setup;
  byId('task').value = sDraft;
  draftKey = key; draftRunAt = runAt; draftAfterConversationId = afterConversationId; aAttachments = images; aFileAttachments = files; byId('babysit').checked = babysit;
  renderScheduleButton(); renderAttachments();
}
async function chooseFolder(purpose, eTrigger = byId('project')) {
  const eText = eTrigger === byId('project') ? byId('projectPath') : eTrigger;
  const sLabel = eText.textContent;
  eTrigger.disabled = true;
  eText.textContent = 'Choosing folder…';
  try { return await api('choose-folder', { purpose }); }
  finally { eTrigger.disabled = false; eText.textContent = sLabel; }
}
function projectOptionButton(sFolder) {
  const eOption = button('', async () => {
    closeDialog();
    await switchProjectPreservingDraft(sFolder);
  });
  eOption.className = 'projectOption';
  eOption.setAttribute('aria-current', String(sFolder === sProject));
  eOption.title = sFolder;
  eOption.append(element('strong', projectName(sFolder)), element('small', sFolder));
  return eOption;
}
function addProjectButton() {
  const eAdd = button('+ Add new project…', async () => {
    const { project } = await chooseFolder(undefined, eAdd);
    if (!project) return;
    await index();
    closeDialog();
    await switchProjectPreservingDraft(project);
  });
  eAdd.className = 'projectOption projectAdd';
  return eAdd;
}
function openProjectDialog() {
  const eFilter = input('search');
  eFilter.placeholder = 'Filter by name or folder…';
  eFilter.setAttribute('aria-label', 'Filter projects by name or folder');
  eFilter.className = 'projectFilter';
  const eList = element('div');
  eList.className = 'projectList';
  const eAdd = addProjectButton();
  function renderProjectOptions() {
    const sQuery = eFilter.value.trim().toLowerCase();
    const aItems = oState.projects.filter(s => projectMatches(projectName(s), s, sQuery)).map(projectOptionButton);
    if (!oState.projects.length) {
      eList.replaceChildren(
        Object.assign(element('p', 'No projects in Thinloop yet.'), { className: 'empty' }), eAdd);
      return;
    }
    eList.replaceChildren(...(aItems.length ? aItems : [
      Object.assign(element('p', 'No projects match that filter.'), { className: 'empty' })
    ]), eAdd);
  }
  eFilter.oninput = renderProjectOptions;
  renderProjectOptions();
  dialog('Choose project', eFilter, eList);
  eFilter.focus();
}
listen(byId('project'), 'click', openProjectDialog);
let oSavingDraft;
async function saveDraft(runAt = null) {
  if (bSending) throw new Error('Wait for the message to finish sending.');
  if (oSavingDraft) return oSavingDraft;
  oSavingDraft = persistDraft(runAt);
  try { return await oSavingDraft; } finally { oSavingDraft = null; }
}
async function persistDraft(runAt) {
  const files = attachmentFiles();
  const result = await api('draft', { project: sProject, id: sId, key: draftKey, task: byId('task').value,
    provider: byId('provider').value, model: byId('model').value, effort: byId('effort').value, babysit: byId('babysit').checked,
    setup: !sId && byId('setup').checked, runAt, afterConversationId: draftAfterConversationId, images: attachmentUrls(), ...(files.length && { files }) });
  draftKey = result.key;
  draftRunAt = result.runAt ?? null;
  draftAfterConversationId = result.afterConversationId ?? null;
  renderScheduleButton();
  await index();
}
async function autosave() {
  if (sId && !draftKey) { rememberChatInput(sId); return; }
  if (sProject && byId('task').value.trim()) await saveDraft(draftRunAt);
}
function renderScheduleButton() {
  const active = Boolean(draftAfterConversationId);
  byId('schedule').textContent = draftRunAt || active ? 'Unschedule' : 'Schedule';
  const trigger = byId('conversationTrigger');
  trigger.hidden = !active;
  trigger.textContent = active ? `Starts after: ${conversationTriggerLabel(draftAfterConversationId)}` : '';
  trigger.title = draftAfterConversationId ?? '';
  const submit = byId('sendPrompt');
  submit.classList.toggle('triggeredSend', active);
  submit.textContent = active ? 'Queue' : '↑';
  submit.title = active ? 'Queue to start after the conversation finishes' : 'Send';
  submit.setAttribute('aria-label', submit.title);
}
listen(byId('draft'), 'click', async () => {
  await saveDraft(draftRunAt);
  clearChatInput(sId); await reset(sProject, false);
  notice('Saved to Drafts.');
});
listen(byId('schedule'), 'click', async () => {
  if (draftAfterConversationId) {
    const previous = draftAfterConversationId;
    draftAfterConversationId = null;
    try { if (draftKey) await saveDraft(null); }
    catch (error) { draftAfterConversationId = previous; throw error; }
    renderScheduleButton();
    notice('Start-after trigger removed.');
    return;
  }
  if (draftRunAt) {
    await saveDraft(null);
    notice('Schedule cancelled. The draft stays in Drafts.');
    return;
  }
  const time = input('datetime-local');
  const source = input('text');
  source.placeholder = 'Paste a conversation ID';
  const setTrigger = button('Use conversation trigger', () => {
    const id = source.value.trim().toLowerCase();
    const bKnown = oState.chats.some(chat => chat.id === id) ||
      (oState.drafts ?? []).some(draft => !draft.id && draft.key === id);
    if (!bKnown || (draftKey && id === draftKey)) throw new Error('Paste the ID of an available conversation or draft.');
    draftAfterConversationId = id;
    renderScheduleButton();
    closeDialog();
    byId('task').focus();
  });
  dialog('Schedule draft', field('Run at (local time)', time), element('p', 'ThinLoop will dispatch the draft while the local server is running.'),
    button('Schedule prompt', async () => {
      const when = new Date(time.value).getTime();
      if (!(when > Date.now())) throw new Error('Choose a future time.');
      await saveDraft(when);
      clearChatInput(sId); await reset(sProject, false);
      notice('Prompt scheduled.');
    }),
    ...(!sId ? [field('Or start after a conversation finishes', source), setTrigger] : []));
});
function scheduledTime(runAt) {
  const date = new Date(runAt);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}
function conversationTriggerLabel(id) {
  const chat = oState.chats.find(item => item.id === id);
  if (chat) return chat.title;
  const draft = (oState.drafts ?? []).find(item => !item.id && item.key === id);
  return draft ? triggerSourceTitle(draft) : id;
}
function draftButton(draft) {
  const prefix = draft.afterConversationId ? `↳ After ${conversationTriggerLabel(draft.afterConversationId)}` : draft.runAt ? `◷ Scheduled ${scheduledTime(draft.runAt)}` : '✎ Draft';
  const main = button(`${prefix} · ${draft.task.slice(0, 70)}${draft.error ? ` · ${draft.error}` : ''}`, async () => {
    closeConversationMenu();
    if (draftKey === draft.key) { closeDialog(); showMobileChat(); byId('task').focus(); return; }
    const detail = (draft.imageCount || draft.fileCount) && !draft.images && !draft.files
      ? await api('draft-detail', { key: draft.key }) : draft;
    await autosave();
    if (draft.id && oState.chats.some(chat => chat.id === draft.id)) await selectChat(draft.id, false);
    else await reset(draft.project, false);
    byId('setup').checked = Boolean(draft.setup);
    draftKey = draft.key;
    draftRunAt = draft.runAt ?? null;
    draftAfterConversationId = draft.afterConversationId ?? null;
    if (draft.id && oNarrow.matches) selectMobileTab(mobileComposeTabId);
    restoreSelection(draft);
    renderPicker(); checkSelectedProvider();
    byId('task').value = draft.task; byId('babysit').checked = draft.babysit;
    restoreAttachments(detail.images, detail.files);
    renderScheduleButton();
    renderQueue();
    if (mailboxFolder === 'Drafts') mailbox('Drafts');
    byId('task').focus();
  });
  main.className = 'mailMain';
  const remove = button('🗑', async () => {
    await api('discard-draft', { key: draft.key });
    if (draftKey === draft.key) {
      draftKey = ''; draftRunAt = null; draftAfterConversationId = null;
      byId('task').value = ''; byId('babysit').checked = false;
      clearAttachments(); closePicker();
      renderScheduleButton();
      notice('Draft deleted.');
    }
    await index();
  });
  remove.className = 'mailAction';
  remove.title = 'Delete this draft';
  remove.setAttribute('aria-label', 'Delete this draft');
  const row = element('div');
  row.className = `draftRow ${draft.error ? 'failed' : draft.runAt || draft.afterConversationId ? 'scheduled' : 'draft'}`;
  const actions = element('div');
  actions.className = 'draftActions';
  actions.append(remove, conversationMenuButton(draft, row, main));
  row.append(main, actions);
  return row;
}

// ---- Sidebar filters: project and prompt text in the active mailbox ----
let iSearchTimer;
let iSidebarSearchRequest = 0;
let sidebarMatches = null;
const eSidebarQuery = byId('searchInput');
const eSidebarResults = byId('searchResults');
const oSidebarProject = searchableProjectPicker({ label: 'Filter mailbox by project', onChange: () => {
  clearCleanupPreview();
  if (mailboxFolder === 'Projects') renderIndex();
  queueSearch();
} });
byId('searchProject').append(oSidebarProject.element);
function projectOptions(aFolders) {
  return [...new Set(aFolders.filter(Boolean))].map(s => ({ value: s, name: projectName(s), folder: s }));
}
function matchesSidebarProject(row) {
  return !oSidebarProject.value || row.project === oSidebarProject.value;
}
function layoutSidebar() {
  const bResults = !eSidebarResults.hidden;
  byId('mailRows').hidden = bResults || mailboxFolder === 'Projects';
  byId('projectTree').hidden = bResults || mailboxFolder !== 'Projects';
}
function renderSearchProject() {
  oSidebarProject.setProjects(projectOptions([
    ...oState.projects, ...oState.chats.map(row => row.project),
    ...(oState.drafts ?? []).filter(row => !row.waiting).map(row => row.project)
  ]));
}
async function runSearch(query, project, folder, request) {
  try {
    const { matches } = await api('search', { query, project, mailbox: folder });
    if (request !== iSidebarSearchRequest) return;
    sidebarMatches = matches;
    renderSidebarMatches();
  } catch (error) {
    if (request !== iSidebarSearchRequest) return;
    sidebarMatches = null;
    eSidebarResults.replaceChildren(Object.assign(element('p', 'Could not search conversations.'), { className: 'empty' }));
    showError(error.message);
  }
}
function renderSidebarMatches() {
  if (!sidebarMatches || eSidebarResults.hidden) return;
  const rows = sidebarMatches.filter(row => !bUnreadOnly || isUnseenCompleted(row)).map(match => {
    const item = element('div');
    item.className = 'searchRow';
    item.setAttribute('aria-current', String(match.id === sId));
    const main = button('', () => selectChat(match.id));
    main.className = 'searchMain';
    main.title = `${match.project}\n${match.snippet}`;
    main.append(element('strong', projectName(match.project)), element('b', match.title), element('small', match.snippet));
    item.append(main, mailboxConversationActions(match, item, main, true));
    return item;
  });
  if (!rows.length) rows.push(Object.assign(element('p', 'No matching conversations.'), { className: 'empty' }));
  eSidebarResults.replaceChildren(...rows);
}
function queueSearch(debounce = false, resetResults = true) {
  clearTimeout(iSearchTimer);
  const request = ++iSidebarSearchRequest;
  const query = eSidebarQuery.value.trim();
  const folder = mailboxFolder;
  if (archiveCleanup || !query || folder === 'Drafts') {
    sidebarMatches = null;
    if (!resetResults && eSidebarResults.hidden) return;
    eSidebarResults.hidden = true;
    eSidebarResults.replaceChildren();
    renderMailbox(folder);
    return;
  }
  if (resetResults || eSidebarResults.hidden) {
    sidebarMatches = null;
    eSidebarResults.replaceChildren(Object.assign(element('p', 'Searching conversations…'), { className: 'empty' }));
    eSidebarResults.hidden = false;
    layoutSidebar();
  }
  const project = oSidebarProject.value;
  iSearchTimer = setTimeout(() => void runSearch(query, project, folder, request), debounce ? 250 : 0);
}
eSidebarQuery.oninput = () => { clearCleanupPreview(); queueSearch(true); };
// Local, monochrome marks inherit both light and dark mailbox themes.
const providerMarks = new Map([
  ['openai-responses', Array.from({ length: 6 }, (_, n) =>
    `<path transform="rotate(${n * 60} 12 12)" d="M8.5 13.98V6.7a5.3 5.3 0 0 1 10-2.45"/>`).join('')],
  ['copilot', `<path d="M3 10V7c0-3 3-5 9-5s9 2 9 5v3l2 2v5l-3 2c-5 4-11 4-16 0l-3-2v-5z"/>
    <path d="M4 5q-1 7 4 6 4 0 4-7 0 7 4 7 5 1 4-6M8 15v2m8-2v2"/>`],
  ['opencode-go', '<path fill="currentColor" fill-rule="evenodd" stroke="none" d="M3 2h18v20H3zM7 6v12h10V6z"/><path fill="currentColor" opacity=".45" stroke="none" d="M7 10h10v8H7z"/>']
]);
// 20 curated fallback icons for projects that do not provide a favicon or logo.
const aProjectFallbackIcons = [
  // 1. Terminal
  '<path d="M4 17l6-5-6-5M12 19h8"/>',
  // 2. Code brackets
  '<path d="M8 6l-5 6 5 6M16 6l5 6-5 6M13 4l-2 16"/>',
  // 3. Rocket
  '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
  // 4. Compass
  '<circle cx="12" cy="12" r="9"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
  // 5. Cube / Package
  '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  // 6. Database
  '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/>',
  // 7. Globe
  '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  // 8. Lightning bolt
  '<polygon points="13 2 4 14 12 14 11 22 20 10 12 10 13 2"/>',
  // 9. Sparkle / Star
  '<path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z"/>',
  // 10. Layers
  '<polygon points="12 3 3 8 12 13 21 8 12 3"/><path d="M3 13l9 5 9-5M3 17.5l9 5 9-5"/>',
  // 11. CPU / Chip
  '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  // 12. Flame
  '<path d="M12 2c.5 3.5-2 5.5-2 8a4 4 0 0 0 8 0c0-3-2-5-2-7 3 2.5 5 5.5 5 9a9 9 0 1 1-18 0c0-4 2.5-7 9-10z"/>',
  // 13. Anchor
  '<circle cx="12" cy="5" r="2.5"/><path d="M12 7.5V21M5 12H2a10 10 0 0 0 20 0h-3M8 10h8"/>',
  // 14. Shield
  '<path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z"/>',
  // 15. Leaf
  '<path d="M20 4c-7 0-14 4-14 14 0 1.5.5 2 2 2 10 0 14-7 14-14 0-1.5-.5-2-2-2z"/><path d="M4 20l8-8"/>',
  // 16. Diamond / Gem
  '<polygon points="6 4 18 4 22 10 12 21 2 10 6 4"/><path d="M2 10h20M12 21L8 10l4-6 4 6-4 11"/>',
  // 17. Wrench
  '<path d="M14.7 6.3a4.5 4.5 0 0 0-6.2 6.2L3 18l3 3 5.5-5.5a4.5 4.5 0 0 0 6.2-6.2l-2.6 2.6-3-3z"/>',
  // 18. Book
  '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/>',
  // 19. Flask / Lab
  '<path d="M9 3h6M10 3v6l-5.5 9A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-3L14 9V3"/><path d="M7.5 15h9"/>',
  // 20. Git branch
  '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7M18 10.5c0 4-3 5.5-12 5.5"/>'
];
function projectFallbackIconIndex(sProjectPath) {
  const key = sProjectPath || '__default__';
  const saved = preferences.projectIcons?.[key];
  if (Number.isInteger(saved) && saved >= 0 && saved < aProjectFallbackIcons.length) return saved;
  const hash = Array.from(key.toLowerCase()).reduce((value, char) => (Math.imul(value, 31) + char.codePointAt(0)) >>> 0, 0);
  return hash % aProjectFallbackIcons.length;
}
function projectFallbackSvg(sProjectPath) {
  const sMark = aProjectFallbackIcons[projectFallbackIconIndex(sProjectPath)];
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${sMark}</svg>`;
}
function projectAvatar(sProjectPath) {
  const eAvatar = element('span');
  eAvatar.className = 'mailAvatar';
  const sName = projectName(sProjectPath) || 'Project';
  eAvatar.title = sProjectPath || sName;
  eAvatar.setAttribute('role', 'img');
  eAvatar.setAttribute('aria-label', sName);
  const sIconUrl = oState.projectIcons?.[sProjectPath];
  if (sIconUrl) {
    const eImg = element('img');
    eImg.className = 'mailAvatarImg';
    eImg.src = sIconUrl;
    eImg.alt = '';
    eImg.onerror = () => { eAvatar.innerHTML = projectFallbackSvg(sProjectPath); };
    eAvatar.append(eImg);
  } else {
    eAvatar.innerHTML = projectFallbackSvg(sProjectPath);
  }
  return eAvatar;
}
function providerStatusIcon(oSelection) {
  const eBadge = element('span');
  eBadge.className = 'providerBadge';
  const oProfile = oState.providers.find(o => o.id === oSelection?.provider);
  const sMark = providerMarks.get(oProfile?.id) ?? '<path d="M3 4h18v13H9l-6 4z"/>';
  eBadge.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${sMark}</svg>`;
  eBadge.title = oProfile ? [oProfile.label, oSelection?.model, oSelection?.effort].filter(Boolean).join(' · ') : 'No saved provider';
  eBadge.setAttribute('role', 'img');
  eBadge.setAttribute('aria-label', eBadge.title);
  return eBadge;
}
function updateMailboxTabs() {
  for (const tab of byId('mailFolders').children) tab.setAttribute('aria-pressed', String(tab.textContent === mailboxFolder));
}
function mailbox(folder) {
  const changed = mailboxFolder !== folder;
  mailboxFolder = folder;
  updateMailboxTabs();
  if (changed) queueSearch();
  else renderMailbox(folder);
}
async function completeMailboxChat(row) {
  await api('mark-complete', { id: row.id });
  if (markChatSeen({ ...row, status: 'Completed' })) saveSeenCompleted();
  await index();
}
function mailboxConversationActions(row, item, main, showComplete) {
  const isArchive = row.archived;
  const action = button(isArchive ? '↩' : '🗄', async () => {
    await api(isArchive ? 'unarchive' : 'archive', { id: row.id });
    await index();
  });
  action.className = 'mailAction';
  action.title = isArchive ? 'Restore to Inbox' : 'Archive conversation';
  if (isArchive && oState.hiddenProjects.includes(row.project)) {
    action.disabled = true;
    action.title = 'Start a new conversation in this project before restoring';
  }
  action.setAttribute('aria-label', action.title);
  const actions = element('div');
  actions.className = 'mailActions';
  if (isArchive) {
    const remove = button('🗑', () => confirmDeleteConversation(row));
    remove.className = 'mailAction danger';
    remove.title = 'Delete archived conversation';
    remove.setAttribute('aria-label', remove.title);
    actions.append(action, remove);
  } else {
    const pin = pinIconButton(aPins.has(row.id), 'conversation', () => {
      toggleChatPin(row.id);
      notice(aPins.has(row.id) ? 'Conversation pinned.' : 'Conversation unpinned.');
    });
    actions.append(action, pin);
    if (showComplete && row.status === 'Needs input') {
      const done = button('✓', () => completeMailboxChat(row));
      done.className = 'mailAction markCompleteBtn';
      done.title = 'Mark conversation as complete';
      done.setAttribute('aria-label', done.title);
      actions.append(done);
    }
  }
  actions.append(conversationMenuButton(row, item, main));
  return actions;
}
function renderMailbox(folder) {
  layoutSidebar();
  const list = byId('mailRows');
  if (list.hidden) {
    renderSidebarMatches();
    return;
  }
  const isDraft = folder === 'Drafts';
  const query = eSidebarQuery.value.trim().toLowerCase();
  const terms = query ? query.split(/\s+/) : [];
  const matchesDraft = row => matchesSidebarProject(row) && terms.every(term => row.task.toLowerCase().includes(term));
  const cleanupPreview = folder === 'Archive' && archiveCleanup;
  const rows = cleanupPreview ? cleanupMatches() : isDraft ? (oState.drafts ?? []).filter(o => !o.waiting && !oState.hiddenProjects.includes(o.project) && matchesDraft(o)) :
    oState.chats.filter(o => matchesSidebarProject(o) &&
      (folder === 'Archive' ? o.archived : !o.archived && !oState.hiddenProjects.includes(o.project)) &&
      (!bUnreadOnly || isUnseenCompleted(o)));
  const isArchive = folder === 'Archive';
  rows.sort(isDraft ? compareDraftRows : isArchive ? (a, b) =>
    Number(aPins.has(b.id)) - Number(aPins.has(a.id)) || b.updated - a.updated :
    (a, b) => compareInboxRows(a, b, aPins, isUnseenCompleted));
  list.setAttribute('aria-label', folder);
  list.replaceChildren(...rows.map(row => {
    const sender = projectName(row.project);
    const subject = (isDraft ? row.task : row.title).split(/\r?\n/, 1)[0];
    const status = isDraft ? row.error || (row.waiting ? 'Waiting for credits' : row.afterConversationId ? `↳ After ${conversationTriggerLabel(row.afterConversationId)}` : row.runAt ? '◷ Scheduled' : '✎ Draft') :
      ({ Working: 'Running', Completed: 'Complete', 'Needs input': 'Input required' }[row.status] || row.status);
    // Status colour flags: live turns and scheduled drafts highlight blue, plain drafts green, failures red.
    const isPinned = !isDraft && !isArchive && aPins.has(row.id);
    const isCompact = isArchive || isPinned;
    const flag = isDraft ? (row.error ? 'failed' : row.waiting ? 'waiting' : row.runAt || row.afterConversationId ? 'scheduled' : 'draft') : statusFlag(row);
    const main = isDraft ? draftButton(row) : chatButton(row);
    if (!isDraft) main.className = 'mailMain';
    const item = element('div');
    item.className = `mailRow${flag ? ` ${flag}` : ''}${isCompact ? ' compact' : ''}`;
    item.title = `${row.project}\n${subject}${isPinned ? '' : `\n${status}`}`;
    item.setAttribute('aria-current', String(isDraft ? draftKey === row.key : sId === row.id));
    const avatar = projectAvatar(row.project);
    const date = new Date(isDraft ? row.updated : isArchive ? row.updated : row.lastResponseAt ?? row.created);
    const time = element('time');
    time.className = 'mailCreated';
    if (Number.isFinite(+date)) {
      time.dateTime = date.toISOString();
      time.title = date.toLocaleString();
      time.textContent = date.toDateString() === new Date().toDateString() ?
        date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
    const eMainTarget = isDraft ? main.querySelector('.mailMain') : main;
    if (isPinned) main.setAttribute('aria-label', `${sender}: ${subject} · ${status}`);
    if (isCompact) {
      const eSender = element('strong');
      eSender.className = 'mailSender';
      const eSenderName = element('span', sender);
      eSenderName.className = 'mailSenderName';
      eSender.append(providerStatusIcon(row.selection), eSenderName);
      eMainTarget.replaceChildren(eSender, element('b', subject));
    } else {
      const eStatus = element('small');
      eStatus.className = 'mailStatus';
      const eStatusText = element('span', status);
      eStatusText.className = 'mailStatusText';
      eStatus.append(providerStatusIcon(isDraft ? row : row.selection), eStatusText);
      if (!isDraft && row.status === 'Needs input') {
        const eDone = element('span', '✓');
        eDone.className = 'markCompleteBtn';
        eDone.setAttribute('role', 'button');
        eDone.setAttribute('tabindex', '0');
        eDone.title = 'Mark as complete';
        eDone.setAttribute('aria-label', 'Mark conversation as complete');
        const markDone = async oEvent => {
          oEvent.preventDefault();
          oEvent.stopPropagation();
          await completeMailboxChat(row);
        };
        eDone.addEventListener('click', oEvent => { markDone(oEvent).catch(oError => showError(oError.message)); });
        eDone.addEventListener('keydown', oEvent => {
          if (oEvent.key === 'Enter' || oEvent.key === ' ') markDone(oEvent).catch(oError => showError(oError.message));
        });
        eStatus.append(eDone);
      }
      if (isDraft && row.runAt && !row.error) {
        const eRunAt = element('time', scheduledTime(row.runAt));
        eRunAt.dateTime = new Date(row.runAt).toISOString();
        eRunAt.title = new Date(row.runAt).toLocaleString();
        eStatusText.append(' ', eRunAt);
        item.title += ` ${eRunAt.textContent}`;
      }
      eMainTarget.replaceChildren(element('strong', sender), element('b', subject), eStatus);
    }
    item.append(avatar, main, time);
    if (!isDraft) item.append(mailboxConversationActions(row, item, main, isPinned));
    return item;
  }));
  if (!rows.length) {
    const filtered = cleanupPreview || oSidebarProject.value || (isDraft && query);
    const empty = isDraft ? (filtered ? 'No matching drafts.' : 'No saved drafts.') : filtered ? 'No matching conversations.' :
      folder === 'Archive' ? 'No archived conversations.' : 'No conversations yet.';
    list.append(Object.assign(element('p', empty), { className: 'empty' }));
  }
}
for (const tab of byId('mailFolders').children) tab.onclick = () => {
  const changed = mailboxFolder !== tab.textContent;
  if (changed) closeConversationMenu();
  clearCleanupPreview();
  mailbox(tab.textContent);
  if (!changed) queueSearch();
};

function confirmDeleteConversation(row) {
  const remove = button('Delete permanently', async () => {
    remove.disabled = true;
    try { await api('delete-conversation', { id: row.id }); }
    finally { remove.disabled = false; }
    clearChatInput(row.id);
    if (aPins.delete(row.id)) savePins();
    closeDialog();
    await index();
    notice('Conversation deleted.');
  });
  remove.className = 'danger';
  dialog('Delete archived conversation?',
    element('p', 'This permanently deletes the transcript and any saved drafts for this conversation. Project files are not affected.'),
    element('strong', row.title), button('Cancel', closeDialog), remove);
}

function conversationCount(count) { return `${count} conversation${count === 1 ? '' : 's'}`; }
function cleanupMatches() {
  return archiveCleanup ? oState.chats.filter(row => matchesArchiveCleanup(row, archiveCleanup)) : [];
}
function clearCleanupPreview() {
  if (archiveCleanup) setMenuCollapsed(preferences.menuCollapsed === true);
  archiveCleanup = null;
  refreshCleanup?.();
}
function confirmArchiveCleanup() {
  const rules = archiveCleanup;
  const matches = cleanupMatches();
  if (!matches.length || matches.some(row => !row.canDelete)) return;
  const ids = matches.map(row => row.id);
  const total = conversationCount(ids.length);
  const remove = button(`Delete ${total}`, async () => {
    remove.disabled = true;
    try {
      const { deleted, error } = await api('archive-cleanup', { rules, ids });
      if (deleted.length) {
        const pinned = deleted.map(id => aPins.delete(id)).some(Boolean);
        if (pinned) savePins();
        deleted.forEach(clearChatInput);
      }
      closeDialog();
      if (deleted.length) notice(`Deleted ${conversationCount(deleted.length)}.`);
      if (error) showError(`Archive cleanup stopped: ${error}`);
    } catch (error) {
      closeDialog();
      showError(error.message);
    } finally {
      await index();
      remove.disabled = false;
    }
  });
  remove.className = 'danger';
  const cancel = button('Cancel', closeDialog);
  cancel.autofocus = true;
  dialog(`Delete ${total}?`, element('p', `Permanently delete ${total} from Archive? Their transcripts and saved drafts will be removed. Project files will not be affected.`), cancel, remove);
}
function cleanupCard() {
  const project = element('select');
  const folders = oState.chats.filter(row => row.archived).map(row => row.project);
  project.append(new Option('All projects', ''), ...projectOptions(folders)
    .sort((a, b) => a.name.localeCompare(b.name) || a.value.localeCompare(b.value))
    .map(({ value, name }) => Object.assign(new Option(name === value ? name : `${name} — ${value}`, value), { title: value })));
  project.value = archiveCleanup?.project || '';
  const date = input('date', archiveCleanup?.date || '');
  const keyword = input('search', archiveCleanup?.keyword || '');
  keyword.placeholder = 'e.g. weekly report';
  const count = element('p');
  count.setAttribute('role', 'status');
  const preview = button('View Archive matches', () => {
    if (!archiveCleanup) applyRules();
    if (!archiveCleanup) return;
    if (oNarrow.matches) byId('openMenu').click();
    else setMenuCollapsed(false);
    byId('mailFolders').querySelector('[aria-pressed=true]')?.focus();
  });
  const remove = button('Delete matches…', confirmArchiveCleanup);
  remove.className = 'danger';
  const clear = button('Clear rules', () => {
    project.value = date.value = keyword.value = '';
    applyRules();
  });
  refreshCleanup = () => {
    const matches = cleanupMatches();
    const blocked = matches.filter(row => !row.canDelete).length;
    const hasRules = Boolean(project.value || date.value || keyword.value.trim());
    count.textContent = archiveCleanup ? `${conversationCount(matches.length)} match${matches.length === 1 ? 'es' : ''} in Archive.${blocked ? ` Wait for ${conversationCount(blocked)} to stop before deleting.` : ''}` :
      hasRules ? 'Preview your rules to see matching conversations.' : 'Choose at least one rule to preview matches.';
    remove.disabled = !matches.length || Boolean(blocked);
    preview.disabled = !hasRules;
    clear.disabled = !project.value && !date.value && !keyword.value;
  };
  function applyRules() {
    const before = date.value && date.validity.valid ? new Date(`${date.value}T00:00:00`).getTime() : null;
    const term = keyword.value.trim().toLowerCase();
    archiveCleanup = project.value || Number.isFinite(before) || term ?
      { project: project.value, date: date.value, before, keyword: term } : null;
    if (archiveCleanup) {
      eSidebarQuery.value = '';
      oSidebarProject.setValue('');
      if (!oNarrow.matches) setMenuCollapsed(false);
      if (mailboxFolder !== 'Archive') mailbox('Archive');
      else queueSearch();
    } else {
      setMenuCollapsed(preferences.menuCollapsed === true);
      queueSearch();
    }
    refreshCleanup();
  }
  project.onchange = date.oninput = keyword.oninput = applyRules;
  const actions = element('div');
  actions.className = 'row cleanupActions';
  actions.append(clear, preview, remove);
  refreshCleanup();
  return section('Clean up', element('p', 'Filter archived conversations by project, last activity before a date, or text in the title. All selected rules must match.'),
    field('Project', project), field('Last activity before', date), field('Keyword in title', keyword), count, actions);
}

// ---- Settings page ----
function section(sTitle, ...aChildren) {
  const eSection = element('section');
  eSection.className = 'card';
  eSection.append(element('h2', sTitle), ...aChildren.filter(Boolean));
  return eSection;
}
function collapsibleSettingsCard(card) {
  const details = element('details');
  details.className = 'settingsCard';
  details.hidden = card.hidden;
  if (card.id) { details.id = card.id; card.removeAttribute('id'); }
  const summary = element('summary');
  const heading = card.firstElementChild;
  summary.append(heading);
  details.append(summary, card);
  return details;
}
function field(sLabel, eInput) {
  const eLabel = element('label', sLabel);
  eLabel.className = 'field';
  if (!eInput.hasAttribute('aria-label')) eInput.setAttribute('aria-label', sLabel);
  eLabel.append(eInput);
  return eLabel;
}
function openSettings() {
  closeDiff();
  closeDialog();
  closePanel();
  byId('terminal').hidden = true;
  if (!bSettings) byId('settingsInner').replaceChildren();
  bSettings = true;
  sModelsProvider ||= currentProfile()?.id ?? '';
  layout(); renderIndex(); void renderSettings();
  byId('settingsView').scrollTop = 0;
}
function closeSettings() {
  bSettings = false;
  clearCleanupPreview();
  refreshCleanup = null;
  queueSearch();
  oSkillDraft = null;
  iSettingsVersion++;
  layout(); renderIndex();
}
byId('settings').onclick = openSettings;
if (byId('searchConversations')) byId('searchConversations').onclick = openConversationSearchPopup;
byId('shutdown').onclick = () => confirmLifecycle(false);
byId('shutdown').hidden = !canManageServer();
function canManageServer() {
  return location.hostname === '127.0.0.1' && Boolean(sToken);
}
let bRequestedClose = false;
function confirmLifecycle(bRestart) {
  const sLabel = bRestart ? 'Restart Thinloop' : 'Shut down Thinloop';
  dialog(sLabel, element('p', bRestart ? 'Restart the local server and open Thinloop in a new window?' :
    'Stop the local server and disconnect all workbench windows?'), button(sLabel, async () => {
    bRequestedClose = true;
    try { await api(bRestart ? 'restart-app' : 'shutdown-app'); }
    catch (error) { bRequestedClose = false; throw error; }
    window.close();
    showClosed(bRestart);
  }));
}
function showClosed(bRestart) {
  const sMessage = bRestart ? 'Thinloop is restarting in a new window. You can close this window.' :
    'Thinloop has shut down. You can close this window.';
  location.replace(URL.createObjectURL(new Blob([sMessage], { type: 'text/plain;charset=utf-8' })));
}
byId('back').onclick = () => {
  closeSettings();
  if (oNarrow.matches) { setMobileView('menu'); byId('settings').focus(); }
};

function vendorCompactionToggle(oProfile) {
  if (!['openai-responses', 'opencode-go', 'copilot'].includes(oProfile.id)) return null;
  const bDefault = oProfile.id !== 'copilot';
  const eCheck = input('checkbox');
  eCheck.checked = typeof oState.coldStartCompaction?.[oProfile.id] === 'boolean'
    ? oState.coldStartCompaction[oProfile.id] : bDefault;
  eCheck.setAttribute('aria-label', `Compact context before quota reset for ${oProfile.label}`);
  eCheck.onchange = async () => {
    const bNext = eCheck.checked;
    eCheck.disabled = true;
    try {
      const oRes = await api('cold-start-compaction', { provider: oProfile.id, enabled: bNext });
      oState.coldStartCompaction = oRes.coldStartCompaction;
      eCheck.checked = Boolean(oRes.coldStartCompaction?.[oProfile.id]);
      notice(`${oProfile.label}: pre-reset compaction ${eCheck.checked ? 'enabled' : 'disabled'}.`);
    } catch (oError) {
      eCheck.checked = !bNext;
      showError(oError.message);
    } finally {
      eCheck.disabled = false;
    }
  };
  const eLabel = element('label');
  eLabel.className = 'inlineCheck';
  eLabel.title = 'Summarize older context only when 1–4% of the subscription allowance remains. No background summaries are run.';
  eLabel.append(eCheck, 'Compact context near quota limit (1–4% left) for cold-start resume');
  return eLabel;
}
function goAccountCard(oProfile) {
  const eCard = element('div');
  eCard.className = 'account';
  const eStatus = element('strong', connectionStatus(oProfile));
  eStatus.dataset.connection = oProfile.id;
  const eLogin = element('div');
  eLogin.id = `login-${oProfile.id}`;
  eLogin.className = 'loginStatus';
  const eRow = element('div');
  eRow.className = 'row';
  eRow.append(button('Sign in with OpenCode', () => pollLogin(oProfile.id).catch(oError => showError(oError.message))));
  eRow.append(button('Use API key', () => goApiKeyDialog(false)));
  if (oState.opencodeGoConnected) eRow.append(button('Disconnect', async () => {
    await api('opencode-go-disconnect');
    oConnections.delete('opencode-go');
    notice('OpenCode Go disconnected.');
    await index();
    if (bSettings) renderSettings();
  }));
  eRow.append(button('Check connection', async () => { await discoverModels(oProfile); renderSettings(); }));
  const eCompact = vendorCompactionToggle(oProfile);
  eCard.append(element('h3', oProfile.label), eStatus, element('p', oProfile.endpoint), eRow, ...(eCompact ? [eCompact] : []), eLogin);
  return eCard;
}
// Option B: paste an OpenCode Go API key; the server validates it first.
function goApiKeyDialog(bOpenKeysPage = false) {
  if (bOpenKeysPage) window.open(oState.opencodeGoKeysUrl, '_blank', 'noopener,noreferrer'); // Kept for future callers.
  const eNote = element('p', 'OpenCode Go keys are created in the OpenCode Console under Settings → Account → Create.');
  const eKey = input('password');
  eKey.autocomplete = 'off';
  eKey.placeholder = 'OpenCode Go API key';
  const eError = element('p');
  eError.className = 'inlineError';
  eError.hidden = true;
  const eSave = button('Save key', async () => {
    eSave.disabled = true;
    eError.hidden = true;
    try { await api('opencode-go-key', { key: eKey.value }); }
    catch (oError) {
      eError.textContent = oError.message;
      eError.hidden = false;
      return;
    } finally { eSave.disabled = false; }
    closeDialog();
    notice('OpenCode Go API key saved.');
    oPicker.provider = 'opencode-go'; savePicker();
    await index();
    await discoverModels(currentProfile());
    if (bSettings) renderSettings();
  });
  dialog('OpenCode Go API key', eNote, field('API key', eKey),
    button('Open the key page', () => window.open(oState.opencodeGoKeysUrl, '_blank', 'noopener,noreferrer')), eError, eSave);
  eKey.focus();
}
function externalLink(sLabel, sUrl) {
  const eLink = element('a', sLabel);
  eLink.href = sUrl;
  eLink.target = '_blank';
  eLink.rel = 'noopener noreferrer';
  return eLink;
}
let bInstallingUpdate = false;
function renderUpdateCard() {
  const eCurrent = byId('updateCard');
  if (eCurrent) {
    const card = collapsibleSettingsCard(updateCard());
    card.open = !card.hidden && (eCurrent.hidden || eCurrent.open);
    eCurrent.replaceWith(card);
  }
}
function updateCard() {
  const oUpdate = oState.update;
  const bTest = oState.updateChannel === 'test';
  const sInstalled = oState.installedVersion;
  const eCard = section('Update');
  eCard.id = 'updateCard';
  eCard.hidden = !sInstalled && oUpdate?.upToDate !== false;
  if (eCard.hidden) return eCard;
  const eRow = element('div');
  eRow.className = 'row';
  if (sInstalled) {
    eRow.append(element('span', `Installed ${sInstalled}`));
    if (canManageServer()) eRow.append(button('Restart Thinloop', () => confirmLifecycle(true)));
  } else if (oUpdate.install === 'global' && canManageServer()) {
    const eUpdate = button(bInstallingUpdate ? 'Updating…' : `Update to ${oUpdate.latest}`, async () => {
      if (bInstallingUpdate) return;
      bInstallingUpdate = true;
      renderUpdateCard();
      try {
        // After a channel switch the update installs the newly selected
        // channel's tag, even when the running version is not older.
        const oResult = await api('update-app');
        oState.installedVersion = oResult.latest;
        notice(oResult.note);
      } finally {
        bInstallingUpdate = false;
        renderUpdateCard();
      }
    });
    eUpdate.disabled = bInstallingUpdate;
    eRow.append(eUpdate);
  }
  eCard.append(element('p', sInstalled ? 'Restart Thinloop to use the installed update.' :
    `Current ${oUpdate.current} → available ${oUpdate.latest}${bTest ? ' (test)' : ''}.` +
    (oUpdate.install === 'npx' ? ' Relaunch with npx @wyattdave/thinloop@latest web to update.' : '')), eRow);
  if (oUpdate?.npmUrl) eCard.append(externalLink('View versions on npm', oUpdate.npmUrl));
  return eCard;
}
function shellCard() {
  // Nothing to configure while Git Bash is active: the card (and its
  // installer button) exists only for the native-PowerShell fallback.
  if (oState.shell === 'bash') return null;
  const eRow = element('div');
  const eInstall = button('Install Git Bash', async () => {
    eInstall.disabled = true;
    eInstall.textContent = 'Downloading and installing Git Bash…';
    try {
      await api('setup-gitbash');
      notice('Git Bash installed. The shell tool now uses it.');
      await index();
    } finally {
      eInstall.disabled = false;
      eInstall.textContent = 'Install Git Bash';
    }
  });
  eRow.append(eInstall);
  return section('Shell', element('p',
    'The shell tool is using native PowerShell because Git Bash was not found. Install Git for Windows per-user (no admin rights needed) to enable the full Git Bash experience.'), eRow);
}
function accountControls(oProfile) {
  if (oProfile.id === 'opencode-go') return goAccountCard(oProfile);
  const eCard = element('div');
  eCard.className = 'account';
  const eStatus = element('strong', connectionStatus(oProfile));
  eStatus.dataset.connection = oProfile.id;
  const eLogin = element('div');
  eLogin.id = `login-${oProfile.id}`;
  eLogin.className = 'loginStatus';
  const eRow = element('div');
  eRow.className = 'row';
  if (oProfile.id === 'copilot' || oProfile.id === 'openai-responses') {
    eRow.append(button(`Sign in with ${oProfile.id === 'copilot' ? 'GitHub' : 'ChatGPT'}`, () => pollLogin(oProfile.id).catch(o => showError(o.message))));
  } else {
    const eKey = input('password');
    eKey.autocomplete = 'off';
    eKey.placeholder = oProfile.hasKey ? 'Replace API key' : 'API key';
    eRow.append(eKey, button('Use key', async () => {
      await api('endpoint-key', { provider: oProfile.id, key: eKey.value });
      eKey.value = '';
      await discoverModels(oProfile);
      renderSettings();
    }));
  }
  eRow.append(button('Check connection', async () => { await discoverModels(oProfile); renderSettings(); }));
  const eCompact = vendorCompactionToggle(oProfile);
  eCard.append(element('h3', oProfile.label), eStatus, element('p', oProfile.endpoint), eRow, ...(eCompact ? [eCompact] : []), eLogin);
  return eCard;
}
// Shared device-code sign-in flow for GitHub, ChatGPT and OpenCode: the code and
// its device page render inline in the account card, exactly the same everywhere.
const oServiceNames = { copilot: 'GitHub', 'openai-responses': 'OpenAI', 'opencode-go': 'OpenCode' };
async function pollLogin(provider) {
  if (oRuns.has(`login-${provider}`)) return;
  const oRun = (async () => {
    const sService = oServiceNames[provider] ?? provider;
    const eLogin = () => byId(`login-${provider}`);
    let oLogin = await api('login', { provider });
    let sCopied = '';
    while (oLogin.status === 'starting' || oLogin.status === 'pending') {
      if (eLogin()) {
        if (oLogin.status === 'pending') {
          const eLink = element('a', `Open the ${sService} device page`);
          eLink.href = oLogin.url; eLink.target = '_blank'; eLink.rel = 'noopener noreferrer';
          const eCode = element('p', `One-time code: ${oLogin.code}`);
          eCode.append(copyIconButton(oLogin.code));
          eLogin().replaceChildren(eCode, eLink);
          if (sCopied !== oLogin.code) {
            sCopied = oLogin.code;
            eLogin().append(element('p', await copyText(oLogin.code) ? 'The code is in your clipboard.' : 'Use the copy icon beside the code.'));
          }
        } else eLogin().textContent = oLogin.message || 'Requesting a device code…';
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
      oLogin = await api('login-status', { provider });
    }
    if (oLogin.status === 'failed') {
      if (eLogin()) eLogin().textContent = oLogin.error;
      return;
    }
    oPicker.provider = provider; savePicker();
    notice(`Signed in to ${sService}.`);
    await index();
    await discoverModels(currentProfile());
    if (bSettings) renderSettings();
  })();
  oRuns.set(`login-${provider}`, oRun);
  try { await oRun; } finally { oRuns.delete(`login-${provider}`); }
}
function modelsCard(oProfile) {
  const oShown = oState.providers.find(o => o.id === sModelsProvider) ?? oProfile;
  const eTabs = element('div');
  eTabs.className = 'chips';
  for (const o of oState.providers) {
    const eTab = button(o.label, () => { sModelsProvider = o.id; renderSettings(); });
    eTab.setAttribute('aria-current', String(o.id === oShown.id));
    eTabs.append(eTab);
  }
  const aModels = modelIds(oShown);
  const eTools = element('div');
  eTools.className = 'row';
  eTools.append(
    button('Select all', () => saveModelVisibility(oShown.id, 'show-all')),
    button('Select none', () => saveModelVisibility(oShown.id, 'hide-listed', { models: aModels })),
    button('Discover models', async () => { await discoverModels(oShown); renderSettings(); }));
  const eList = element('div');
  eList.className = 'modelChoices';
  eList.id = 'modelChoices';
  eList.dataset.provider = oShown.id;
  const hidden = new Set(hiddenModelIds(oShown.id));
  for (const sModel of aModels) {
    const eLabel = element('label');
    const eCheck = input('checkbox');
    eCheck.dataset.model = sModel;
    eCheck.checked = !hidden.has(sModel);
    listen(eCheck, 'change', async () => {
      eCheck.disabled = true;
      try { await saveModelVisibility(oShown.id, 'toggle', { model: sModel, visible: eCheck.checked }); }
      finally {
        eCheck.disabled = false;
        syncModelVisibility();
      }
    });
    const aLevels = oShown.levels?.[sModel];
    eLabel.append(eCheck, document.createTextNode(sModel));
    if (aLevels !== undefined) eLabel.append(element('small', aLevels.length ? aLevels.join(' · ') : 'no reasoning control'));
    eList.append(eLabel);
  }
  if (!aModels.length) eList.append(element('p', 'No models yet. Choose Discover models.'));
  const eCustom = input('text');
  eCustom.placeholder = 'Model ID';
  const eAdd = element('div');
  eAdd.className = 'row';
  eAdd.append(eCustom, button('Add model ID', () => {
    const sModel = eCustom.value.trim();
    if (!sModel || sModel.length > 256) throw new Error('Enter a model ID of up to 256 characters.');
    oPicker.models[oShown.id] = [...new Set([...(oPicker.models[oShown.id] || []), sModel])];
    savePicker(); renderPicker(); renderSettings();
  }));
  return section('Models', element('p', 'Choose which models appear in the composer. Visibility is saved by ThinLoop and shared across browsers. Reasoning levels come from the provider catalog.'), eTabs, eTools, eList, eAdd);
}
function splitSkillBody(sContent) {
  const aMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(sContent);
  return sContent.slice(aMatch ? aMatch[0].length : 0).replace(/^\s*\n/, '');
}
function highlightTextNode(eTarget, sText, aTerms) {
  eTarget.replaceChildren();
  if (!aTerms.length || !sText) { eTarget.textContent = sText || ''; return; }
  const sPattern = aTerms.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const oRe = new RegExp(`(${sPattern})`, 'gi');
  let iLast = 0;
  for (const oMatch of sText.matchAll(oRe)) {
    const iAt = oMatch.index ?? 0;
    if (iAt > iLast) eTarget.append(document.createTextNode(sText.slice(iLast, iAt)));
    eTarget.append(element('mark', oMatch[0]));
    iLast = iAt + oMatch[0].length;
  }
  if (iLast < sText.length) eTarget.append(document.createTextNode(sText.slice(iLast)));
}
function searchResultCopyControl(match) {
  const controls = element('div');
  controls.className = 'searchCardActions';
  const status = element('span');
  status.setAttribute('role', 'status');
  const copy = button('Copy ID', async () => {
    if (await copyConversationId(match.id)) {
      manualCopy.hidden = true;
      status.textContent = 'ID copied.';
    } else {
      status.textContent = 'Copy this ID:';
      manualCopy.hidden = false;
      manualCopy.focus();
      manualCopy.select();
    }
  });
  const manualCopy = input('text', match.id);
  manualCopy.hidden = true;
  manualCopy.readOnly = true;
  manualCopy.setAttribute('aria-label', 'Conversation ID');
  copy.setAttribute('aria-label', `Copy ID: ${triggerSourceTitle(match)}`);
  controls.append(copy, status, manualCopy);
  return controls;
}
function buildConversationSearchContent() {
  const eQuery = input('search', '');
  eQuery.placeholder = 'Search keywords across prompts and responses…';
  eQuery.setAttribute('aria-label', 'Search conversation keywords');

  const oProject = searchableProjectPicker({ label: 'Filter search by project', onChange: () => {
    clearTimeout(iDebounce);
    void executeSearch();
  } });
  oProject.setProjects(projectOptions(oState.projects));

  const eScope = element('select');
  eScope.setAttribute('aria-label', 'Search scope');
  eScope.add(new Option('Prompts & responses', 'all'));
  eScope.add(new Option('Prompts only', 'prompts'));
  eScope.add(new Option('Responses only', 'responses'));

  const eTimeline = element('select');
  eTimeline.setAttribute('aria-label', 'Timeline filter');
  eTimeline.add(new Option('Any time', 'any'));
  eTimeline.add(new Option('Today', 'today'));
  eTimeline.add(new Option('Last 7 days', '7d'));
  eTimeline.add(new Option('Last 30 days', '30d'));
  eTimeline.add(new Option('Last 90 days', '90d'));
  eTimeline.add(new Option('Custom range', 'custom'));

  const eFrom = input('date', '');
  eFrom.setAttribute('aria-label', 'From date');
  const eTo = input('date', '');
  eTo.setAttribute('aria-label', 'To date');
  const eCustomRange = element('div');
  eCustomRange.className = 'row searchDateRow';
  eCustomRange.hidden = true;
  eCustomRange.append(field('From', eFrom), field('To', eTo));

  const eArchived = input('checkbox');
  eArchived.checked = true;
  eArchived.setAttribute('aria-label', 'Include archived conversations');
  const eArchivedLabel = element('label');
  eArchivedLabel.className = 'inlineCheck';
  eArchivedLabel.append(eArchived, 'Include archived');

  const eStatus = element('small', 'Enter keywords or pick a project/timeline filter to search prompts and responses.');
  const eResults = element('div');
  eResults.className = 'importList searchCardResults';

  let iSearchReq = 0;
  let iDebounce = 0;

  function timelineBounds() {
    const sVal = eTimeline.value;
    const oNow = new Date();
    if (sVal === 'today') {
      const oStart = new Date(oNow.getFullYear(), oNow.getMonth(), oNow.getDate());
      return { from: oStart.getTime(), to: null };
    }
    if (sVal === '7d') return { from: Date.now() - 7 * 86400_000, to: null };
    if (sVal === '30d') return { from: Date.now() - 30 * 86400_000, to: null };
    if (sVal === '90d') return { from: Date.now() - 90 * 86400_000, to: null };
    if (sVal === 'custom') {
      const iFrom = eFrom.value ? new Date(`${eFrom.value}T00:00:00`).getTime() : null;
      const iTo = eTo.value ? new Date(`${eTo.value}T23:59:59.999`).getTime() : null;
      return {
        from: Number.isFinite(iFrom) ? iFrom : null,
        to: Number.isFinite(iTo) ? iTo : null
      };
    }
    return { from: null, to: null };
  }

  async function executeSearch() {
    const iReq = ++iSearchReq;
    const sQuery = eQuery.value.trim();
    const { from, to } = timelineBounds();
    const bAnyFilter = Boolean(sQuery || oProject.value || from || to);
    if (!bAnyFilter) {
      eStatus.textContent = 'Enter keywords or pick a project/timeline filter to search prompts and responses.';
      eResults.replaceChildren();
      return;
    }
    eStatus.textContent = 'Searching conversations…';
    try {
      const { matches } = await api('search', {
        query: sQuery,
        project: oProject.value,
        scope: eScope.value,
        includeResponses: eScope.value !== 'prompts',
        includeArchived: eArchived.checked,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        limit: 100
      });
      if (iReq !== iSearchReq) return;
      const aTerms = sQuery ? sQuery.split(/\s+/).filter(Boolean) : [];
      eStatus.textContent = `Found ${matches.length} conversation${matches.length === 1 ? '' : 's'}.`;
      if (!matches.length) {
        eResults.replaceChildren(element('p', 'No matching conversations.'));
        return;
      }
      eResults.replaceChildren(...matches.map(oMatch => {
        const eRow = button('', async () => {
          closeDialog();
          if (bSettings) closeSettings();
          await selectChat(oMatch.id);
        });
        eRow.className = 'searchCardRow';
        eRow.title = `Open conversation in ${oMatch.project}`;
        const eHead = element('div');
        eHead.className = 'importRowHead';
        const eTitle = element('strong', oMatch.title || 'Untitled conversation');
        const eProjBadge = element('span', projectName(oMatch.project));
        eProjBadge.className = 'badge';
        eHead.append(eTitle, eProjBadge);
        if (oMatch.archived) {
          const eArchBadge = element('span', 'Archived');
          eArchBadge.className = 'badge';
          eHead.append(eArchBadge);
        }
        const sWhen = oMatch.updated ? new Date(oMatch.updated).toLocaleString() : '';
        const aMeta = [sWhen, oMatch.hits ? `${oMatch.hits} match${oMatch.hits === 1 ? '' : 'es'}` : ''].filter(Boolean);
        const eMeta = element('small', aMeta.join(' · '));
        const aParts = [eHead, eMeta];
        const aSnips = Array.isArray(oMatch.snippets) && oMatch.snippets.length
          ? oMatch.snippets
          : (oMatch.snippet ? [{ role: 'prompt', text: oMatch.snippet }] : []);
        for (const oSnip of aSnips) {
          const eSnip = element('div');
          eSnip.className = 'searchCardSnippet';
          const eTag = element('span', oSnip.role === 'response' ? 'RESPONSE' : 'PROMPT');
          eTag.className = `searchRoleTag ${oSnip.role === 'response' ? 'roleResponse' : 'rolePrompt'}`;
          const eText = element('span');
          highlightTextNode(eText, oSnip.text, aTerms);
          eSnip.append(eTag, eText);
          aParts.push(eSnip);
        }
        eRow.append(...aParts);
        const card = element('div');
        card.className = 'searchCard';
        card.append(eRow, searchResultCopyControl(oMatch));
        return card;
      }));
    } catch (oError) {
      if (iReq === iSearchReq) {
        eStatus.textContent = oError.message;
        showError(oError.message);
      }
    }
  }

  function scheduleSearch() {
    clearTimeout(iDebounce);
    iDebounce = setTimeout(() => { void executeSearch(); }, 220);
  }

  eTimeline.onchange = () => {
    eCustomRange.hidden = eTimeline.value !== 'custom';
    void executeSearch();
  };
  eQuery.oninput = scheduleSearch;
  eQuery.onkeydown = oEvent => {
    if (oEvent.key === 'Enter') { oEvent.preventDefault(); clearTimeout(iDebounce); void executeSearch(); }
  };
  eScope.onchange = () => { void executeSearch(); };
  eFrom.onchange = () => { void executeSearch(); };
  eTo.onchange = () => { void executeSearch(); };
  eArchived.onchange = () => { void executeSearch(); };

  const eSearchBtn = button('Search', () => { clearTimeout(iDebounce); void executeSearch(); });
  const eClearBtn = button('Clear', () => {
    eQuery.value = '';
    oProject.setValue('');
    eScope.value = 'all';
    eTimeline.value = 'any';
    eFrom.value = '';
    eTo.value = '';
    eCustomRange.hidden = true;
    eArchived.checked = true;
    void executeSearch();
  });

  const eQueryRow = element('div');
  eQueryRow.className = 'row searchQueryRow';
  eQueryRow.append(eQuery, eSearchBtn, eClearBtn);

  const eFilters = element('div');
  eFilters.className = 'row searchFilterRow';
  eFilters.append(oProject.element, eTimeline, eScope, eArchivedLabel);

  const eWrap = element('div');
  eWrap.className = 'searchDialogBody';
  eWrap.append(
    element('p', 'Find conversations by keywords across both prompts and model responses, filtered by project and date range. Space-separated words all match within a conversation.'),
    eQueryRow,
    eFilters,
    eCustomRange,
    eStatus,
    eResults
  );
  return { element: eWrap, focus: () => eQuery.focus() };
}
function openConversationSearchPopup() {
  const oSearch = buildConversationSearchContent();
  dialog('Search conversations', oSearch.element);
  oSearch.focus();
}
function portabilityCard() {
  const aProjects = oState.projects ?? [];
  const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';

  // ---- Export section ----
  const eExportScope = element('select');
  eExportScope.setAttribute('aria-label', 'Project to export');
  eExportScope.add(new Option('All projects (export everything)', ''));
  for (const sProj of aProjects) eExportScope.add(new Option(`${projectName(sProj)} (${sProj})`, sProj));

  const eIncludeArchived = input('checkbox');
  eIncludeArchived.checked = true;
  eIncludeArchived.setAttribute('aria-label', 'Include archived conversations in export');
  const eArchivedWrap = element('label');
  eArchivedWrap.className = 'inlineCheck';
  eArchivedWrap.append(eIncludeArchived, 'Include archived conversations');

  const eExportStatus = element('small', '');
  const eExportBtn = button('Export conversations (.json)', async () => {
    eExportBtn.disabled = true;
    eExportStatus.textContent = 'Building export…';
    try {
      const sChosenProject = eExportScope.value;
      const bArchived = eIncludeArchived.checked;
      const oBundle = await api('export-conversations', {
        exportProject: sChosenProject,
        includeArchived: bArchived
      });
      const sJson = JSON.stringify(oBundle, null, 2);
      const sDate = new Date().toISOString().slice(0, 10);
      const sFileSuffix = sChosenProject ? slugify(basename(sChosenProject)) : 'all';
      const eLink = element('a');
      eLink.href = URL.createObjectURL(new Blob([sJson], { type: 'application/json' }));
      eLink.download = `thinloop-${sFileSuffix}-${sDate}.json`;
      eLink.click();
      setTimeout(() => URL.revokeObjectURL(eLink.href), 1500);
      const iCount = oBundle.conversations?.length ?? 0;
      const iDrafts = oBundle.drafts?.length ?? 0;
      const sScopeLabel = sChosenProject ? ` from ${projectName(sChosenProject)}` : ' across all projects';
      eExportStatus.textContent = `Exported ${iCount} conversation${iCount === 1 ? '' : 's'}${iDrafts ? ` and ${iDrafts} draft${iDrafts === 1 ? '' : 's'}` : ''}${sScopeLabel}.`;
      notice(eExportStatus.textContent);
    } finally { eExportBtn.disabled = false; }
  });

  const eExportRow = element('div');
  eExportRow.className = 'row';
  eExportRow.append(eExportScope, eExportBtn);

  // ---- Import section (append-only, never overwrites existing conversations) ----
  const eImportStatus = element('small', 'Imports always append — existing conversations are never overwritten (already-imported IDs are skipped).');
  const eFileInput = input('file');
  eFileInput.accept = '.json,.jsonl,application/json';
  eFileInput.hidden = true;
  const eImportFileBtn = button('Import from file…', () => { eFileInput.value = ''; eFileInput.click(); });
  eFileInput.onchange = async () => {
    const oFile = eFileInput.files?.[0];
    if (!oFile) return;
    eImportFileBtn.disabled = true;
    eImportStatus.textContent = `Importing ${oFile.name}…`;
    try {
      const sText = await oFile.text();
      const oRes = await api('import-external-file', {
        filename: oFile.name,
        content: sText,
        targetProject: sProject || aProjects[0] || '',
        onConflict: 'skip'
      });
      await index();
      const sSummary = `Appended ${oRes.imported} conversation${oRes.imported === 1 ? '' : 's'}${oRes.skipped ? `, skipped ${oRes.skipped} already present` : ''}${oRes.failed ? `, ${oRes.failed} failed` : ''}${oRes.draftsImported ? `, ${oRes.draftsImported} draft(s)` : ''} (${oRes.detected || 'JSON'}).`;
      eImportStatus.textContent = sSummary;
      notice(sSummary);
    } catch (oError) {
      eImportStatus.textContent = oError.message;
      showError(oError.message);
    } finally { eImportFileBtn.disabled = false; }
  };

  const eImportRow = element('div');
  eImportRow.className = 'row';
  eImportRow.append(eImportFileBtn, eFileInput);

  // ---- External harness scanner (VS Code, GitHub Copilot, Codex, OpenCode) ----
  const eSource = element('select');
  eSource.setAttribute('aria-label', 'External harness source');
  eSource.add(new Option('All harnesses', 'all'));
  eSource.add(new Option('VS Code (Copilot Chat)', 'vscode'));
  eSource.add(new Option('GitHub Copilot CLI / App', 'copilot'));
  eSource.add(new Option('Codex', 'codex'));
  eSource.add(new Option('OpenCode', 'opencode'));

  const eFilter = input('search', '');
  eFilter.placeholder = 'Filter by title, workspace or model…';
  eFilter.setAttribute('aria-label', 'Filter detected external sessions');

  const eScanStatus = element('small', 'Scan this PC to import conversations from VS Code, GitHub Copilot, Codex, or OpenCode.');
  const eList = element('div');
  eList.className = 'importList';
  const aSelected = new Set();
  let aScanned = [];

  const eImportSelected = button('Import selected (0)', async () => {
    if (!aSelected.size) return;
    eImportSelected.disabled = true;
    eScanStatus.textContent = `Importing ${aSelected.size} session${aSelected.size === 1 ? '' : 's'}…`;
    try {
      const oRes = await api('external-sessions-import', {
        keys: [...aSelected],
        targetProject: sProject || aProjects[0] || ''
      });
      await index();
      aSelected.clear();
      renderScanned();
      const sMsg = `Appended ${oRes.imported} conversation${oRes.imported === 1 ? '' : 's'}${oRes.failed ? ` (${oRes.failed} failed)` : ''}.`;
      eScanStatus.textContent = sMsg;
      notice(sMsg);
    } catch (oError) {
      eScanStatus.textContent = oError.message;
      showError(oError.message);
    } finally { updateImportButton(); }
  });
  eImportSelected.disabled = true;

  function updateImportButton() {
    eImportSelected.textContent = `Import selected (${aSelected.size})`;
    eImportSelected.disabled = aSelected.size === 0;
  }

  function renderScanned() {
    const sQ = eFilter.value.trim().toLowerCase();
    const aVisible = aScanned.filter(o => {
      if (!sQ) return true;
      return (o.title || '').toLowerCase().includes(sQ) ||
        (o.workspace || '').toLowerCase().includes(sQ) ||
        (o.sourceLabel || '').toLowerCase().includes(sQ) ||
        (o.model || '').toLowerCase().includes(sQ);
    });
    if (!aVisible.length) {
      eList.replaceChildren(element('p', aScanned.length ? 'No sessions match that filter.' : 'No external sessions loaded yet.'));
      updateImportButton();
      return;
    }
    eList.replaceChildren(...aVisible.map(oItem => {
      const eRow = element('label');
      eRow.className = 'importRow';
      const eBox = input('checkbox');
      eBox.checked = aSelected.has(oItem.key);
      eBox.onchange = () => {
        if (eBox.checked) aSelected.add(oItem.key);
        else aSelected.delete(oItem.key);
        updateImportButton();
      };
      const eBody = element('div');
      eBody.className = 'importRowBody';
      const eTop = element('div');
      eTop.className = 'importRowHead';
      const eBadge = element('span', oItem.sourceLabel);
      eBadge.className = 'badge';
      const eTitle = element('strong', oItem.title || 'Untitled session');
      eTop.append(eTitle, eBadge);
      const sWhen = oItem.updated ? new Date(oItem.updated).toLocaleString() : '';
      const aMeta = [
        `${oItem.turnCount || 0} turn${oItem.turnCount === 1 ? '' : 's'}`,
        oItem.model || '',
        oItem.workspace ? projectName(oItem.workspace) : 'Current project',
        sWhen
      ].filter(Boolean);
      const eMeta = element('small', aMeta.join(' · '));
      eMeta.title = oItem.workspace || oItem.file || '';
      eBody.append(eTop, eMeta);
      eRow.append(eBox, eBody);
      return eRow;
    }));
    updateImportButton();
  }

  const eScan = button('Scan this PC', async () => {
    eScan.disabled = true;
    eScanStatus.textContent = 'Scanning local harness folders…';
    try {
      const oData = await api('external-sessions-scan', { source: eSource.value, limit: 80 });
      aScanned = oData.sessions ?? [];
      aSelected.clear();
      const oC = oData.counts ?? {};
      eScanStatus.textContent = `Found ${aScanned.length} session${aScanned.length === 1 ? '' : 's'} (VS Code: ${oC.vscode || 0} · Copilot: ${oC.copilot || 0} · Codex: ${oC.codex || 0} · OpenCode: ${oC.opencode || 0}).`;
      renderScanned();
    } catch (oError) {
      eScanStatus.textContent = oError.message;
      showError(oError.message);
    } finally { eScan.disabled = false; }
  });

  eFilter.oninput = renderScanned;

  const eScanControls = element('div');
  eScanControls.className = 'row';
  eScanControls.append(eSource, eScan, eImportSelected);

  return section('Backup & Import',
    element('p', 'Export everything or a single project to a JSON file to move between devices.'),
    eExportRow,
    eArchivedWrap,
    eExportStatus,
    element('hr'),
    element('p', 'Import a ThinLoop backup or external session file (.json / .jsonl). Imported conversations are appended to your existing history.'),
    eImportRow,
    eImportStatus,
    element('hr'),
    element('p', 'Import directly from other harnesses installed on this PC (VS Code Copilot Chat, GitHub Copilot CLI/App, Codex, OpenCode):'),
    eScanControls,
    eFilter,
    eScanStatus,
    eList);
}
function instructionsCard() {
  const eStandards = element('textarea');
  eStandards.id = 'instStandards';
  eStandards.placeholder = 'Added after the system prompt on every turn…';
  const eSetup = element('textarea');
  eSetup.id = 'instSetup';
  eSetup.placeholder = 'Added on the first turn of a new project when Setup is ticked…';
  const eFile = element('small', 'Loading instruction.md…');
  eFile.id = 'instFile';
  const eSave = button('Save instructions', async () => {
    eSave.disabled = true;
    try {
      const oSaved = await api('instructions-save', { codeStandards: eStandards.value, setup: eSetup.value });
      eStandards.value = oSaved.codeStandards;
      eSetup.value = oSaved.setup;
      eFile.textContent = oSaved.file;
      notice('Instructions saved.');
    } finally { eSave.disabled = false; }
  });
  const eRow = element('div');
  eRow.className = 'row';
  eRow.append(eSave);
  return section('Instructions',
    element('p', 'Appended after the system prompt from instruction.md. Both sections start blank, so nothing reaches the model until you add it. Code standards apply to every prompt; Setup is included only on the first turn when the Setup checkbox next to the project picker is ticked.'),
    eFile,
    field('Code standards (all prompts)', eStandards),
    field('Setup (new projects only)', eSetup),
    eRow);
}
function skillsCard() {
  const eScope = element('select');
  eScope.id = 'skillScope';
  eScope.setAttribute('aria-label', 'Skill location');
  eScope.add(new Option('Global (all projects)', 'global'));
  eScope.add(new Option('This project', 'project'));
  eScope.value = oSkillDraft?.scope || 'global';
  const eTools = element('div');
  eTools.className = 'row';
  eTools.append(eScope,
    button('Open skills folder', async () => {
      const { folder } = await api('skills-folder', { scope: eScope.value });
      notice(`Opening in Windows Explorer:\n${folder}`);
    }),
    Object.assign(button('↻', renderSettings), { title: 'Refresh skills', ariaLabel: 'Refresh skills' }),
    button('New skill', () => { oSkillDraft = { scope: eScope.value, name: '', description: '', body: '' }; renderSkills(); }),
    button('Import skill folder', async () => {
      const { folder } = await api('choose-folder', { purpose: 'skill' });
      if (!folder) return;
      await api('skills-import', { scope: eScope.value, folder });
      oPickerCache.clear();
      notice('Skill imported.');
      renderSettings();
    }));
  const eTrust = element('div');
  eTrust.id = 'skillTrust';
  const eBody = element('div');
  eBody.id = 'skillBody';
  eBody.textContent = 'Loading skills…';
  const eEditor = element('div');
  eEditor.id = 'skillEditor';
  return section('Skills', element('p', 'The model sees top-level skills first. A child skill stays hidden until its parent is invoked or read; a manual skill is attached only when you send /skill-name.'), eTools, eTrust, eBody, eEditor);
}
function skillTrustRow() {
  const eTrust = byId('skillTrust');
  if (!eTrust || !oSkills) return;
  eTrust.replaceChildren();
  if (oSkills.projectTrusted) {
    eTrust.append(element('p', `${projectName(sProject)} is trusted: its AGENTS.md and project skills are loaded.`));
    return;
  }
  eTrust.append(element('p', `${projectName(sProject)} is not trusted, so its instructions and project skills are ignored.`),
    button('Trust this project', async () => {
      await api('trust', { value: true });
      notice('Project trusted.');
      renderSettings();
    }));
}
function renderSkills() {
  const eBody = byId('skillBody');
  if (!eBody || !oSkills) return;
  skillTrustRow();
  eBody.replaceChildren();
  if (oSkills.error) eBody.append(element('p', oSkills.error));
  if (!oSkills.skills.length) eBody.append(element('p', 'No skills yet. Create one, or import a folder that contains a SKILL.md.'));
  for (const oSkill of oSkills.skills) {
    // While the editor is open, the list shows only the skill being edited.
    if (oSkillDraft && oSkill.file !== oSkillDraft.file) continue;
    const eRow = element('div');
    eRow.className = 'skillRow';
    const eText = element('div');
    const eTitle = element('strong', oSkill.name);
    eTitle.append(Object.assign(element('span', oSkill.scope === 'global' ? 'Global' : 'Project'), { className: 'badge' }));
    if (oSkill.mode === 'manual') eTitle.append(Object.assign(element('span', 'Manual'), { className: 'badge' }));
    if (oSkill.parent) eTitle.append(element('small', ` · Child of ${oSkill.parent}`));
    eText.append(eTitle, element('div', oSkill.description), element('small', oSkill.file));
    const preview = element('details');
    preview.append(element('summary', 'Instructions'), element('pre', splitSkillBody(oSkill.content)));
    // While this skill is open in the editor below, its instructions preview is redundant.
    if (!oSkillDraft || oSkillDraft.file !== oSkill.file) eText.append(preview);
    const eActions = element('div');
    eActions.className = 'row';
    if (oSkill.editable) {
      eActions.append(button('Edit', () => {
        oSkillDraft = { file: oSkill.file, parent: oSkill.parent, scope: oSkill.scope, name: oSkill.name, description: oSkill.description, body: splitSkillBody(oSkill.content), mode: oSkill.mode };
        renderSkills();
      }));
      const eDelete = button('Delete', async () => {
        if (eDelete.textContent !== 'Confirm delete') { eDelete.textContent = 'Confirm delete'; return; }
        await api('skills-delete', { file: oSkill.file });
        oPickerCache.clear();
        notice(`Deleted skill "${oSkill.name}".`);
        renderSettings();
      });
      eActions.append(eDelete);
    }
    eRow.append(eText, eActions);
    eBody.append(eRow);
  }
  if (oSkillDraft && oSkills.skills.some(o => o.file !== oSkillDraft.file)) {
    eBody.append(Object.assign(element('p', oSkillDraft.file ? 'Other skills are hidden while you edit.' :
      'Skills are hidden while you write a new one.'), { className: 'empty' }));
  }
  renderSkillEditor();
}
function renderSkillEditor() {
  const eEditor = byId('skillEditor');
  if (!eEditor) return;
  eEditor.replaceChildren();
  if (!oSkillDraft) return;
  const bNew = !oSkillDraft.file;
  const parent = element('select');
  parent.add(new Option('None — always visible', ''));
  for (const skill of oSkills.skills) {
    if (skill.file !== oSkillDraft.file) parent.add(new Option(skill.name, skill.name));
  }
  if (oSkillDraft.parent && ![...parent.options].some(option => option.value === oSkillDraft.parent)) {
    parent.add(new Option(`${oSkillDraft.parent} (missing)`, oSkillDraft.parent));
  }
  parent.value = oSkillDraft.parent || '';
  const mode = element('select');
  mode.add(new Option('Normal — advertised to the model', ''));
  mode.add(new Option('Manual — attached only via /', 'manual'));
  mode.value = oSkillDraft.mode || '';
  const eName = input('text', oSkillDraft.name);
  eName.placeholder = 'lowercase-with-hyphens';
  eName.disabled = !bNew;
  eName.oninput = () => { oSkillDraft.name = eName.value.trim(); };
  const eDescription = element('textarea');
  eDescription.value = oSkillDraft.description;
  eDescription.placeholder = 'What does this skill do, and when should it be used?';
  eDescription.oninput = () => { oSkillDraft.description = eDescription.value; };
  const eBody = element('textarea');
  eBody.value = oSkillDraft.body;
  eBody.oninput = () => { oSkillDraft.body = eBody.value; };
  const eButtons = element('div');
  eButtons.className = 'row';
  eButtons.append(button(bNew ? 'Create skill' : 'Save skill', async () => {
    await api('skills-save', { file: oSkillDraft.file, scope: byId('skillScope').value, name: oSkillDraft.name,
      parent: parent.value, mode: mode.value, description: oSkillDraft.description, body: oSkillDraft.body });
    oPickerCache.clear();
    notice(bNew ? 'Skill created.' : 'Skill saved.');
    oSkillDraft = null;
    renderSettings();
  }), button('Cancel', () => { oSkillDraft = null; renderSkills(); }));
  eEditor.append(element('h3', bNew ? 'New skill' : `Edit "${oSkillDraft.name}"`),
    field('Name', eName), field('Parent skill', parent), field('Mode', mode), field('Description', eDescription), field('Instructions (Markdown)', eBody), eButtons);
  if (bNew && !oSkillDraft.name) eName.focus();
}
async function showMobilePairing() {
  const pair = await api('lan-pair');
  const qr = element('img');
  qr.className = 'mobilePairingQr';
  qr.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pair.svg)}`;
  qr.width = qr.height = 216;
  qr.alt = 'Scan this QR code to pair with ThinLoop';
  const url = input('text', pair.url);
  url.readOnly = true;
  const details = element('div');
  details.className = 'mobilePairingDetails';
  details.append(element('p', 'On your phone, join the same Wi-Fi as this PC, then scan this QR code. ThinLoop pairs automatically—no code to type.'),
    qr, element('small', 'Single use · expires in five minutes'), field('Pairing URL', url), copyIconButton(pair.url, 'Copy pairing URL'));
  dialog('Open in mobile browser', details);
}
function remoteCard() {
  const eCard = section('Remote / LAN');
  if (location.hostname !== '127.0.0.1') {
    eCard.append(element('p', 'Paired device. Manage LAN access from Settings on the host PC.'));
    return eCard;
  }
  async function refresh(sAction = 'lan-status', deviceId) {
    const state = await api(sAction, { deviceId });
    const toggle = input('checkbox');
    const enabled = state.enabled || state.savedEnabled;
    toggle.checked = enabled;
    listen(toggle, 'change', async () => {
      toggle.disabled = true;
      try { await refresh(toggle.checked ? 'lan-enable' : 'lan-disable'); }
      finally { toggle.checked = enabled; toggle.disabled = false; }
    });
    const lanLabel = element('label');
    lanLabel.className = 'check';
    lanLabel.append(toggle, 'Enable LAN access (saved on this computer)');
    eCard.replaceChildren(lanLabel);
    if (!state.enabled) {
      if (state.savedEnabled) eCard.append(element('p', 'LAN access is saved but could not start. Turn it off to clear the saved setting.'));
      return;
    }
    eCard.append(element('p', `${state.url} · HTTP is unencrypted. Allow this port only on Private networks in Windows Defender Firewall.`),
      button('Open in mobile browser', showMobilePairing), element('h3', 'Paired Devices'));
    if (!state.devices.length) eCard.append(element('p', 'No paired devices.'));
    for (const device of state.devices) {
      const row = element('p', `${device.label} · ${new Date(device.created).toLocaleString()} `);
      row.append(button('Revoke', () => refresh('lan-revoke', device.id)));
      eCard.append(row);
    }
    eCard.append(button('Refresh devices', () => refresh()), button('Revoke All / Disable LAN', () => refresh('lan-disable')));
  }
  refresh().catch(error => eCard.append(element('p', error.message)));
  return eCard;
}

async function openUsageMetrics() {
  const popup = byId('usageMetricsDialog');
  const body = byId('usageMetricsBody');
  const loading = element('p', 'Reading saved conversation activity…');
  loading.setAttribute('role', 'status');
  body.replaceChildren(loading);
  popup.showModal();
  try {
    const { rows, projectNames } = await api('usage-metrics');
    if (popup.open && body.contains(loading)) body.replaceChildren(usageMetricsView(rows, oState.providers, projectNames));
  } catch (error) {
    if (popup.open && body.contains(loading)) {
      const message = element('p', `Could not load usage metrics: ${error.message}`);
      message.setAttribute('role', 'alert');
      body.replaceChildren(message);
    }
  }
}
byId('closeUsageMetrics').onclick = () => byId('usageMetricsDialog').close();

async function renderSettings() {
  const iVersion = ++iSettingsVersion;
  const eView = byId('settingsInner');
  const oProfile = currentProfile();
  if (!oProfile) {
    eView.replaceChildren(element('h1', 'Settings'), element('p', 'This server predates provider accounts. Stop it, run node .\\cli.js web again and open the printed URL.'));
    return;
  }
  const eAccounts = section('Providers', element('p', 'Sign in to each provider you want to use. Only signed-in providers appear as connected.'));
  for (const o of oState.providers) eAccounts.append(accountControls(o));
  const metrics = button('Usage metrics', openUsageMetrics);
  metrics.id = 'openUsageMetrics';
  eAccounts.append(metrics);
  const eTheme = element('select');
  eTheme.id = 'appearanceTheme';
  eTheme.setAttribute('aria-label', 'Theme');
  for (const s of ['dark', 'light', 'system']) eTheme.add(new Option(s[0].toUpperCase() + s.slice(1), s));
  eTheme.value = preferences.theme || 'dark';
  eTheme.onchange = () => { savePreference('theme', eTheme.value); theme(); };
  const eCheckUpdate = button('Check for updates', async () => {
    eCheckUpdate.disabled = true;
    eCheckUpdate.textContent = 'Checking for updates…';
    try {
      const oStatus = await api('check-update');
      oState.update = oStatus;
      byId('updateDot').hidden = !(oStatus && oStatus.upToDate === false);
      if (oStatus && oStatus.upToDate === false) {
        await renderSettings();
        byId('settingsView').scrollTo({ top: 0, behavior: 'smooth' });
        notice(`Update available: ${oStatus.latest}${oState.updateChannel === 'test' ? ' (test)' : ''}.`);
      } else if (oStatus && oStatus.upToDate === true) {
        notice(`Thinloop ${oStatus.current} is up to date${oState.updateChannel === 'test' ? ' on the test tag' : ''}.`);
      } else {
        notice('Could not determine the latest version from npm.');
      }
    } finally {
      eCheckUpdate.disabled = false;
      eCheckUpdate.textContent = 'Check for updates';
    }
  });
  const early = input('checkbox');
  early.checked = oState.updateChannel === 'test';
  early.disabled = oState.update?.install === 'npx';
  early.setAttribute('aria-label', 'Early Release');
  early.onchange = async () => {
    const bNext = early.checked;
    early.disabled = true;
    try {
      const oResult = await api('update-channel', { enabled: bNext });
      oState.updateChannel = oResult.updateChannel;
      oState.update = await api('check-update');
      byId('updateDot').hidden = !(oState.update && oState.update.upToDate === false);
      // The old installed version may not be the selected channel's release, so
      // it stops counting as installed until that tag's version installs.
      if (oResult.installLatest) oState.installedVersion = null;
      if (oResult.installLatest && oState.update?.install === 'global' && canManageServer()) {
        // Switching channels moves the global install to the selected tag right
        // away, even when the running version is not older than that tag.
        if (bInstallingUpdate) return;
        bInstallingUpdate = true;
        renderUpdateCard();
        try {
          const oInstall = await api('update-app', { channelSwitch: true });
          oState.installedVersion = oInstall.latest;
          notice(oInstall.note);
        } finally {
          bInstallingUpdate = false;
          renderUpdateCard();
        }
      } else if (oResult.installLatest === false) {
        notice(oResult.note);
      } else {
        notice(oResult.updateChannel === 'test' ? 'Early Release enabled. You already have the newest test version.'
          : 'Early Release disabled. The next latest-tag release will offer the update.');
      }
      await renderSettings();
    } catch (oError) {
      early.checked = !bNext;
      showError(oError.message);
      early.disabled = oState.update?.install === 'npx';
    }
  };
  const eEarly = element('label');
  eEarly.className = 'inlineCheck';
  eEarly.append(early, 'Early Release');
  const earlyHint = element('p', 'Install each release from the npm test tag as soon as it is published, instead of waiting for the latest tag. Requires a global install.');
  const earlyRow = element('div');
  earlyRow.className = 'row';
  earlyRow.append(eEarly);
  if (canManageServer() && oState.installedVersion) earlyRow.append(button('Restart Thinloop', () => confirmLifecycle(true)));
  const eAbout = section('About', element('p', `thinloop ${oState.version ?? ''} · Released ${oState.released ?? ''}`),
    eCheckUpdate,
    earlyRow, earlyHint,
    button('Show system prompt', async () => dialog('System prompt', element('pre', (await api('system-prompt', { setup: !sId && byId('setup').checked })).prompt))));
  if (canManageServer()) eAbout.append(button('Restart Thinloop', () => confirmLifecycle(true)));
  const eAboutLinks = element('div');
  eAboutLinks.className = 'row';
  eAboutLinks.append(externalLink('powerdevbox.com', 'https://powerdevbox.com'), externalLink('wyattdave.com', 'https://wyattdave.com'));
  eAbout.append(eAboutLinks);
  const center = input('checkbox');
  center.id = 'appearanceCenter';
  center.checked = preferences.center === true;
  center.onchange = () => { savePreference('center', center.checked); byId('canvas').classList.toggle('centerFocus', center.checked); };
  const eCenter = element('label');
  eCenter.className = 'inlineCheck';
  center.setAttribute('aria-label', 'Center message input while composing');
  eCenter.append(center, 'Center message input while composing');
  const split = input('checkbox');
  split.id = 'appearanceSplit';
  split.checked = preferences.splitView === true;
  split.setAttribute('aria-label', 'Two-column conversation view');
  split.onchange = () => {
    savePreference('splitView', split.checked);
    layout();
    if (split.checked) { renderConversationPanels(); void refreshSplitFileStats(); }
    else if (oDetail && !bThreadRendered) renderThreadFromDetail();
  };
  const eSplit = element('label');
  eSplit.className = 'inlineCheck desktopOnly';
  eSplit.append(split, 'Two-column conversation view (prompts on left, stats/activity & response on right)');
  const summaries = input('checkbox');
  summaries.id = 'reasoningSummaries';
  summaries.checked = preferences.reasoningSummaries !== false;
  summaries.onchange = () => {
    savePreference('reasoningSummaries', summaries.checked);
    refreshReasoningDisplay();
  };
  const summaryLabel = element('label');
  summaryLabel.className = 'inlineCheck';
  summaryLabel.append(summaries, 'Show reasoning summaries');
  const conversationSettings = section('Conversation', summaryLabel, element('p',
    'Show provider reasoning summaries in the activity and work feeds. Turning this off stops requesting optional summaries on new turns without changing reasoning effort. Savings depend on the provider.'));
  const winNotify = input('checkbox');
  winNotify.checked = Boolean(oState.windowsNotifications);
  winNotify.disabled = oState.windowsNotificationsSupported === false;
  winNotify.setAttribute('aria-label', 'Enable Windows notifications');
  winNotify.onchange = async () => {
    const bNext = winNotify.checked;
    winNotify.disabled = true;
    try {
      const oRes = await api('windows-notifications', { enabled: bNext });
      oState.windowsNotifications = Boolean(oRes.windowsNotifications);
      winNotify.checked = oState.windowsNotifications;
      notice(oState.windowsNotifications ? 'Windows notifications enabled.' : 'Windows notifications disabled.');
    } catch (oError) {
      winNotify.checked = !bNext;
      showError(oError.message);
    } finally {
      winNotify.disabled = oState.windowsNotificationsSupported === false;
    }
  };
  const eWinNotify = element('label');
  eWinNotify.className = 'inlineCheck';
  eWinNotify.append(winNotify, 'Show Windows desktop notifications');
  const awakeSelect = element('select');
  awakeSelect.setAttribute('aria-label', 'Keep computer awake');
  awakeSelect.disabled = oState.awakeSupported === false;
  for (const [sValue, sLabel] of [['normal', 'Sleep normally (default)'],
    ['active', 'Stay awake while a conversation is active'], ['scheduled', 'Stay awake for scheduled prompts'],
    ['open', 'Stay awake while the workbench is open']])
    awakeSelect.add(new Option(sLabel, sValue));
  awakeSelect.value = oState.awakeMode ?? 'normal';
  awakeSelect.onchange = async () => {
    const sNext = awakeSelect.value;
    awakeSelect.disabled = true;
    try {
      await api('awake-mode', { mode: sNext });
      oState.awakeMode = sNext;
      notice(sNext === 'normal' ? 'Sleep settings restored.' : 'Keep-awake mode saved.');
    } catch (oError) {
      awakeSelect.value = oState.awakeMode ?? 'normal';
      showError(oError.message);
    } finally {
      awakeSelect.disabled = oState.awakeSupported === false;
    }
  };
  const ePower = section('Power',
    element('p', 'Keep-awake modes only work while plugged in, not on battery. The screen can turn off normally. For scheduled prompts, leave ThinLoop running; it keeps the computer awake while a prompt is waiting or running. Windows still controls manual sleep and lid-close behavior.'),
    field('Keep computer awake', awakeSelect));
  const eNotifications = section('Notifications',
    element('p', 'Status toasts appear in the bottom-right corner when a conversation completes, asks a question, errors, or starts from a schedule. Enable Windows notifications to send the same alerts to Windows Action Center.'),
    eWinNotify);
  const expanded = new Set([...eView.querySelectorAll('.settingsCard[open] > summary')].map(summary => summary.textContent));
  const updateWasVisible = Boolean(eView.querySelector('#updateCard:not([hidden])'));
  const cards = [updateCard(), shellCard(), eAccounts, modelsCard(oProfile), instructionsCard(), skillsCard(),
    section('Appearance', field('Theme', eTheme), eCenter, eSplit), conversationSettings, eNotifications, ePower, cleanupCard(), portabilityCard(), remoteCard(), eAbout].filter(Boolean).map(collapsibleSettingsCard);
  for (const card of cards) card.open = expanded.has(card.firstElementChild.textContent) ||
    (card.id === 'updateCard' && !card.hidden && !updateWasVisible);
  eView.replaceChildren(element('h1', 'Settings'), ...cards);
  const [oInst, oData] = await Promise.all([
    api('instructions-get').catch(oError => ({ file: '', codeStandards: '', setup: '', error: oError.message })),
    api('skills-list').catch(oError => ({ skills: [], projectTrusted: false, error: oError.message }))
  ]);
  if (iVersion !== iSettingsVersion) return;
  const eStandards = byId('instStandards');
  const eSetup = byId('instSetup');
  const eFile = byId('instFile');
  if (eStandards && eSetup && eFile) {
    eStandards.value = oInst.codeStandards ?? '';
    eSetup.value = oInst.setup ?? '';
    eFile.textContent = oInst.error || oInst.file || 'instruction.md';
  }
  oSkills = oData;
  renderSkills();
}

async function localCommand(sTask) {
  if (!sTask.startsWith('/')) return false;
  const [sCommand, ...aArgs] = sTask.split(/\s+/);
  const sArg = aArgs.join(' ');
  switch (sCommand) {
    case '/help': dialog('Commands', element('pre', '/model [ID] · /theme [dark|light|system] · /context · /undo · /skills · /clear · /quit\n/skill-name arguments — load a skill; templates accept $ARGUMENTS, $1, $2…\n@path or @"folder with spaces" — attach a project file or directory listing\n!command — run the workspace shell directly and keep its output in the conversation\n#rule — remember an instruction for this project')); break;
    case '/model':
      if (!sArg) { openSettings(); break; }
      if (![...byId('model').options].some(o => o.value === sArg)) throw new Error('Select this model in Settings first.');
      byId('model').value = sArg; byId('model').onchange(); break;
    case '/theme':
      if (!sArg) { openSettings(); break; }
      if (!['dark', 'light', 'system'].includes(sArg)) throw new Error('Choose dark, light or system.');
      savePreference('theme', sArg); theme(); break;
    case '/context':
      if (!sId) throw new Error('Start a conversation first.');
      dialog('Session context', element('pre', JSON.stringify((await api('context')).messages, null, 2))); break;
    case '/undo':
      if (!sId) throw new Error('No conversation to undo.');
      notice((await api('undo')).notice); await detail(); break;
    case '/mcp': dialog('MCP', element('pre', await api('mcp'))); break;
    case '/clear':
    case '/quit': await reset(sProject, false); break;
    default: return false;
  }
  return true;
}
function sessionActions() {
  const aItems = [];
  if (sId && oDetail) {
    const id = sId;
    const label = () => aPins.has(id) ? 'Unpin conversation' : 'Pin conversation';
    const pin = button(label(), () => {
      toggleChatPin(id);
      pin.textContent = label();
    });
    aItems.push(pin);
  }
  return aItems;
}
// ---- Bottom PowerShell terminal panel ----
function terminalToggle() {
  closeDialog();
  if (byId('terminal').hidden) {
    if (!sProject) return showError('Choose a project first.');
    showTerminal(sProject);
  } else {
    byId('terminal').hidden = true;
    focusComposer();
  }
}
listen(byId('terminalHide'), 'click', terminalToggle);
document.addEventListener('keydown', oEvent => {
  if (byId('terminalViewport').contains(oEvent.target) && oEvent.key.toLowerCase() !== 'j') return;
  if (oEvent.ctrlKey && oEvent.shiftKey && oEvent.key.toLowerCase() === 'f') {
    oEvent.preventDefault();
    openConversationSearchPopup();
  } else if (oEvent.ctrlKey && !oEvent.shiftKey && ['k', 'j'].includes(oEvent.key.toLowerCase())) {
    oEvent.preventDefault();
    if (oEvent.key.toLowerCase() === 'k') byId('searchInput').focus();
    else terminalToggle();
  }
  if (oEvent.key === 'Escape' && bSettings && !byId('dialog').open) closeSettings();
});
byId('workspaceMenu').onclick = () => {
  const launch = button('Launch local', async () => {
    const project = sProject;
    await showPanel('Preview');
    await launchLocalPreview(project);
  });
  launch.className = 'workspaceLaunch';
  launch.disabled = !sProject || !canManageServer();
  launch.title = canManageServer() ? 'Start this workspace and open it in Preview' : 'Available in the local workbench only';
  dialog('Workspace overview', launch,
    ...['Files', 'Changes', 'Git'].map(s => button(s, () => showPanel(s))), button('Terminal · Ctrl J', () => terminalToggle()),
    button('Open in Editor', async () => {
      if (!sFile) { await showPanel('Files'); notice('Select a file, then Open in Editor.'); return; }
      notice(await api('editor', { file: sFile })); closeDialog();
    }),
    button('Open Folder', async () => {
      if (!sFile) { await showPanel('Files'); notice('Select a file or folder, then Open Folder.'); return; }
      notice(await api('open-folder', { file: sFile })); closeDialog();
    }));
};
async function launchLocalPreview(project) {
  previewAddresses.delete(project);
  updatePreview?.({ project, status: 'starting' });
  try { updatePreview?.(await api('local-preview-launch', { project })); }
  catch (error) { updatePreview?.({ project, status: 'error', error: error.message }); }
}
function previewBrowserButton(sFile) {
  const eOpen = button('Open in Preview browser', () => {
    previewAddresses.set(sProject, `/preview?project=${encodeURIComponent(sProject)}&file=${encodeURIComponent(sFile)}`);
    return showPanel('Preview');
  });
  eOpen.title = 'Preview this file in the side panel';
  return eOpen;
}
function preview(eBody, version) {
  const project = sProject;
  const owner = canManageServer();
  const address = element('input');
  address.placeholder = 'http://localhost:3000';
  address.setAttribute('aria-label', 'Local preview URL');
  address.spellcheck = false;
  const frame = element('iframe');
  frame.title = 'Local workspace preview';
  frame.classList.toggle('phone', bPhone);
  frame.referrerPolicy = 'no-referrer';
  let managedUrl = '';
  let displayedUrl;
  function resolve(value) {
    if (value.startsWith('/preview?')) return new URL(value, location.href);
    const url = new URL(value);
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        url.username || url.password || Number(url.port || 80) === Number(location.port || 80)) throw new Error();
    return url;
  }
  function validatedAddress() {
    try { return resolve(address.value.trim()); }
    catch { throw new Error('Enter an HTTP localhost URL on a different port from ThinLoop.'); }
  }
  function display(value, force = false) {
    if (value === displayedUrl && !force) return;
    displayedUrl = value;
    address.value = value;
    if (value) {
      const url = resolve(value);
      // App modules, storage and HMR need their own origin. Legacy file previews must stay opaque.
      frame.setAttribute('sandbox', `allow-scripts allow-forms${url.origin !== location.origin ? ' allow-same-origin' : ''}`);
      frame.src = url.href;
    } else {
      frame.removeAttribute('src');
    }
    frame.hidden = !value;
    empty.hidden = Boolean(value);
    width.disabled = !value;
    open.disabled = !value;
  }
  function reload() {
    const url = validatedAddress();
    const value = url.origin === location.origin ? `${url.pathname}${url.search}${url.hash}` : url.href;
    if (value !== managedUrl) previewAddresses.set(project, value);
    else previewAddresses.delete(project);
    display(value, true);
  }
  listen(address, 'keydown', event => { if (event.key === 'Enter') reload(); });
  listen(address, 'input', () => { open.disabled = !address.value.trim(); });
  const width = button(bPhone ? 'Desktop width' : 'Phone width', () => {
    bPhone = !bPhone;
    frame.classList.toggle('phone', bPhone);
    width.textContent = bPhone ? 'Desktop width' : 'Phone width';
  });
  const open = button('Open in default browser', () => {
    const url = validatedAddress();
    if (owner) return api('local-preview-open', { url: url.href });
    window.open(url.href, '_blank', 'noopener,noreferrer');
  });
  const launch = button('Launch local', () => launchLocalPreview(project));
  launch.className = 'workspaceLaunch';
  const stop = button('Shutdown local', async () => {
    stop.disabled = true;
    try { updatePreview?.(await api('local-preview-shutdown', { project })); }
    catch (error) { stop.disabled = false; throw error; }
  });
  const stateLine = element('small');
  stateLine.className = 'previewState';
  stateLine.setAttribute('role', 'status');
  const logs = element('pre');
  logs.className = 'previewError';
  logs.hidden = true;
  const empty = element('p', owner ? 'Launch this workspace or enter a localhost URL to preview a server you already started.' :
    'Launch and shutdown are available in the local workbench only.');
  empty.className = 'previewEmpty';
  const controls = element('div');
  controls.className = 'previewControls';
  controls.append(launch, stop, width, open);
  const urlRow = element('div');
  urlRow.className = 'previewUrlRow';
  urlRow.append(address, button('Reload', reload));
  const layout = element('div');
  layout.className = 'localPreview';
  layout.append(controls, urlRow, stateLine, logs, empty, frame);
  eBody.replaceChildren(layout);
  const current = () => version === iPanelVersion && project === sProject;
  // API responses and server events may arrive out of order.
  let revision = -1;
  updatePreview = state => {
    if (!current() || state.project !== project || (state.revision ?? revision) < revision) return;
    revision = state.revision ?? revision;
    managedUrl = state.url || '';
    launch.disabled = !owner || !project || ['starting', 'stopping'].includes(state.status);
    stop.disabled = !owner || !['starting', 'running'].includes(state.status);
    stateLine.dataset.status = state.status;
    stateLine.textContent = ({ idle: 'Local server not running', starting: 'Starting local server…', stopping: 'Shutting down local server…',
      running: `Running · ${state.label}`, error: 'Local launch failed' })[state.status];
    logs.textContent = state.error || '';
    logs.hidden = !state.error;
    display(previewAddresses.get(project) ?? managedUrl);
  };
  updatePreview({ project, status: 'idle' });
  if (owner && project) void refreshLocalPreview().catch(error => { if (current()) showError(error.message); });
}
async function refreshLocalPreview() {
  if (sTab !== 'Preview' || byId('panel').hidden || !canManageServer() || !sProject) return;
  updatePreview?.(await api('local-preview-status'));
}
let diffRequest = 0;
function closeDiff() {
  diffRequest++;
  byId('diffView').hidden = true;
  byId('canvas').hidden = bSettings;
}
async function openDiff(file) {
  const request = ++diffRequest;
  const changes = await api('conversation-changes', { file });
  if (request !== diffRequest) return;
  if (bSettings) closeSettings();
  const view = byId('diffView');
  view.replaceChildren(button('← Conversation', closeDiff), element('h2', file));
  for (const { status, patch } of changes) {
    const pre = element('pre');
    for (const line of patch.split('\n')) {
      const row = element('span', line || ' ');
      row.className = ({ '+': 'added', '-': 'removed', '@': 'hunk' })[line[0]] || '';
      pre.append(row);
    }
    view.append(element('small', status), pre);
  }
  view.hidden = false;
  view.scrollTop = 0;
  byId('canvas').hidden = true;
  if (oNarrow.matches) closePanel();
}
function gitMainControls(project, data, panelVersion, branch) {
  const reason = !data.hasOrigin ? 'Add a remote named origin to sync main.' : data.current !== 'main' ?
    'Switch to local main to sync with origin/main.' : '';
  const controls = element('div');
  controls.className = 'gitMainControls';
  const status = element('small', reason || 'Checking origin/main…');
  status.setAttribute('role', 'status');
  controls.append(status);
  const pull = button('Pull from main', () => syncMain(false));
  const push = button('Push to main', () => {
    const confirm = button('Push to main', async () => {
      closeDialog();
      if (!push.disabled && isCurrent()) await syncMain(true);
    });
    dialog('Push to origin/main?', element('p', `Publish the local main commits in ${projectName(project)} to origin/main?`),
      button('Cancel', closeDialog), confirm);
  });
  controls.append(pull, push);
  function isCurrent() { return panelVersion === iPanelVersion && project === sProject && !byId('panel').hidden; }
  async function refreshSyncStatus() {
    pull.disabled = push.disabled = true;
    if (reason || !isCurrent()) return;
    try {
      const { ahead, behind, remoteMissing } = await api('main-sync-status', { project, id: '' });
      if (!isCurrent()) return;
      pull.disabled = !(behind > 0 && ahead === 0) || data.conflicts.length > 0;
      push.disabled = !(ahead > 0 && behind === 0);
      status.textContent = remoteMissing ? 'origin/main does not exist yet.' : ahead && behind ?
        `main has diverged from origin/main (${ahead} ahead, ${behind} behind). Reconcile the branches before syncing.` :
        ahead || behind ? `origin/main · ${ahead} ahead, ${behind} behind${behind && data.conflicts.length ? ' · Resolve conflicts before pulling' : ''}` :
        'Local main and origin/main are up to date.';
    } catch (error) { status.textContent = `Could not check origin/main: ${error.message}`; }
  }
  async function syncMain(pushing) {
    pull.disabled = push.disabled = branch.disabled = true;
    status.textContent = pushing ? 'Pushing to origin/main…' : 'Pulling from origin/main…';
    try {
      notice(await api(pushing ? 'push-main' : 'pull-main', { project, id: '' }));
      if (isCurrent()) await showPanel('Git', true);
    } catch (error) {
      if (!isCurrent()) return;
      status.textContent = error.message;
      await refreshSyncStatus();
      if (isCurrent()) status.textContent = `${error.message} · ${status.textContent}`;
    } finally { branch.disabled = false; }
  }
  void refreshSyncStatus();
  return controls;
}
async function showPanel(sName, refresh = false) {
  if (!refresh) closeDialog();
  const bOpening = byId('panel').hidden;
  sTab = sName; byId('panel').hidden = false;
  byId('sideToggle').setAttribute('aria-expanded', 'true');
  setMobileView('panel');
  if (bOpening && oNarrow.matches) byId('closePanel').focus();
  const iVersion = ++iPanelVersion;
  const eBody = byId('panelBody');
  for (const eTab of byId('tabs').children) eTab.setAttribute('aria-current', String(eTab.textContent === sTab));
  if (sName === 'Preview') { preview(eBody, iVersion); return; }
  updatePreview = undefined;
  if (sName === 'Conversation') {
    eBody.textContent = 'Loading…';
    if (!sId) {
      if (iVersion === iPanelVersion) eBody.replaceChildren(element('p', 'Open a conversation to use these actions.'));
      return;
    }
    try {
      const oData = await api('detail');
      if (iVersion !== iPanelVersion) return;
      const sJson = JSON.stringify(oData.messages, null, 2);
      eBody.replaceChildren();
      for (const [sLabel, fn] of [
        ['View context', async () => dialog('Session context', element('pre', JSON.stringify((await api('context')).messages, null, 2)))],
        ['Copy transcript', async () => { await copyText(sJson); notice('Transcript copied.'); }],
        ['Export JSON', () => {
          const eLink = element('a'); eLink.href = URL.createObjectURL(new Blob([sJson], { type: 'application/json' }));
          eLink.download = `thinloop-${sId}.json`; eLink.click(); setTimeout(() => URL.revokeObjectURL(eLink.href), 1000);
        }]
      ]) {
        const eWrap = element('div');
        eWrap.className = 'panelAction';
        eWrap.append(button(sLabel, fn));
        eBody.append(eWrap);
      }
      for (const eAction of sessionActions()) {
        const eWrap = element('div');
        eWrap.className = 'panelAction';
        eWrap.append(eAction);
        eBody.append(eWrap);
      }
      if (oData.cost != null) eBody.append(element('p', `Conversation estimate: $${oData.cost.toFixed(6)}`));
      if (oData.error) eBody.append(element('p', oData.error));
    } catch (oError) { if (iVersion === iPanelVersion) eBody.textContent = oError.message; }
    return;
  }
  if (!refresh || sName !== 'Usage') eBody.textContent = 'Loading…';
  try {
    if (sName === 'Changes') {
      const files = await api('conversation-changes');
      if (iVersion !== iPanelVersion) return;
      eBody.replaceChildren(button('Refresh', () => showPanel(sName)));
      if (!files.length) eBody.append(element('p', 'No file changes recorded in this conversation.'));
      for (const file of files) {
        const row = button(file, () => openDiff(file));
        row.className = 'changedFile';
        eBody.append(row);
      }
      return;
    }
    const oData = await api(sName === 'Git' ? 'source-control' : sName.toLowerCase(), { file: sFolder });
    if (iVersion !== iPanelVersion) return;
    eBody.replaceChildren();
    if (sName === 'Files') {
      if (sFolder) eBody.append(button('↑ Parent folder', () => { sFolder = sFolder.split(/[\\/]/).slice(0, -1).join('\\'); return showPanel('Files'); }));
      for (const oEntry of oData) {
        const eRow = element('div');
        eRow.append(button(`${oEntry.directory ? '▸' : '·'} ${oEntry.name}`, async () => {
          if (oEntry.directory) { sFolder = oEntry.file; return showPanel('Files'); }
          sFile = oEntry.file;
          const sContent = await api('file', { file: sFile });
          if (iVersion !== iPanelVersion) return;
          const aPreview = /\.(?:html?|svg)$/i.test(oEntry.name) ? [previewBrowserButton(oEntry.file)] : [];
          dialog(oEntry.name,
            button('Open in Editor', async () => notice(await api('editor', { file: oEntry.file }))),
            button('Open Folder', async () => notice(await api('open-folder', { file: oEntry.file }))),
            ...aPreview,
            element('pre', sContent));
        })); eBody.append(eRow);
      }
      if (!oData.length) eBody.append(element('p', 'Empty folder.'));
    } else if (sName === 'Git') {
      const project = sProject;
      async function startFixConflictsConversation(sPrompt) {
        await reset(project, true);
        byId('task').value = sPrompt;
        await send(false);
      }
      const branch = element('select');
      const branches = [...new Set([oData.current, ...oData.branches])];
      branch.replaceChildren(...branches.map(s => new Option(s || 'Detached HEAD', s)));
      listen(branch, 'change', async () => {
        try { await api('branch', { branch: branch.value }); }
        finally { await showPanel('Git'); }
      });
      const message = element('textarea');
      message.rows = 5; message.placeholder = 'Commit message'; message.value = commitMessages.get(project) || '';
      message.oninput = () => commitMessages.set(project, message.value);
      eBody.append(field('Current branch', branch), gitMainControls(project, oData, iVersion, branch), field('Commit message', message),
        button('Commit staged changes', async () => { notice(await api('commit', { message: message.value })); commitMessages.delete(project); await showPanel('Git'); }),
        button('↻ Refresh', () => showPanel('Git')));
      const aConflicts = oData.conflicts ?? [];
      if (aConflicts.length) {
        const eConflictCard = section(`Merge conflicts · ${aConflicts.length}`);
        eConflictCard.classList.add('gitConflictCard');
        const eFixBtn = button('Fix', async () => {
          const sList = aConflicts.map(s => `- ${s}`).join('\n');
          const sPrompt = `Resolve the git merge conflicts in this repository on branch "${oData.current || 'current'}":\n${sList}\n\nInspect each conflicted file, resolve all conflict markers cleanly preserving intended changes from both sides, verify tests/builds pass, and stage the resolved files.`;
          await startFixConflictsConversation(sPrompt);
        });
        eFixBtn.className = 'gitActionBtn gitFixBtn';
        eFixBtn.title = 'Start a new conversation to fix these merge conflicts';
        eConflictCard.append(eFixBtn);
        for (const sFile of aConflicts) {
          eConflictCard.append(element('div', `!　${sFile}`));
        }
        eBody.append(eConflictCard);
      }
      const ePrSlot = section('Pull requests');
      ePrSlot.append(element('small', 'Checking unfetched pull requests…'));
      eBody.append(ePrSlot);
      void api('pull-requests', { project }).then(oPrData => {
        if (iVersion !== iPanelVersion || project !== sProject) return;
        const aPulls = oPrData?.pulls ?? [];
        const aUnfetched = aPulls.filter(o => !o.fetched);
        const aConflictingPrs = aPulls.filter(o => o.hasConflicts);
        if (!oPrData?.available || (!aUnfetched.length && !aConflictingPrs.length)) {
          ePrSlot.remove();
          return;
        }
        const aRows = [];
        if (aUnfetched.length) {
          const eFetchAll = button(`Fetch ${aUnfetched.length} PR${aUnfetched.length === 1 ? '' : 's'}`, async () => {
            eFetchAll.disabled = true;
            eFetchAll.textContent = 'Fetching…';
            try {
              const oRes = await api('fetch-pr', { project, remote: oPrData.remote, number: aUnfetched.map(o => o.number) });
              notice(oRes.message || 'Fetched pull requests.');
              await showPanel('Git');
            } finally {
              eFetchAll.disabled = false;
            }
          });
          eFetchAll.className = 'gitActionBtn';
          aRows.push(eFetchAll);
        }
        for (const oPr of aPulls.filter(o => !o.fetched || o.hasConflicts)) {
          const eLine = element('div');
          eLine.className = 'gitPrRow';
          const eLabel = element('span', `#${oPr.number} ${oPr.title}`);
          eLabel.className = 'gitPrTitle';
          eLabel.title = `#${oPr.number} (${oPr.branch}) · ${oPr.title}`;
          const eBtns = element('span');
          eBtns.className = 'gitPrActions';
          if (!oPr.fetched) {
            const eFetchOne = button('Fetch', async () => {
              eFetchOne.disabled = true;
              try {
                const oRes = await api('fetch-pr', { project, remote: oPrData.remote, number: oPr.number });
                notice(oRes.message || `Fetched PR #${oPr.number}.`);
                await showPanel('Git');
              } finally { eFetchOne.disabled = false; }
            });
            eFetchOne.className = 'gitActionBtn';
            eBtns.append(eFetchOne);
          }
          if (oPr.hasConflicts) {
            const eFixPr = button('Fix', async () => {
              const sPrompt = `Fix the merge conflicts in pull request #${oPr.number} ("${oPr.title}", branch "${oPr.branch}"). Fetch the PR and base branch from ${oPrData.remote}, check out the PR branch, merge or rebase with the base branch, resolve every merge conflict cleanly, and verify tests pass.`;
              await startFixConflictsConversation(sPrompt);
            });
            eFixPr.className = 'gitActionBtn gitFixBtn';
            eFixPr.title = `Start a new conversation to fix conflicts in PR #${oPr.number}`;
            eBtns.append(eFixPr);
          }
          eLine.append(eLabel, eBtns);
          aRows.push(eLine);
        }
        ePrSlot.replaceChildren(Object.assign(element('h2', `Pull requests · ${aUnfetched.length} unfetched${aConflictingPrs.length ? ` · ${aConflictingPrs.length} conflicting` : ''}`), {}), ...aRows);
      }).catch(() => { if (iVersion === iPanelVersion) ePrSlot.remove(); });
      for (const staged of [true, false]) {
        const files = oData.files.filter(row => staged ? ![' ', '?'].includes(row.status[0]) : row.status[1] !== ' ');
        const group = section(`${staged ? 'Staged changes' : 'Changes'} · ${files.length}`);
        if (!staged && files.length) group.append(button('＋ Stage all', async () => { await api('stage'); await showPanel('Git'); }));
        for (const row of files) {
          const line = element('div', `${row.status[staged ? 0 : 1]}　${row.file}`);
          if (!staged) line.append(button('＋ Stage', async () => { await api('stage-file', { file: row.file }); await showPanel('Git'); }));
          group.append(line);
        }
        eBody.append(group);
      }
    } else if (sName === 'Usage') {
      drawUsage(oData);
      if (!oData.length) eBody.append(element('p', 'No signed-in subscriptions.'));
      for (const row of oData) {
        const card = section(row.label);
        const windows = row.id === 'copilot' ? row.windows.filter(window => window.label.toLowerCase() !== 'completions') : row.windows;
        if (!windows.length) card.append(element('p', 'Allowance unavailable'));
        for (const w of windows) {
          card.append(element('strong', `${w.label} · ${w.unlimited ? 'Unlimited' : percent(w.remaining) + ' left'}`));
          if (!w.unlimited && w.remaining !== null) card.append(Object.assign(element('progress'), { max: 100, value: w.remaining }));
          if (w.reset) card.append(element('small', `Resets ${new Date(w.reset).toLocaleString()}`));
        }
        const coding = row.id === 'copilot' && windows.find(window => window.label === 'Coding');
        if (coding && !coding.unlimited && Number.isFinite(coding.remaining)) card.append(copilotAllowanceView(coding));
        eBody.append(card);
      }
      if (oDetail?.cost != null) eBody.append(element('p', `Conversation estimate: $${oDetail.cost.toFixed(6)}`));
    } else {
      eBody.append(button('Refresh', () => showPanel(sName)), element('pre', oData));
    }
  } catch (oError) { if (iVersion === iPanelVersion) eBody.textContent = oError.message; }
}
for (const eTab of byId('tabs').children) listen(eTab, 'click', () => showPanel(eTab.textContent));
byId('closePanel').onclick = () => { closePanel(); byId('sideToggle').focus(); };
listen(byId('sideToggle'), 'click', () => byId('panel').hidden ? showPanel(sTab) : byId('closePanel').click());

let bWindowClosed = false;
let oStream;
let oReader;
let iLastEvent = 0;
let iLastTick = Date.now();
function abortStream() {
  oStream?.abort();
  void oReader?.cancel().catch(() => {});
}
window.addEventListener('pagehide', () => { bWindowClosed = true; abortStream(); }, { once: true });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
function checkConnection(bWake = false) {
  const iNow = Date.now();
  const bSlept = iNow - iLastTick > 15000;
  iLastTick = iNow;
  if (bSlept || (!document.hidden && iNow - iLastEvent > 25000)) {
    abortStream();
    return;
  }
  if (bWake && !document.hidden && iNow - iLastEvent > 5000) {
    void index().then(() => detail()).catch(() => abortStream());
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkConnection(true); });
window.addEventListener('focus', () => checkConnection(true));
window.addEventListener('online', () => abortStream());
setInterval(() => checkConnection(false), 5000);
async function events() {
  let iRetry = 500;
  while (!bWindowClosed) {
    oStream = new AbortController();
    oReader = null;
    iLastEvent = Date.now();
    try {
      const oResponse = await fetch('/events', { signal: oStream.signal, headers: sToken ? { Authorization: `Bearer ${sToken}` } : {} });
      if (oResponse.status === 401) { location.replace('/pair'); return; }
      if (!oResponse.ok) throw new Error('Local connection unavailable.');
      await index(); await detail(); layout();
      void refreshLocalPreview().catch(() => {});
      byId('connectionStatus').hidden = true;
      iRetry = 500;
      let sBuffer = '';
      oReader = oResponse.body.pipeThrough(new TextDecoderStream()).getReader();
      while (true) {
        const { value: sChunk, done } = await oReader.read();
        if (done) break;
        iLastEvent = Date.now();
        sBuffer += sChunk;
        let iEnd;
        while ((iEnd = sBuffer.indexOf('\n\n')) !== -1) {
          const sLine = sBuffer.slice(0, iEnd); sBuffer = sBuffer.slice(iEnd + 2);
          if (!sLine.startsWith('data: ')) continue;
          const o = JSON.parse(sLine.slice(6));
          if (o.type === 'closing') {
            if (!bRequestedClose) showClosed(o.restart); return;
          }
          if (o.type === 'local-preview') { updatePreview?.(o.state); continue; }
          if (o.type === 'toast') { showStatusToast(o); continue; }
          if (o.type === 'refresh' || o.type === 'index') {
            await index();
            if (o.id === sId) {
              await detail();
              if (!oDetail?.busy && sTab === 'Changes' && !byId('panel').hidden) await showPanel(sTab, true);
            }
          } else if (o.id === sId && oDetail && o.sequence > oDetail.sequence) {
            if (oDetail.busy) showActivity(o.type, o.text);
            const oPrevLive = oDetail.live.at(-1);
            if ((o.type === 'text' || o.type === 'summary') && oPrevLive?.type === o.type) oPrevLive.text += o.text;
            else oDetail.live.push({ type: o.type, text: o.text, ...(o.prompt && { prompt: o.prompt }), ...(o.selection && { selection: o.selection }), ...(o.images?.length && { images: o.images }), ...(o.steer && { steer: true, startedAt: o.startedAt }) });
            if (o.steer) {
              oDetail.steerPreview = (oDetail.steerPreview ?? []).slice(1);
              oDetail.steering = oDetail.steerPreview.length;
              renderQueue();
            }
            const sStreamText = o.type === 'user' ? (o.prompt ?? oDetail.currentTurn?.prompt ?? cleanPromptText(o.text ?? '')) : o.text;
            oDetail.sequence = o.sequence;
            const bSplit = usesConversationPanels();
            scheduleStreamRender(bSplit ? null : { type: o.type, text: sStreamText, bContinue: o.type === 'text', images: o.images, selection: o.selection }, bSplit);
            if (bSplit && o.type === 'result') void refreshSplitFileStats();
          }
        }
      }
    } catch (oError) {
      if (!oStream.signal.aborted) console.error('Workbench event loop error:', oError);
      /* Retry a lost connection without discarding the composer. */
    }
    finally {
      const oCurrent = oReader;
      oReader = null;
      void oCurrent?.cancel().catch(() => {});
      oStream.abort();
    }
    if (bWindowClosed) return;
    const eStatus = byId('connectionStatus');
    eStatus.textContent = 'Reconnecting to ThinLoop… If the server was stopped, reopen the ThinLoop shortcut.';
    eStatus.hidden = false;
    await new Promise(resolve => setTimeout(resolve, iRetry));
    iRetry = Math.min(5000, iRetry * 2);
  }
}
function percent(value) { return value == null ? 'Unknown' : `${Number(value.toFixed(1))}%`; }
function copilotAllowanceView(window) {
  if (window?.unlimited) return element('p', 'Coding allowance: Unlimited');
  const usage = window && monthlyAllowance(window);
  if (!usage) return element('p', 'Coding allowance unavailable');
  const percent = value => `${Number(value.toFixed(1))}%`;
  const { actual, expected, difference, position } = usage;
  const pacing = difference < 0 ? 'Using faster' : difference > 0 ? 'Spare quota' : 'On pace';
  const root = element('div');
  root.className = 'copilotAllowance';
  const totals = element('div');
  totals.className = 'copilotAllowanceTotals';
  totals.append(element('span', 'Monthly pacing'), element('span', `${percent(actual)} used · ${percent(expected)} of cycle`));
  const bar = element('div');
  bar.className = 'copilotAllowanceBar';
  bar.dataset.pace = difference < 0 ? 'fast' : difference > 0 ? 'spare' : 'even';
  bar.setAttribute('role', 'meter');
  bar.setAttribute('aria-label', 'Copilot usage versus monthly billing cycle');
  bar.setAttribute('aria-valuemin', '-100');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', difference);
  const paceText = difference ? `${pacing} by ${Number(Math.abs(difference).toFixed(1))} percentage points` : pacing;
  bar.title = `${percent(actual)} used · ${percent(expected)} of cycle · ${paceText}`;
  bar.setAttribute('aria-valuetext', bar.title);
  bar.style.setProperty('--pace-start', `${Math.min(position, 50)}%`);
  bar.style.setProperty('--pace-end', `${Math.max(position, 50)}%`);
  bar.style.setProperty('--pace-position', `${position}%`);
  bar.append(...['Fill', 'Center', 'Marker'].map(part => Object.assign(element('span'), { className: `copilotPace${part}` })));
  const scale = element('div');
  scale.className = 'copilotAllowanceTotals copilotPaceScale';
  scale.setAttribute('aria-hidden', 'true');
  scale.append(element('span', 'Using faster'), element('span', 'On pace'), element('span', 'Spare quota'));
  root.append(totals, bar, scale);
  return root;
}
function drawUsage(rows) {
  usageRows = rows;
  const header = byId('creditSummary');
  const row = rows.find(item => item.id === currentProfile()?.id);
  header.hidden = !row && oDetail?.cost == null;
  // Keep the 5-hour Codex, coding Copilot and rolling Go headlines independent of window order.
  const aWindows = row?.windows.filter(w => Number.isFinite(w.remaining)) ?? [];
  const headline = { 'openai-responses': '5 hour', copilot: 'Coding', 'opencode-go': 'rolling' }[row?.id];
  const oWindow = aWindows.find(w => w.label === headline) ?? (row?.id === 'copilot' ? null : aWindows[0]);
  const allowance = row ? `${row.label} · ${oWindow?.unlimited ? 'Unlimited' : oWindow ? `${percent(oWindow.remaining)} left` : 'Usage unavailable'}` : '';
  header.title = header.textContent = [allowance, oDetail?.cost != null ? `$${oDetail.cost.toFixed(4)}` : ''].filter(Boolean).join(' · ');
}
async function refreshUsage() {
  if (sTab === 'Usage' && !byId('panel').hidden) await showPanel('Usage', true);
  else drawUsage(await api('usage'));
}
byId('canvas').classList.toggle('centerFocus', preferences.center === true);
byId('creditSummary').onclick = () => showPanel('Usage');
void events();
void refreshUsage().catch(() => {});
setInterval(() => refreshUsage().catch(() => {}), 60000);
// Sidebar status flag shared by the mailbox rows and the project tree: live and
// needs-input conversations are blue, waiting for credit reset is orange, failures are red.
function statusFlag(oRow) {
  return runningStatuses.includes(oRow.status) ? 'running' :
    oRow.status === 'Waiting for credits' ? 'waiting' :
    oRow.status === 'Needs input' ? 'attention' :
    oRow.status === 'Failed' ? 'failed' :
    oRow.status === 'Completed' ? (isUnseenCompleted(oRow) ? 'unseenComplete' : 'seenComplete') : '';
}

// Size both rails independently on desktop.
const railSizes = new Map();
function syncRailWidths() {
  for (const [key, resize] of railSizes) if (preferences[key]) resize(preferences[key]);
}
for (const id of ['sidebar', 'panel']) {
  const rail = byId(id);
  const grip = element('div');
  grip.className = 'railGrip';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', `Resize ${id}`);
  const key = `width.${id}`;
  const direction = id === 'sidebar' ? 1 : -1;
  function resize(width) {
    width = Math.round(Math.max(230, Math.min(width, window.innerWidth * 0.45)));
    rail.style.setProperty('--railWidth', width + 'px');
    grip.setAttribute('aria-valuenow', String(width));
  }
  railSizes.set(key, width => { if (!grip.hasPointerCapture(activePointer)) resize(width); });
  let activePointer = -1;
  if (preferences[key]) resize(preferences[key]);
  grip.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const start = event.clientX, width = rail.offsetWidth;
    activePointer = event.pointerId;
    grip.setPointerCapture(event.pointerId);
    grip.onpointermove = move => resize(width + direction * (move.clientX - start));
  };
  grip.onlostpointercapture = () => {
    grip.onpointermove = null;
    activePointer = -1;
    savePreference(key, rail.offsetWidth);
  };
  grip.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    resize(rail.offsetWidth + direction * (event.key === 'ArrowLeft' ? -16 : 16));
    savePreference(key, rail.offsetWidth);
  };
  rail.append(grip);
}
