import WebSocket from 'ws';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
function fakeAwakeController() {
  return { setAwake() {}, isAwake: () => false };
}
import { createSession } from '../core/session.js';
import { workspaceIndex } from '../web/workspace.js';
import { browserOverride, launchWorkbench, openAppWindow, preferredBrowser } from '../web/launch.js';
import { startMenuShortcut } from '../web/startmenu.js';

const exec = promisify(execFile);

test('workbench browser modules parse before the UI initializes', async () => {
  for (const sFile of ['app.js', 'terminal.js', 'archive-cleanup.js', 'copilot-allowance.js', 'metrics.js', 'project-picker.js', 'mailbox.js']) {
    const sPath = fileURLToPath(new URL(`../web/public/${sFile}`, import.meta.url));
    await exec(process.execPath, ['--check', sPath], { windowsHide: true });
  }
});

async function findHeadlessBrowser() {
  if (process.env.THINLOOP_TEST_BROWSER !== undefined) return process.env.THINLOOP_TEST_BROWSER;
  const aCandidates = process.platform === 'win32'
    ? [
        ...['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].map(sKey => process.env[sKey]).filter(Boolean)
          .flatMap(sRoot => [
            path.join(sRoot, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(sRoot, 'Google', 'Chrome', 'Application', 'chrome.exe')
          ])
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  for (const sPath of aCandidates) {
    try { await stat(sPath); return sPath; } catch { /* try next */ }
  }
  return '';
}

test('workbench UI boots in a real browser, toggles unread, previews a site, and navigates mobile conversations', { timeout: 40000 }, async t => {
  const sBrowser = await findHeadlessBrowser();
  if (!sBrowser) { t.skip('No headless Chromium/Edge browser available'); return; }
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-browser-boot-'));
  const project = path.join(home, 'static app');
  await mkdir(project);
  await writeFile(path.join(project, 'index.html'), '<h1>Loading module</h1><script type="module" src="/app.js"></script>');
  await writeFile(path.join(project, 'app.js'), `localStorage.setItem('preview-test', 'ok'); document.querySelector('h1').textContent = 'Static preview module loaded';`);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: '@example/static-app' }));
  const session = await createSession(project, path.join(home, 'sessions'));
  const otherSession = await createSession(home, path.join(home, 'sessions'));
  const mobilePrompts = ['one', 'two', 'three', 'four', 'five'].map(number => `Mobile test prompt ${number}`);
  const mobileResponses = mobilePrompts.map(prompt => prompt.replace('prompt', 'answer'));
  mobileResponses[0] += ' Long response.'.repeat(450);
  const steers = Array.from({ length: 9 }, (_, index) => ({ role: 'user', steer: true, content: 'Steer line ' + (index + 1) }));
  await session.append(mobilePrompts.flatMap((content, index) => [
    { role: 'user', content }, ...(index === 0 ? steers : []), { role: 'assistant', content: mobileResponses[index] }
  ]));
  await session.recordTurn({ userIndex: 1, provider: 'openai-responses', model: 'one', startedAt: 100, finishedAt: 200, inputTokens: 20 });
  await session.recordTurn({ userIndex: 3 + steers.length, provider: 'copilot', model: 'two', startedAt: 200, finishedAt: 300, inputTokens: 10, summary: 'Checked the mobile work feed.' });
  for (const userIndex of [5, 7, 9]) await session.recordTurn({ userIndex: userIndex + steers.length });
  await otherSession.append([{ role: 'user', content: 'Archived test prompt' }, { role: 'assistant', content: 'Done.' }]);
  await otherSession.recordTurn({ provider: 'openai-responses', model: 'three', startedAt: 200, finishedAt: 300, inputTokens: 25 });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({
    projects: [home],
    archived: [path.basename(otherSession.directory)],
    drafts: [
      { key: 'project-draft', project, task: 'First draft\nNeedle in a later line' },
      { key: 'home-draft', project: home, task: 'Second draft with a needle' }
    ]
  }));
  const opened = [];
  const provider = { async *stream({ messages, signal }) {
    if (messages.at(-1).content === 'Mistaken prompt') {
      yield { textDelta: 'Partial text before stop' };
      await delay(30000, null, { signal });
    } else yield { textDelta: 'Revised answer' };
  } };
  const sProfile = path.join(home, 'browser-profile');
  const { url, shutdown } = await startWeb({ home, cwd: project, port: 0, provider, updateStatus: async () => null,
    usage: async () => [{ id: 'copilot', label: 'Copilot', windows: [
      { label: 'Coding', remaining: 35, reset: Date.UTC(2026, 4, 1) }, { label: 'chat', remaining: 75 }, { label: 'completions', remaining: 80 }
    ] }],
    openPreviewBrowser: url => opened.push(url), makeAwakeController: () => fakeAwakeController() });
  let oChild;
  let oSocket;
  t.after(async () => {
    try { oSocket?.close(); } catch { /* ignore */ }
    if (oChild && !oChild.killed) {
      oChild.kill();
      await Promise.race([once(oChild, 'exit'), delay(3000)]);
    }
    await shutdown();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  });
  oChild = spawn(sBrowser, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${sProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,800',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const iDebugPort = await new Promise((resolve, reject) => {
    let sStderr = '';
    const oTimer = setTimeout(() => reject(new Error(`Browser did not expose DevTools port. stderr: ${sStderr}`)), 15000);
    oChild.stderr.on('data', oChunk => {
      sStderr += oChunk.toString();
      const aMatch = sStderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (aMatch) { clearTimeout(oTimer); resolve(Number(aMatch[1])); }
    });
    oChild.once('error', oErr => { clearTimeout(oTimer); reject(oErr); });
    oChild.once('exit', iCode => { clearTimeout(oTimer); reject(new Error(`Browser exited early (${iCode}). stderr: ${sStderr}`)); });
  });
  let oPage;
  for (let i = 0; i < 40; i++) {
    const aTargets = await (await fetch(`http://127.0.0.1:${iDebugPort}/json/list`)).json();
    oPage = aTargets.find(o => o.type === 'page' && o.webSocketDebuggerUrl);
    if (oPage) break;
    await delay(100);
  }
  assert.ok(oPage, 'Expected a page target from headless browser');
  oSocket = new WebSocket(oPage.webSocketDebuggerUrl);
  await once(oSocket, 'open');
  let iNextId = 1;
  const oPending = new Map();
  const aErrors = [];
  oSocket.on('message', sRaw => {
    const oMsg = JSON.parse(sRaw.toString());
    if (oMsg.id && oPending.has(oMsg.id)) {
      const { resolve, reject } = oPending.get(oMsg.id);
      oPending.delete(oMsg.id);
      if (oMsg.error) reject(new Error(oMsg.error.message));
      else resolve(oMsg.result);
    } else if (oMsg.method === 'Runtime.exceptionThrown') {
      const oDet = oMsg.params?.exceptionDetails;
      aErrors.push(oDet?.exception?.description || oDet?.text || 'Uncaught exception');
    } else if (oMsg.method === 'Runtime.consoleAPICalled' && oMsg.params?.type === 'error') {
      aErrors.push((oMsg.params.args ?? []).map(o => o.description || o.value || '').join(' '));
    }
  });
  const cdp = (sMethod, oParams = {}) => new Promise((resolve, reject) => {
    const id = iNextId++;
    oPending.set(id, { resolve, reject });
    oSocket.send(JSON.stringify({ id, method: sMethod, params: oParams }));
  });
  const evalJs = async sExpr => {
    const oRes = await cdp('Runtime.evaluate', { expression: sExpr, returnByValue: true, awaitPromise: true });
    if (oRes.exceptionDetails) throw new Error(oRes.exceptionDetails.exception?.description || oRes.exceptionDetails.text);
    return oRes.result?.value;
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('thinloop.picker', JSON.stringify({ hidden: { 'openai-responses': ['legacy-model'] } }));
    localStorage.setItem('thinloop.splitView', 'true');
  ` });
  await cdp('Page.navigate', { url });
  let oBootState = null;
  for (let i = 0; i < 80; i++) {
    oBootState = await evalJs(`(() => {
      const eSettings = document.getElementById('settings');
      const eSearch = document.getElementById('searchConversations');
      const eShutdown = document.getElementById('shutdown');
      const eStatus = document.getElementById('connectionStatus');
      const eProvider = document.getElementById('provider');
      return {
        ready: document.readyState,
        settingsDisabled: eSettings?.disabled ?? true,
        searchDisabled: eSearch?.disabled ?? true,
        shutdownHidden: eShutdown?.hidden ?? true,
        statusHidden: eStatus?.hidden ?? false,
        statusText: eStatus?.textContent ?? '',
        providerCount: eProvider?.options?.length ?? 0
      };
    })()`);
    if (oBootState && !oBootState.settingsDisabled && !oBootState.shutdownHidden && oBootState.statusHidden && oBootState.providerCount > 0) break;
    await delay(100);
  }
  assert.deepEqual(aErrors, [], `Expected zero browser errors on boot, got: ${aErrors.join('; ')}`);
  assert.equal(oBootState.settingsDisabled, false, 'Settings button should be enabled after boot');
  assert.equal(oBootState.searchDisabled, false, 'Search button should be enabled after boot');
  assert.equal(oBootState.shutdownHidden, false, 'Shutdown button should be visible on local workbench');
  assert.equal(oBootState.statusHidden, true, `Connection status banner should be hidden, saw: ${oBootState.statusText}`);
  assert.ok(oBootState.providerCount > 0, 'Provider dropdown should be populated');
  assert.equal(await evalJs(`document.getElementById('projectPath').textContent`), '@example/static-app');
  assert.equal(await evalJs(`document.querySelector('#projects .projectSummary:not(.pinnedProjectSummary) .projectName').textContent`), '@example/static-app');
  await evalJs(`document.getElementById('project').click()`);
  const projectDialog = () => evalJs(`(() => ({
    open: document.getElementById('dialog').open,
    options: [...document.querySelectorAll('#dialogBody .projectList .projectOption:not(.projectAdd) strong')].map(e => e.textContent),
    empty: document.querySelector('#dialogBody .projectList > p.empty')?.textContent ?? ''
  }))()`);
  const setProjectFilter = value => evalJs(`(() => {
    const filter = document.querySelector('#dialogBody .projectFilter');
    filter.value = ${JSON.stringify(value)};
    filter.oninput(new Event('input'));
  })()`);
  let oProjects = await projectDialog();
  assert.equal(oProjects.open, true, 'Choose project dialog should open');
  assert.deepEqual(oProjects.options, ['@example/static-app', path.basename(home)]);
  await setProjectFilter('static app');
  assert.deepEqual((await projectDialog()).options, ['@example/static-app'], 'Filter should match the folder name');
  await setProjectFilter('@example');
  assert.deepEqual((await projectDialog()).options, ['@example/static-app'], 'Filter should match the project name');
  await setProjectFilter('no-such-project');
  oProjects = await projectDialog();
  assert.deepEqual(oProjects.options, [], 'Filter with no matches should hide all projects');
  assert.equal(oProjects.empty, 'No projects match that filter.');
  await setProjectFilter('');
  assert.deepEqual((await projectDialog()).options, ['@example/static-app', path.basename(home)], 'Clearing the filter should restore all projects');
  await evalJs(`document.getElementById('closeDialog').click()`);

  const clickFolder = name => evalJs(`[...document.querySelectorAll('#mailFolders button')].find(tab => tab.textContent === ${JSON.stringify(name)}).click()`);
  const setSearch = (selector, value) => evalJs(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const openPicker = selector => evalJs(`document.querySelector(${JSON.stringify(selector + ' .projectPickerTrigger')}).click()`);
  const chooseProject = (selector, name) => evalJs(`[...document.querySelectorAll(${JSON.stringify(selector + ' .projectPickerPanel:popover-open .projectOption')})].find(option => option.querySelector('strong').textContent === ${JSON.stringify(name)}).click()`);
  const sidebarPicker = '#searchProject';
  const sidebarTitles = () => evalJs(`[...document.querySelectorAll('#mailRows:not([hidden]) .mailMain b, #searchResults:not([hidden]) .searchRow b')].map(row => row.textContent)`);
  await openPicker(sidebarPicker);
  await setSearch('#searchProject .projectPickerPanel input', 'STATIC APP');
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#searchProject .projectOption strong')].map(option => option.textContent)`), ['All projects', '@example/static-app']);
  assert.equal(await evalJs(`(() => {
    const panel = document.querySelector('#searchProject .projectPickerPanel').getBoundingClientRect();
    const trigger = document.querySelector('#searchProject .projectPickerTrigger').getBoundingClientRect();
    return Math.abs(panel.left - trigger.left) < 2 && panel.top >= trigger.bottom;
  })()`), true, 'The picker should open under its trigger');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
  assert.equal(await evalJs(`document.activeElement.querySelector('strong')?.textContent`), '@example/static-app');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
  await until(() => evalJs(`document.querySelector('#searchProject .projectPickerTrigger').textContent === '@example/static-app'`));
  assert.deepEqual(await sidebarTitles(), ['Mobile test prompt one']);
  await clickFolder('Archive');
  assert.deepEqual(await sidebarTitles(), [], 'The project filter should exclude archived conversations in other projects');
  await clickFolder('Drafts');
  assert.deepEqual(await sidebarTitles(), ['First draft']);
  await setSearch('#searchInput', 'needle later');
  assert.deepEqual(await sidebarTitles(), ['First draft'], 'Draft search should use the full saved prompt');
  await setSearch('#searchInput', 'second');
  assert.deepEqual(await sidebarTitles(), [], 'Text and project filters should combine in Drafts');
  await openPicker(sidebarPicker);
  await chooseProject(sidebarPicker, 'All projects');
  assert.deepEqual(await sidebarTitles(), ['Second draft with a needle']);
  await setSearch('#searchInput', 'test prompt');
  await clickFolder('Archive');
  await until(async () => (await sidebarTitles()).includes('Archived test prompt'));
  assert.deepEqual(await sidebarTitles(), ['Archived test prompt']);
  const filteredActions = () => evalJs(`[...document.querySelectorAll('#searchResults .mailActions button')].map(button => button.title)`);
  assert.deepEqual(await filteredActions(), ['Restore to Inbox', 'Delete archived conversation', 'Conversation actions']);
  await evalJs(`document.querySelector('#searchResults button[title="Conversation actions"]').click()`);
  await until(() => visible('#conversationMenu'));
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#conversationMenu button')].map(button => button.textContent)`), ['Copy ID', 'Start after']);
  await evalJs(`document.querySelector('#conversationMenu').hidePopover()`);
  await clickFolder('Inbox');
  await until(async () => (await sidebarTitles()).includes('Mobile test prompt one'));
  assert.deepEqual(await sidebarTitles(), ['Mobile test prompt one']);
  assert.deepEqual(await filteredActions(), ['Archive conversation', 'Pin conversation', 'Conversation actions']);
  await setSearch('#searchInput', '');

  await evalJs(`document.getElementById('searchConversations').click()`);
  const searchPicker = '.searchFilterRow .searchableProjectPicker';
  await openPicker(searchPicker);
  await setSearch(`${searchPicker} input`, '@example');
  await chooseProject(searchPicker, '@example/static-app');
  await until(() => evalJs(`document.querySelector('.searchCardRow strong')?.textContent === 'Mobile test prompt one'`));
  await evalJs(`(() => {
    const clipboard = navigator.clipboard;
    const writeText = clipboard.writeText;
    clipboard.writeText = async text => { window.copiedConversationId = text; clipboard.writeText = writeText; };
    document.querySelector('.searchCardActions button').click();
  })()`);
  await until(() => evalJs(`document.querySelector('.searchCardActions [role="status"]').textContent === 'ID copied.'`));
  assert.equal(await evalJs('window.copiedConversationId'), path.basename(session.directory));
  assert.equal(await visible('#dialog'), true, 'Copying should keep the search popup open');
  await evalJs(`[...document.querySelectorAll('.searchQueryRow button')].find(button => button.textContent === 'Clear').click()`);
  assert.equal(await evalJs(`document.querySelector('.searchFilterRow .projectPickerTrigger').textContent`), 'All projects');
  await evalJs(`document.getElementById('closeDialog').click()`);
  const modelPrefs = async () => JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).hiddenModels;
  assert.deepEqual(await modelPrefs(), { 'openai-responses': ['legacy-model'] });
  assert.equal(await evalJs(`localStorage.getItem('thinloop.picker')`), null);
  const modelCheckbox = 'document.querySelector("#modelChoices input")';
  await evalJs(`document.getElementById('settings').click()`);
  assert.equal(await evalJs(`document.querySelectorAll('#settingsInner .settingsCard[open]').length`), 0);
  await evalJs(`document.querySelector('#modelChoices').closest('details').querySelector('summary').click()`);
  assert.equal(await evalJs(`document.querySelector('#modelChoices').closest('details').open`), true);
  const modelId = await evalJs(`${modelCheckbox}.dataset.model`);
  await evalJs(`${modelCheckbox}.click()`);
  for (let i = 0; i < 40; i++) {
    if (await evalJs(`!${modelCheckbox}.disabled && !${modelCheckbox}.checked`)) break;
    await delay(50);
  }
  assert.deepEqual(await modelPrefs(), { 'openai-responses': ['legacy-model', modelId] });
  assert.equal(await evalJs(`Array.from(document.getElementById('model').options).some(option => option.value === ${JSON.stringify(modelId)})`), false);
  await evalJs(`document.getElementById('openUsageMetrics').click()`);
  for (let i = 0; i < 60; i++) {
    if (await evalJs(`Boolean(document.querySelector('.metrics-segment'))`)) break;
    await delay(50);
  }
  const projectLabels = await evalJs(`Array.from(document.querySelectorAll('.metrics-project .metrics-group-label')).map(e => e.textContent)`);
  assert.deepEqual(new Set(projectLabels), new Set(['@example/static-app', path.basename(home)]));
  assert.deepEqual(await evalJs(`Array.from(document.querySelectorAll('.metrics-totals dd')).slice(0, 3).map(e => e.textContent)`), ['2', '3', '55']);
  const metricsPicker = '.metrics-toolbar .searchableProjectPicker';
  await openPicker(metricsPicker);
  await setSearch(`${metricsPicker} input`, 'static app');
  await chooseProject(metricsPicker, '@example/static-app');
  assert.equal(await evalJs(`document.querySelector('.metrics-totals dd').textContent`), '1');
  await evalJs(`Array.from(document.querySelectorAll('.metrics-toolbar button')).find(e => e.textContent === 'Clear filters').click()`);
  assert.equal(await evalJs(`document.querySelector('.metrics-toolbar .projectPickerTrigger').textContent`), 'All projects');
  await evalJs(`document.querySelector('.metrics-segment').dispatchEvent(new MouseEvent('click'))`);
  const models = `Array.from(document.querySelectorAll('.metrics-model .metrics-group-label')).map(e => e.textContent)`;
  assert.deepEqual(await evalJs(models), ['one', 'three']);
  await evalJs(`document.querySelector('.metrics-project button').click()`);
  assert.equal((await evalJs(models)).length, 1);
  await evalJs(`document.querySelector('.metrics-model button').click()`);
  assert.equal(await evalJs(`document.querySelector('.metrics-model button').getAttribute('aria-pressed')`), 'true');
  assert.equal(await evalJs(`document.querySelector('.metrics-totals dd').textContent`), '1');
  await evalJs(`Array.from(document.querySelectorAll('.metrics-toolbar button')).find(e => e.textContent === 'Clear filters').click()`);
  assert.equal(await evalJs(`document.querySelector('.metrics-totals dd').textContent`), '2');
  await evalJs(`document.getElementById('closeUsageMetrics').click()`);
  await evalJs(`document.getElementById('back').click()`);
  await evalJs(`[...document.querySelectorAll('#settingsInner summary')].find(summary => summary.textContent === 'Power').click()`);
  const awakeCard = async () => evalJs(`(() => {
    const power = [...document.querySelectorAll('#settingsInner .settingsCard')].find(c => c.querySelector('summary').textContent === 'Power');
    const sel = power?.querySelector('select');
    return sel ? { value: sel.value, options: [...sel.options].map(o => o.value) } : null;
  })()`);
  const power = await awakeCard();
  assert.deepEqual(power, { value: 'normal', options: ['normal', 'active', 'scheduled', 'open'] }, 'Power card should expose the keep-awake modes with normal as default');
  await evalJs(`(() => { const power = [...document.querySelectorAll('#settingsInner .settingsCard')].find(c => c.querySelector('summary').textContent === 'Power'); const sel = power.querySelector('select'); sel.value = 'scheduled'; sel.onchange(new Event('change')); })()`);
  assert.match(await evalJs(`([...document.querySelectorAll('#settingsInner .settingsCard')].find(c => c.querySelector('summary').textContent === 'Power')).textContent`), /only work while plugged in, not on battery/);
  const awakeConfig = async () => JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8').catch(() => '{}'));
  for (let i = 0; i < 40; i++) { if ((await awakeConfig()).awakeMode === 'scheduled') break; await delay(50); }
  assert.equal((await awakeConfig()).awakeMode, 'scheduled', 'Choosing a keep-awake mode should persist to config.json');
  await evalJs(`(() => { const power = [...document.querySelectorAll('#settingsInner .settingsCard')].find(c => c.querySelector('summary').textContent === 'Power'); const sel = power.querySelector('select'); sel.value = 'normal'; sel.onchange(new Event('change')); })()`);
  for (let i = 0; i < 40; i++) { if ((await awakeConfig()).awakeMode === 'normal') break; await delay(50); }
  const settings = await evalJs(`(() => {
    const toggle = document.getElementById('reasoningSummaries');
    const initial = toggle.checked;
    toggle.click();
    return { initial, changed: toggle.checked };
  })()`);
  assert.deepEqual(settings, { initial: true, changed: false });
  await until(async () => (await awakeConfig()).preferences?.reasoningSummaries === false);
  await evalJs(`document.getElementById('reasoningSummaries').click()`);
  await until(async () => (await awakeConfig()).preferences?.reasoningSummaries === true);
  const bulkPrompt = async label => evalJs(`[...document.querySelectorAll('#dialogBody button')].find(button => button.textContent === ${JSON.stringify(label)}).click()`);
  const bulk = async label => {
    const data = await evalJs(`fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', project: ${JSON.stringify(project)}, id: '', task: ${JSON.stringify(label)} }) }).then(response => response.json())`);
    assert.ok(data.id, JSON.stringify(data));
    await until(() => evalJs(`!document.getElementById('markAllRead').disabled`));
    const openBulk = async () => {
      await evalJs(`document.getElementById('markAllRead').click()`);
      assert.equal(await evalJs(`document.querySelector('#dialog[open] h2').textContent`), 'Mark all as read?');
    };
    await openBulk();
    await bulkPrompt('Cancel');
    assert.equal(await evalJs(`document.getElementById('unreadFilter').dataset.badge`), '1');
    await openBulk();
    await bulkPrompt('Mark all as read');
    assert.deepEqual(await evalJs(`({
      disabled: document.getElementById('markAllRead').disabled,
      open: document.getElementById('dialog').open,
      badge: document.getElementById('unreadFilter').dataset.badge,
      seen: Boolean(JSON.parse(localStorage.getItem('thinloop.seenCompleted'))[${JSON.stringify(data.id)}])
    })`), { disabled: true, open: false, badge: '', seen: true });
  };
  await bulk('First unread desktop fixture');
  await bulk('Second unread desktop fixture');
  const oToggle = await evalJs(`(() => {
    const eUnread = document.getElementById('unreadFilter');
    const sBefore = eUnread.getAttribute('aria-pressed');
    eUnread.click();
    const sAfterOn = eUnread.getAttribute('aria-pressed');
    for (const eTab of document.getElementById('mailFolders').children) eTab.click();
    eUnread.click();
    const sAfterOff = eUnread.getAttribute('aria-pressed');
    return { sBefore, sAfterOn, sAfterOff };
  })()`);
  assert.equal(oToggle.sBefore, 'false');
  assert.equal(oToggle.sAfterOn, 'true');
  assert.equal(oToggle.sAfterOff, 'false');
  const oLayout = await evalJs(`(() => {
    const ePlus = document.querySelector('#new > span:first-child');
    const eLabel = document.querySelector('#new .menuLabel');
    const eUnread = document.getElementById('unreadFilter');
    const oPlus = ePlus.getBoundingClientRect();
    const oLabel = eLabel.getBoundingClientRect();
    const oUnread = eUnread.getBoundingClientRect();
    return {
      labelGap: oLabel.left - oPlus.right,
      unreadRightOfLabel: oUnread.left > oLabel.right
    };
  })()`);
  assert.ok(oLayout.labelGap >= 0 && oLayout.labelGap < 24, `New conversation label should sit next to +, got gap ${oLayout.labelGap}`);
  assert.equal(oLayout.unreadRightOfLabel, true, 'Unread button should stay on the right of New conversation');
  assert.deepEqual(aErrors, [], `Expected zero browser errors after toggling unread filter and tabs, got: ${aErrors.join('; ')}`);
  async function until(check) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const value = await check();
      if (value) return value;
      await delay(100);
    }
    assert.fail('Timed out waiting for workbench UI');
  }
  const click = (label, area = '#panelBody') => evalJs(`(() => {
    const control = [...document.querySelectorAll(${JSON.stringify(area + ' button')})].find(button => button.textContent === ${JSON.stringify(label)});
    if (!control || control.disabled) return false;
    control.click();
    return true;
  })()`);
  await evalJs(`document.getElementById('workspaceMenu').click()`);
  assert.equal(await click('Launch local', '#dialogBody'), true);
  const previewURL = await until(() => evalJs(`document.querySelector('#panelBody iframe')?.getAttribute('src')`));
  assert.match(previewURL, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const previewFrame = await until(async () => (await cdp('Page.getFrameTree')).frameTree.childFrames?.find(item => item.frame.url === previewURL)?.frame);
  const isolated = await cdp('Page.createIsolatedWorld', { frameId: previewFrame.id, worldName: 'preview-check' });
  await until(async () => (await cdp('Runtime.evaluate', { contextId: isolated.executionContextId,
    expression: `document.querySelector('h1')?.textContent === 'Static preview module loaded'`, returnByValue: true })).result.value);
  assert.equal(await click('Open in default browser'), true);
  await until(() => opened.includes(previewURL));
  assert.equal(await click('Shutdown local'), true);
  await until(() => evalJs(`document.querySelector('.previewState')?.dataset.status === 'idle' && document.querySelector('#panelBody iframe').hidden`));
  await assert.rejects(fetch(previewURL));
  assert.equal(await click('Launch local'), true);
  const relaunchedURL = await until(() => evalJs(`document.querySelector('#panelBody iframe')?.getAttribute('src')`));
  assert.ok(relaunchedURL);
  assert.deepEqual(aErrors, [], 'The preview controls should not cause browser errors');

  await evalJs(`document.getElementById('closePanel').click()`);
  await clickFolder('Inbox');
  await until(() => evalJs(`(() => {
    const row = [...document.querySelectorAll('#mailRows .mailMain')].find(button => button.textContent.includes('Mobile test prompt one'));
    if (!row) return false;
    row.click();
    return true;
  })()`));
  await until(() => evalJs(`document.querySelector('#splitMainPrompt .splitSteerHead')?.getClientRects().length`));
  assert.deepEqual(await evalJs(`(() => {
    const card = document.getElementById('splitMainPrompt');
    const bodies = [...card.querySelectorAll('.splitPromptBody')];
    card.scrollTop = card.scrollHeight;
    return { scrolls: card.scrollTop > 0, unclipped: bodies.every(body => body.scrollHeight <= body.clientHeight),
      lastVisible: bodies.at(-1).getBoundingClientRect().bottom <= card.getBoundingClientRect().bottom };
  })()`), { scrolls: true, unclipped: true, lastVisible: true });
  await evalJs(`document.querySelector('#splitMainPrompt [data-prompt-select]').click()`);
  assert.equal(await evalJs(`document.getElementById('splitMainPrompt').scrollTop > 0`), true, 'rerender should preserve the prompt scroll');
  const openResponse = `document.getElementById('splitResponseSection').dispatchEvent(new MouseEvent('dblclick'))`;
  const popup = await cdp('Runtime.evaluate', { expression: `(() => {
    const openWindow = window.open;
    try {
      window.open = (...args) => (window.thinloopTestPopup = openWindow(...args));
      ${openResponse};
      return Boolean(window.thinloopTestPopup);
    } finally { window.open = openWindow; }
  })()`, userGesture: true, returnByValue: true });
  assert.equal(popup.result.value, true);
  await until(() => evalJs(`(() => {
    const popup = window.thinloopTestPopup;
    return popup.getComputedStyle(popup.document.body).display === 'flex';
  })()`));
  assert.deepEqual(await evalJs(`(() => {
    const popup = window.thinloopTestPopup;
    const body = popup.document.body;
    const response = body.firstElementChild;
    response.scrollTop = response.scrollHeight;
    const result = { onlyResponse: body.children.length === 1 && body.textContent.startsWith('Mobile test answer one') && !body.textContent.includes('Steer line'),
      fullWidth: response.offsetWidth === body.clientWidth, scrolls: response.scrollTop > 0 };
    popup.close();
    return result;
  })()`), { onlyResponse: true, fullWidth: true, scrolls: true });

  await evalJs(`(() => {
    const openWindow = window.open;
    try { window.open = () => null; ${openResponse}; }
    finally { window.open = openWindow; }
  })()`);
  assert.equal(await evalJs(`(() => {
    const dialog = document.getElementById('responseDialog');
    const response = document.getElementById('responseDialogBody');
    return dialog.open && dialog.clientWidth > innerWidth - 30 && response.scrollHeight > response.clientHeight &&
      response.textContent.startsWith('Mobile test answer one');
  })()`), true, 'blocked popup should show the same scrollable response in a wide dialog');
  await evalJs(`document.getElementById('closeResponseDialog').click()`);

  await evalJs(`(() => {
    const NativeDate = window.Date;
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : ['2026-04-16T00:00:00Z'])); }
    };
  })()`);
  assert.equal(await click('Usage', '#tabs'), true);
  await until(() => evalJs(`document.querySelector('.copilotAllowanceBar')?.offsetWidth`));
  assert.deepEqual(await evalJs(`(() => {
    const bar = document.querySelector('.copilotAllowanceBar');
    return { pace: bar.dataset.pace, role: bar.getAttribute('role'),
      tooltip: bar.title,
      summary: [...bar.previousElementSibling.children].map(label => label.textContent),
      scale: [...bar.nextElementSibling.children].map(label => label.textContent),
      originalCharts: [...bar.closest('.card').querySelectorAll('progress')].map(chart => chart.value),
      noCompletions: !document.querySelector('#panelBody').textContent.includes('completions') };
  })()`), { pace: 'fast', role: 'meter', tooltip: '65% used · 53.3% of cycle · Using faster by 11.7 percentage points',
    summary: ['Monthly pacing', '65% used · 53.3% of cycle'],
    scale: ['Using faster', 'On pace', 'Spare quota'], originalCharts: [35, 75], noCompletions: true });
  await evalJs(`fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'preferences', mode: 'update', preferences: { splitView: false } }) }).then(response => response.json())`);

  await cdp('Emulation.setDeviceMetricsOverride', { width: 360, height: 760, deviceScaleFactor: 1, mobile: true });
  await cdp('Page.reload');
  const visible = selector => evalJs(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`);
  await until(() => visible('#mailRows .mailMain'));
  assert.equal(await visible('main'), false, 'The mobile workbench should open to Inbox');
  await bulk('First unread mobile fixture');
  await bulk('Second unread mobile fixture');
  assert.equal(await evalJs(`document.querySelector('#mailFolders [aria-pressed=true]').textContent`), 'Inbox');
  await evalJs(`[...document.querySelectorAll('#mailRows .mailMain')].find(button => button.textContent.includes('Mobile test prompt one')).click()`);
  await until(async () => await visible('#mobileLatestResponse') && await evalJs(`Boolean(document.getElementById('mobileLatestResponse').textContent)`));
  await until(() => evalJs(`document.activeElement.id === 'mobileLatestTab'`));
  assert.equal(await evalJs(`document.querySelector('#mobileLatestPrompt .splitPromptBody').textContent`), mobilePrompts.at(-1));
  assert.equal(await evalJs(`document.getElementById('mobileLatestResponse').textContent`), mobileResponses.at(-1));
  assert.equal(await visible('#task'), false);
  await evalJs(`document.getElementById('mobileComposeTab').click()`);
  await until(() => visible('#task'));
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('[role=tab]')].map(tab => tab.textContent)`),
    ['Latest', 'New', 'Prompts', 'Response', 'Totals', 'Live']);
  assert.equal(await evalJs(`document.getElementById('task').enterKeyHint`), 'enter');
  await evalJs(`document.getElementById('task').focus()`);
  await cdp('Input.insertText', { text: 'First line' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp('Input.insertText', { text: 'Second line' });
  assert.equal(await evalJs(`document.getElementById('task').value`), 'First line\nSecond line');
  await evalJs(`document.getElementById('task').value = 'Unsent follow-up'`);
  await evalJs(`document.getElementById('mobileComposeTab').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))`);
  await until(() => visible('#splitFollowList .splitCard'));
  assert.equal(await visible('#task'), false);
  await evalJs(`document.querySelector('.skip').click()`);
  assert.equal(await evalJs(`document.activeElement.id`), 'task');
  assert.equal(await evalJs(`document.getElementById('task').value`), 'Unsent follow-up');
  await evalJs(`document.getElementById('task').value = ''; document.getElementById('mobilePromptsTab').click()`);
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#splitLeft .splitPromptBody')].map(node => node.textContent)`),
    [mobilePrompts[0], ...steers.map(steer => steer.content), ...mobilePrompts.slice(1)]);
  const promptText = 'document.querySelector("#splitFollowList .splitPromptBody")';
  assert.equal(await evalJs(`getComputedStyle(${promptText}).userSelect`), 'text');
  await evalJs(`getSelection().selectAllChildren(${promptText}); ${promptText}.click()`);
  assert.equal(await evalJs(`getSelection().toString()`), mobilePrompts[1]);
  assert.equal(await evalJs(`document.querySelector('[role=tab][aria-selected=true]').textContent`), 'Prompts');
  await evalJs(`getSelection().removeAllRanges(); document.querySelector('#splitFollowList .splitPromptTag').click()`);
  assert.equal(await evalJs(`document.querySelector('[role=tab][aria-selected=true]').textContent`), 'Response');
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#mobileResponses .mobileResponse .message')].map(node => node.textContent)`),
    mobileResponses);
  assert.equal(await evalJs(`document.querySelector('.mobileResponse.selected .message').textContent`), 'Mobile test answer two');
  assert.equal(await evalJs(`document.activeElement.matches('.mobileResponse.selected')`), true);
  assert.ok(await evalJs(`document.getElementById('mobileResponses').scrollTop > 100`), 'Jump past the long first response');
  await evalJs(`document.getElementById('mobileTotalsTab').click()`);
  assert.equal(await visible('#mobileResponses'), false);
  assert.equal(await visible('#splitStats'), true);
  assert.equal(await evalJs(`document.querySelectorAll('#splitStats .splitStat').length`), 10);
  await evalJs(`document.getElementById('mobileTotalsTab').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))`);
  assert.equal(await visible('#splitFeedSection'), true);
  assert.match(await evalJs(`document.getElementById('splitFeed').textContent`), /Checked the mobile work feed/);
  const tabStripPosition = tab => evalJs(`(() => {
    const strip = document.getElementById('mobileConversationTabs');
    const bounds = strip.getBoundingClientRect();
    const selected = document.getElementById(${JSON.stringify(tab)}).getBoundingClientRect();
    return { scroll: strip.scrollLeft, fits: selected.left >= bounds.left - 1 && selected.right <= bounds.right + 1,
      overflow: strip.scrollWidth > strip.clientWidth, pageFits: document.documentElement.scrollWidth === innerWidth };
  })()`);
  const setSummaries = enabled => evalJs(`fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'preferences', mode: 'update', preferences: { reasoningSummaries: ${enabled} } }) }).then(response => response.json())`);
  await setSummaries(false);
  await until(() => evalJs(`!document.querySelector('#splitFeed .reasoning')`));
  await setSummaries(true);
  await until(() => visible('#splitFeed .reasoning'));
  const livePosition = await tabStripPosition('mobileWorkTab');
  assert.ok(livePosition.scroll > 0);
  assert.equal(livePosition.overflow && livePosition.fits && livePosition.pageFits, true);
  await evalJs(`document.getElementById('mobileWorkTab').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))`);
  const latestPosition = await tabStripPosition('mobileLatestTab');
  assert.equal(latestPosition.scroll, 0);
  assert.equal(latestPosition.fits, true);
  await evalJs(`document.getElementById('mobileWorkTab').click()`);
  await cdp('Emulation.clearDeviceMetricsOverride');
  await until(() => visible('#thread article'));
  assert.equal(await visible('#mobileConversationTabs'), false);
  assert.equal(await visible('#task'), true);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 360, height: 760, deviceScaleFactor: 1, mobile: true });
  await until(() => visible('#mobileConversationTabs'));
  await evalJs(`document.getElementById('openMenu').click()`);
  assert.equal(await visible('#mailRows'), true);
  assert.equal(await visible('main'), false);
  await evalJs(`[...document.querySelectorAll('#mailRows .mailMain')].find(button => button.textContent.includes('Mobile test prompt one')).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))`);
  await until(() => visible('#conversationMenu'));
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#conversationMenu button')].map(button => button.textContent)`), ['Copy ID', 'Start after']);
  await evalJs(`document.querySelector('#conversationMenu button:last-child').click()`);
  await until(() => visible('#conversationTrigger'));
  assert.equal(await evalJs(`document.getElementById('conversationTrigger').title`), path.basename(session.directory));
  assert.equal(await evalJs(`document.getElementById('sendPrompt').textContent`), 'Queue');
  await evalJs(`document.getElementById('schedule').click()`);
  await until(async () => !await visible('#conversationTrigger'));
  await evalJs(`document.getElementById('openMenu').click()`);
  await clickFolder('Drafts');
  await until(() => evalJs(`Boolean(document.querySelector('#mailRows .draftRow .draftActions button[title="Conversation actions"]'))`));
  const openDraftMenu = () => evalJs(`document.querySelector('#mailRows .draftRow .draftActions button[title="Conversation actions"]').click()`);
  await openDraftMenu();
  await until(() => visible('#conversationMenu'));
  const outsideMenu = await evalJs(`(() => {
    const { left, top, width, height } = document.getElementById('searchInput').getBoundingClientRect();
    return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
  })()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...outsideMenu });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...outsideMenu });
  assert.equal(await visible('#conversationMenu'), true, 'An outside click alone should not close a popup');
  await clickFolder('Inbox');
  assert.equal(await visible('#conversationMenu'), false, 'Switching folders should dismiss the conversation menu');
  await clickFolder('Drafts');
  await openDraftMenu();
  await until(() => visible('#conversationMenu'));
  assert.deepEqual(await evalJs(`[...document.querySelectorAll('#conversationMenu button')].map(button => button.textContent)`), ['Copy ID', 'Start after']);
  await evalJs(`document.querySelector('#conversationMenu button:last-child').click()`);
  await until(() => visible('#conversationTrigger'));
  assert.equal(await evalJs(`document.getElementById('sendPrompt').textContent`), 'Queue');
  await evalJs(`document.getElementById('schedule').click()`);
  await until(async () => !await visible('#conversationTrigger'));
  await until(() => visible('#welcome'));
  assert.equal(await visible('#mobileConversationTabs'), false);
  assert.equal(await visible('#composer'), true);
  assert.deepEqual(aErrors, [], 'Mobile navigation should not cause browser errors');
  await cdp('Emulation.clearDeviceMetricsOverride');
  const localCall = async (action, fields) => {
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project, ...fields }) });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const sent = await localCall('send', { task: 'Mistaken prompt' });
  await until(async () => (await localCall('detail', { id: sent.id })).live.some(event => event.type === 'text'));
  await localCall('stop', { id: sent.id, runId: sent.runId });
  await until(async () => (await localCall('detail', { id: sent.id })).editablePrompt);
  await clickFolder('Inbox');
  await until(() => evalJs(`[...document.querySelectorAll('#mailRows .mailMain')].some(button => button.textContent.includes('Mistaken prompt'))`));
  await evalJs(`[...document.querySelectorAll('#mailRows .mailMain')].find(button => button.textContent.includes('Mistaken prompt')).click()`);
  await until(() => visible('#thread article[data-type=user] .editPrompt'));
  await evalJs(`document.querySelector('#thread .editPrompt').click()`);
  await until(() => evalJs(`document.querySelector('.editPromptInput')?.value === 'Mistaken prompt'`));
  await evalJs(`document.querySelector('.editPromptInput').value = 'Corrected prompt'`);
  assert.equal(await click('Resubmit prompt', '#dialogBody'), true);
  const revised = await until(async () => {
    const detail = await localCall('detail', { id: sent.id });
    return !detail.busy && detail.messages.at(-1).content === 'Revised answer' ? detail : null;
  });
  assert.equal(revised.title, 'Corrected prompt');
  assert.equal(revised.messages.filter(message => message.content === 'Corrected prompt').length, 1);
  assert.equal(revised.messages.some(message => /Mistaken prompt|Partial text before stop/.test(message.content)), false);
});

for (const action of ['restart-app', 'shutdown-app']) {
  test(`${action} requires the launch token and releases the listener`, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-close-'));
    let restarted = false;
    const { server, url } = await startWeb({ home, cwd: home, port: 0, updateStatus: async () => null,
      restart: () => { restarted = true; } });
    t.after(async () => { server.closeAllConnections(); if (server.listening) server.close(); await rm(home, { recursive: true, force: true }); });
    const headers = { 'Content-Type': 'application/json' };
    const request = () => fetch(new URL('/api', url), { method: 'POST', headers, body: JSON.stringify({ action }) });
    assert.equal((await request()).status, 403);
    const closed = once(server, 'close');
    headers.Authorization = `Bearer ${new URL(url).hash.slice(1)}`;
    assert.equal((await request()).status, 200);
    await closed;
    assert.equal(server.listening, false);
    assert.equal(restarted, action === 'restart-app');
  });
}

test('Stop interrupts a stream or foreground shell, drops queued work and allows a new turn', { timeout: 20000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-stop-'));
  const streaming = Promise.withResolvers();
  const provider = { async *stream({ signal, messages }) {
    if (messages.at(-1).content === 'again') { yield { textDelta: 'Finished.' }; return; }
    yield { textDelta: 'Partial answer' };
    streaming.resolve();
    await delay(30000, null, { signal });
  } };
  const { server, url } = await startWeb({ home, cwd: home, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  async function api(action, fields) {
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  }
  async function until(check) {
    for (let i = 0; i < 200; i++) {
      const value = await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail('Timed out waiting for conversation');
  }
  const { id, runId } = await api('send', { task: 'start' });
  await streaming.promise;
  await api('send', { id, task: 'queued', queue: true });
  await api('send', { id, task: 'steering' });
  await api('stop', { id, runId });
  const idle = () => until(async () => { const chat = await api('detail', { id }); return !chat.busy && chat; });
  const stopped = await idle();
  assert.equal(stopped.status, 'Stopped');
  assert.equal(stopped.meter.status, 'stopped');
  assert.deepEqual(stopped.messages.slice(-3).map(o => o.content), ['start', 'Partial answer', 'Stopped by user.']);
  const shell = await api('send', { id, task: '!powershell.exe -NoProfile -Command "Set-Content running.txt ready; Start-Sleep -Seconds 30"' });
  await until(() => stat(path.join(home, 'running.txt')).then(() => true, () => false));
  assert.equal((await api('stop', { id, runId })).status, 'Working'); // stale click from another tab
  await api('stop', { id, runId: shell.runId });
  const interrupted = await idle();
  assert.equal(JSON.parse(interrupted.messages.at(-2).content).stopped, true);
  await api('send', { id, task: 'again' });
  assert.equal((await idle()).messages.at(-1).content, 'Finished.');
});

test('web workbench streams, steers the current turn and queues a separate metered turn', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-web-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const aRequests = [];
  const oGate = Promise.withResolvers();
  const oStarted = Promise.withResolvers();
  const provider = { async *stream({ messages, tools }) {
    assert.equal(tools[0].function.name, 'shell');
    aRequests.push(messages.at(-1).content);
    if (aRequests.length === 1) { yield { summaryDelta: 'Working' }; oStarted.resolve(); await oGate.promise; }
    yield { textDelta: 'Fixture reply.' };
    yield { usage: { prompt_tokens: 2, completion_tokens: 1 } };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: process.cwd(), model: 'fixture' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify(oBody) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  assert.equal((await fetch(`${oUrl.origin}/api`, { method: 'POST' })).status, 403);
  const oOther = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' } });
  assert.equal(oOther.status, 403);
  const oState = await call({ action: 'state' });
  const project = oState.projects[0];
  const oAbort = new AbortController();
  t.after(() => oAbort.abort());
  const oStream = await fetch(`${oUrl.origin}/events`, { headers, signal: oAbort.signal });
  const oReader = oStream.body.getReader();
  await oReader.read();
  const { id } = await call({ action: 'send', project, task: 'start' });
  await oStarted.promise;
  await call({ action: 'send', id, task: 'steer' });
  await call({ action: 'send', id, task: 'queued', queue: true });
  const switched = await call({ action: 'send', id, task: 'new reasoning', effort: 'high' });
  assert.equal(switched.queued, 2);
  assert.equal(switched.steering, 1);
  oGate.resolve();
  let oDetail;
  for (let i = 0; i < 200; i++) {
    oDetail = await call({ action: 'detail', id });
    if (!oDetail.busy) break;
    await delay(20);
  }
  assert.deepEqual(aRequests, ['start', 'steer', 'queued', 'new reasoning']);
  assert.equal(oDetail.selection.effort, 'high');
  assert.equal(oDetail.messages.at(-1).content, 'Fixture reply.');
  const sMeters = await readFile(path.join(sHome, 'sessions', id, 'meters.jsonl'), 'utf8');
  assert.equal(sMeters.trim().split('\n').length, 3);
  assert.match(new TextDecoder().decode((await oReader.read()).value), /data:/);
  await oReader.cancel();
  const aFiles = await call({ action: 'files', project });
  assert.ok(aFiles.some(o => o.name === 'cli.js'));
});

test('queued prompts preview their typed text and can be pulled back or cancelled', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-qedit-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  await writeFile(path.join(sHome, 'note.txt'), 'fixture file contents');
  const aRequests = [];
  const oStarted = Promise.withResolvers();
  const oGate = Promise.withResolvers();
  const provider = { async *stream({ messages }) {
    aRequests.push(messages.at(-1).content);
    if (aRequests.length === 1) { oStarted.resolve(); await oGate.promise; }
    yield { textDelta: 'ok' };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: sHome, model: 'fixture', updateStatus: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify(oBody) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  const project = (await call({ action: 'state' })).projects[0];
  const { id } = await call({ action: 'send', project, task: 'start' });
  await oStarted.promise;
  await call({ action: 'send', id, task: 'check @note.txt', queue: true });
  await call({ action: 'send', id, task: 'second queued', queue: true });
  let oDetail = await call({ action: 'detail', id });
  // The preview carries the typed prompt, not the expanded @mention text.
  assert.deepEqual(oDetail.queuePreview.map(o => o.text), ['check @note.txt', 'second queued']);
  const [first] = oDetail.queuePreview;
  const pulled = await call({ action: 'queue-drop', id, queueId: first.id });
  assert.equal(pulled.prompt, 'check @note.txt');
  assert.deepEqual(pulled.images, []);
  oDetail = await call({ action: 'detail', id });
  assert.deepEqual(oDetail.queuePreview.map(o => o.text), ['second queued']);
  await call({ action: 'queue-drop', id, queueId: oDetail.queuePreview[0].id });
  const stale = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify({ action: 'queue-drop', id, queueId: first.id }) });
  assert.equal(stale.status, 400);
  oGate.resolve();
  for (let i = 0; i < 200 && (await call({ action: 'detail', id })).busy; i++) await delay(20);
  assert.deepEqual(aRequests, ['start']);
});

test('folder selection remembers projects without trusting them; accounts are always available', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-projects-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'Workspace α & beta');
  await mkdir(sProject);
  const aChoices = [null, sProject];
  const { server, url } = await startWeb({ port: 0, home: sHome, pickFolder: async () => aChoices.shift() });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  async function call(action, oFields = {}) {
    const r = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action, ...oFields }) });
    assert.equal(r.status, 200);
    return r.json();
  }
  const oState = await call('state');
  assert.deepEqual(oState.providers.map(o => o.id), ['openai-responses', 'copilot', 'opencode-go']);
  assert.equal(oState.codexLoginSaved, false);
  assert.equal(oState.opencodeGoConnected, false);
  assert.deepEqual(await call('choose-folder'), { project: null });
  assert.deepEqual((await call('state')).projects, oState.projects);
  const oChoice = await call('choose-folder');
  assert.equal(path.relative(oChoice.project, sProject), '');
  assert.ok((await call('state')).projects.includes(oChoice.project));
  assert.deepEqual(await call('files', oChoice), []);
  const oConfig = JSON.parse(await readFile(path.join(sHome, 'config.json')));
  assert.deepEqual(oConfig.projects, [oChoice.project]);
  assert.deepEqual(oConfig.trustedFolders, []);
});

test('hiding a project archives its chats until a new conversation brings back the project', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-hide-'));
  const cwd = path.join(home, 'workspace');
  const other = path.join(home, 'other');
  await mkdir(cwd);
  await mkdir(other);
  t.after(() => rm(home, { recursive: true, force: true }));
  const provider = { async *stream() { yield { textDelta: 'Fixture reply.' }; } };
  async function start() {
    const { server, url } = await startWeb({ port: 0, home, cwd, provider, model: 'fixture',
      pickFolder: async () => other, updateStatus: async () => null });
    const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    t.after(stop);
    const { origin, hash } = new URL(url);
    const call = async (action, fields = {}, status = 200) => {
      const response = await fetch(`${origin}/api`, { method: 'POST',
        headers: { Authorization: `Bearer ${hash.slice(1)}` }, body: JSON.stringify({ action, ...fields }) });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    };
    async function chat(project, task) {
      const { id } = await call('send', { project, task });
      for (let i = 0; i < 100; i++) {
        if (!(await call('detail', { id })).busy) return id;
        await delay(20);
      }
      assert.fail('Fixture conversation did not finish.');
    }
    return { call, stop, chat };
  }
  const first = await start();
  const [project] = (await first.call('state')).projects;
  const { project: secondary } = await first.call('choose-folder');
  const previous = await first.chat(secondary, 'old prompt');
  const otherPrevious = await first.chat(secondary, 'another old prompt');
  const unrelated = await first.chat(project, 'unrelated prompt');
  await first.call('archive', { id: otherPrevious });
  await first.call('hide-project', { project: secondary, id: unrelated });
  assert.deepEqual((await first.call('search', { query: 'old prompt' })).matches, []);
  await first.stop();

  const second = await start();
  const hidden = await second.call('state');
  assert.deepEqual(hidden.projects, [project]);
  assert.deepEqual(hidden.hiddenProjects, [secondary]);
  assert.deepEqual(hidden.chats.filter(chat => chat.archived).map(chat => chat.id).sort(), [previous, otherPrevious].sort());
  await second.call('unarchive', { id: previous }, 400);
  assert.equal((await second.call('choose-folder')).project, secondary);
  await second.call('send', { project: secondary, task: '/skills' });
  await second.call('send', { project: secondary, task: 'Invalid draft', key: 'missing' }, 400);
  assert.deepEqual((await second.call('state')).projects, [project]);
  const fresh = await second.chat(secondary, 'new prompt');
  const visible = await second.call('state');
  assert.deepEqual(visible.projects, [project, secondary]);
  assert.deepEqual(visible.hiddenProjects, []);
  assert.deepEqual(visible.chats.filter(chat => !chat.archived).map(chat => chat.id).sort(), [unrelated, fresh].sort());
  assert.equal((await second.call('unarchive', { id: previous })).archived, false);
});

test('shortcut servers keep active turns available for reconnect and stop when idle', { timeout: 30000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-idle-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const gate = Promise.withResolvers();
  const provider = { async *stream() { await gate.promise; yield { textDelta: 'Finished.' }; } };
  const services = await Promise.all([true, false].map(stopWhenClosed =>
    startWeb({ port: 0, home, model: 'fixture', provider, stopWhenClosed, updateStatus: async () => null })));
  t.after(() => services.forEach(({ server }) => { server.close(); server.closeAllConnections(); }));
  async function connect(url) {
    const { origin, hash } = new URL(url);
    const response = await fetch(`${origin}/events`, { headers: { Authorization: `Bearer ${hash.slice(1)}` } });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await reader.read();
    return reader;
  }
  const [shortcut, ordinary] = services;
  const original = await connect(shortcut.url);
  const terminal = await connect(ordinary.url);
  const { origin, hash } = new URL(shortcut.url);
  const call = async body => (await fetch(`${origin}/api`, { method: 'POST',
    headers: { Authorization: `Bearer ${hash.slice(1)}` }, body: JSON.stringify(body) })).json();
  const { id } = await call({ action: 'send', project: (await call({ action: 'state' })).projects[0], task: 'keep working' });
  assert.ok(id);
  await original.cancel();
  await terminal.cancel();
  try {
    await delay(8300);
    assert.equal((await call({ action: 'detail', id })).busy, true);
  } finally { gate.resolve(); }
  const reopened = await connect(shortcut.url);
  await delay(8200);
  assert.ok(shortcut.server.listening);
  const closed = once(shortcut.server, 'close');
  await reopened.cancel();
  await closed;
  assert.ok(ordinary.server.listening);
});

test('the web port falls back when busy and the desktop workbench manifest is served', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-port-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const oBlocker = createServer((oReq, oRes) => oRes.end());
  await new Promise(resolve => oBlocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => oBlocker.close(resolve)));
  const iBusy = oBlocker.address().port;
  const service = await startWeb({ port: iBusy, home: sHome, cwd: process.cwd(), pickFolder: async () => null });
  t.after(() => { service.server.closeAllConnections(); service.server.close(); });
  const oUrl = new URL(service.url);
  assert.equal(oUrl.hostname, '127.0.0.1');
  assert.notEqual(Number(oUrl.port), iBusy); // The busy port was skipped, not reused.
  const oManifest = await fetch(`${oUrl.origin}/manifest.json`);
  assert.equal(oManifest.status, 200);
  assert.match(oManifest.headers.get('content-type') || '', /manifest\+json/);
  const oIcon = await fetch(`${oUrl.origin}/icon.svg`);
  assert.equal(oIcon.status, 200);
  assert.match((oIcon.headers.get('content-type') || ''), /svg/);
  const oFavicon = await fetch(`${oUrl.origin}/favicon.ico`);
  assert.equal(oFavicon.status, 200);
  assert.equal(oFavicon.headers.get('content-type'), 'image/x-icon');
  const oPng = await fetch(`${oUrl.origin}/icon-256.png`);
  assert.equal(oPng.status, 200);
  assert.equal(oPng.headers.get('content-type'), 'image/png');
});

test('browser selection respects flag, environment, config and default in order', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-browser-'));
  const oOriginal = { THINLOOP_BROWSER: process.env.THINLOOP_BROWSER, BROWSER: process.env.BROWSER };
  t.after(async () => {
    for (const [sKey, sValue] of Object.entries(oOriginal)) {
      if (sValue === undefined) delete process.env[sKey];
      else process.env[sKey] = sValue;
    }
    await rm(sHome, { recursive: true, force: true });
  });
  delete process.env.THINLOOP_BROWSER;
  delete process.env.BROWSER;
  const select = sFlag => preferredBrowser(browserOverride(sFlag), sHome);
  assert.equal(await select(), 'edge');
  await writeFile(path.join(sHome, 'config.json'), '{"browser":"chrome"}');
  assert.equal(await select(), 'chrome');
  process.env.BROWSER = 'edge';
  assert.equal(await select(), 'edge');
  process.env.THINLOOP_BROWSER = 'chrome';
  assert.equal(await select(), 'chrome');
  assert.equal(await select('edge'), 'edge');
  await assert.rejects(select('other'), /chrome or edge/);
});

test('app launcher prefers --app windows and falls back to the default browser', async () => {
  const aRuns = [];
  const okStart = (sExe, aArgs) => {
    aRuns.push([sExe, aArgs]);
    const oChild = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => oChild.emit('spawn'));
    return oChild;
  };
  assert.equal(await openAppWindow('http://127.0.0.1:9/#token', { start: okStart, browser: 'edge' }), 'edge-app');
  assert.match(aRuns[0][0], /msedge\.exe$/);
  assert.deepEqual(aRuns[0][1], ['--app=http://127.0.0.1:9/#token', '--start-maximized']);
  assert.equal(await openAppWindow('http://127.0.0.1:9/#token', { start: okStart, browser: 'chrome' }), 'chrome-app');
  assert.match(aRuns[1][0], /chrome\.exe$/);
  assert.deepEqual(aRuns[1][1], aRuns[0][1]);
  const aMissing = [];
  const missingStart = (sExe, aArgs) => {
    aMissing.push([sExe, aArgs]);
    const oChild = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => {
      if (sExe.endsWith('cmd.exe')) oChild.emit('spawn');
      else oChild.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
    });
    return oChild;
  };
  assert.equal(await openAppWindow('http://127.0.0.1:9/#token', { start: missingStart, browser: 'chrome' }), 'default-browser');
  assert.match(aMissing[0][0], /chrome\.exe$/);
  assert.match(aMissing.at(-2)[0], /msedge\.exe$/);
  assert.ok(aMissing.length >= 2, 'every Edge install location is tried before the fallback');
  assert.match(aMissing.at(-1)[0], /cmd\.exe$/);
  assert.deepEqual(aMissing.at(-1)[1], ['/c', 'start', '', 'http://127.0.0.1:9/#token']);
});

test('Start Menu shortcut launches the web UI hidden and can be removed', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-startmenu-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sMenu = path.join(sHome, 'Start Menu', 'ThinLoop.lnk');
  const sLauncher = path.join(sHome, 'Launcher files', 'thinloop-hidden.vbs');
  const sShim = path.join(sHome, 'thinloop test.cmd');
  const sMarker = path.join(sHome, 'launched.txt');
  await writeFile(sShim, '@echo %*>"%~dp0launched.txt"\r\n');
  // where.exe lists the extensionless Git Bash shim before the Windows .cmd
  // shim; the hidden launcher must target the one cmd.exe can actually run.
  const desktopPath = path.join(sHome, 'Desktop.lnk');
  const oPaths = { home: sHome, menuPath: sMenu, scriptPath: sLauncher, desktopPath };
  const oResult = await startMenuShortcut('create', { ...oPaths, desktop: true, browser: 'chrome',
    where: async () => ({ stdout: `C:\\cache\\_npx\\fixture\\thinloop.cmd\r\n${sShim.slice(0, -4)}\r\n${sShim}\r\n` }) });
  assert.equal(oResult.created, true);
  assert.equal(oResult.command, `"${sShim}" web --workbench --browser=chrome`);
  assert.equal(JSON.parse(await readFile(path.join(sHome, 'config.json'))).browser, 'chrome');
  assert.deepEqual(await readFile(desktopPath), await readFile(sMenu));
  assert.deepEqual(await readFile(path.join(sHome, 'thinloop.ico')), await readFile(new URL('../assets/thinloop.ico', import.meta.url)));
  assert.equal(oResult.script, sLauncher);
  const sVisualBasic = await readFile(sLauncher, 'utf16le');
  assert.match(sVisualBasic, /WScript\.Shell"\)\.Run/);
  assert.match(sVisualBasic, /, 0, False/); // Hidden: no console window at all.
  const sLaunch = `Start-Process -FilePath '${sMenu.replaceAll("'", "''")}'`;
  await exec('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(sLaunch, 'utf16le').toString('base64')]);
  for (let i = 0; i < 100; i++) {
    if (await stat(sMarker).then(() => true, () => false)) break;
    await delay(50);
  }
  assert.equal((await readFile(sMarker, 'utf8')).trim(), 'web --workbench --browser=chrome');
  const sRead = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${sMenu.replaceAll("'", "''")}'); Write-Output "$($s.TargetPath)|$($s.Arguments)|$($s.IconLocation)"`;
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(sRead, 'utf16le').toString('base64')]);
  const [sTarget, sArguments, sIcon] = stdout.trim().split('|');
  assert.equal(sIcon.replace(/,\s*0$/, ''), path.join(sHome, 'thinloop.ico'));
  assert.match(sTarget, /wscript\.exe$/i);
  assert.equal(sArguments, `"${sLauncher}" --browser=chrome`);
  assert.equal((await startMenuShortcut('remove', oPaths)).removed, true);
  await assert.rejects(stat(desktopPath), { code: 'ENOENT' });
  // Without a global install the shortcut refuses rather than bake an npx
  // command: npx reuses its cache without re-checking the registry, so a
  // pinned npx shortcut would keep launching a stale version.
  await assert.rejects(startMenuShortcut('create', { ...oPaths,
    where: async (sExe, aArgs) => { assert.deepEqual([sExe, ...aArgs], ['where.exe', 'thinloop']); throw new Error('not found'); } }),
    /npm install --global @wyattdave\/thinloop/);
  await assert.rejects(stat(sMenu), oError => oError.code === 'ENOENT');
  await assert.rejects(stat(sLauncher), oError => oError.code === 'ENOENT'); // The launcher script goes with it.
});

test('state exposes shell backend and update status; npx runs cannot self-update', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-update-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, pickFolder: async () => null,
    updateStatus: async () => ({ current: '0.8.0', latest: '0.9.0', upToDate: false, install: 'npx',
      npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop' }) });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const call = async (action, oFields = {}, iStatus = 200) => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action, project: sProject, ...oFields }) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, iStatus, JSON.stringify(oData));
    return oData;
  };
  let oState;
  for (let iAttempt = 0; iAttempt < 50 && !oState?.update; iAttempt++) {
    oState = await call('state');
    if (!oState.update) await delay(100);
  }
  assert.equal(oState.update.latest, '0.9.0');
  assert.equal(oState.update.upToDate, false);
  assert.ok(['bash', 'powershell'].includes(oState.shell), oState.shell);
  const oRefusal = await call('update-app', {}, 400);
  assert.match(oRefusal.error, /npx @wyattdave\/thinloop@latest/);
});

test('early release switches the update channel, persists it, and installs the test tag', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-early-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, pickFolder: async () => null,
    updateStatus: async (sVersion, { channel } = {}) => {
      // Stable tracks the latest tag; Early Release tracks the test tag, which
      // publishes a newer version. The running version is this checkout's package.
      return { current: sVersion, channel: channel ?? 'stable',
        latest: channel === 'test' ? '0.13.0' : '0.11.13',
        upToDate: channel === 'test' ? false : true, install: 'global',
        npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop' };
    } });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const call = async (action, oFields = {}, iStatus = 200) => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action, project: sProject, ...oFields }) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, iStatus, JSON.stringify(oData));
    return oData;
  };
  let oState = await call('state');
  assert.equal(oState.updateChannel, 'stable');
  assert.equal(oState.update.latest, '0.11.13');
  assert.equal(oState.update.upToDate, true);
  // Enabling Early Release reports the newer test version and offers install.
  const oEnable = await call('update-channel', { enabled: true });
  assert.equal(oEnable.updateChannel, 'test');
  assert.equal(oEnable.installLatest, true);
  assert.equal(oEnable.latest, '0.13.0');
  assert.match(oEnable.note, /Test version 0\.13\.0 is available/);
  // The preference survives a restart of the server (config.json persists).
  const oConfig = JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8'));
  assert.equal(oConfig.updateChannel, 'test');
  // Turning Early Release off installs the latest tag whenever it differs from
  // the running version, so a test build steps back to the stable channel.
  const oDisable = await call('update-channel', { enabled: false });
  assert.equal(oDisable.updateChannel, 'stable');
  assert.equal(oDisable.installLatest, true);
  assert.equal(oDisable.latest, '0.11.13');
  assert.match(oDisable.note, /Latest version 0\.11\.13 is available/);
  // The switch persists back to the stable default.
  const oConfigOff = JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8'));
  assert.equal(oConfigOff.updateChannel, 'stable');
});

test('the bottom terminal runs PowerShell and keeps its working directory', { timeout: 45000, skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-term-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, pickFolder: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const address = oUrl.origin.replace('http:', 'ws:') + '/terminal';
  const denied = new WebSocket(address, { origin: 'https://example.org' });
  const [error] = await once(denied, 'error');
  assert.match(error.message, /403/);
  const socket = new WebSocket(address, { origin: oUrl.origin });
  t.after(() => socket.terminate());
  await once(socket, 'open');
  const send = frame => socket.send(JSON.stringify(frame));
  send({ project: sProject, cols: 120, rows: 25 });
  const [ready] = await once(socket, 'message');
  assert.deepEqual(JSON.parse(ready), { ready: true });
  let output = '';
  socket.on('message', data => { output += data.toString(); });
  const waitFor = async text => {
    for (let i = 0; i < 300; i++) {
      if (output.includes(text)) return;
      await delay(50);
    }
    assert.fail(`Missing ${text}: ${output}`);
  };
  send({ cols: 100, rows: 30 });
  send({ input: '$answer = Read-Host ("type" + "Here")\r' });
  await waitFor('typeHere:');
  send({ input: 'test-value\r' });
  send({ input: 'cd ..\r' });
  send({ input: 'Write-Host "${answer}:$((Get-Location).ProviderPath)"\r' });
  await waitFor(`test-value:${sHome}`);
  send({ input: 'node -p "[process.stdin.isTTY, process.stdout.isTTY].join(123)"\r' });
  await waitFor('true123true');
  const closed = once(socket, 'close');
  send({ input: 'exit 7\r' });
  assert.match((await closed)[1].toString(), /code 7/);
});

test('pasted images ride the transcript and reach the provider as content parts', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-images-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sPng = 'data:image/png;base64,iVBORw0KGgo=';
  const aSeen = [];
  const provider = { async *stream({ messages }) {
    aSeen.push(messages);
    yield { textDelta: 'Seen.' };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: process.cwd(), model: 'fixture' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify(oBody) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  const project = (await call({ action: 'state' })).projects[0];
  const { id } = await call({ action: 'send', project, task: 'What is in @image-1?', images: [{ url: sPng }] });
  for (let i = 0; i < 100; i++) {
    const oDetail = await call({ action: 'detail', id });
    if (!oDetail.busy) break;
    await delay(20);
  }
  const aMessages = (await call({ action: 'detail', id })).messages;
  const message = aMessages.find(o => o.images);
  assert.equal(message.content, 'What is in @image-1?');
  assert.deepEqual(message.images, [{ url: sPng }]);
  const oLast = aSeen.at(-1).find(o => Array.isArray(o.content));
  assert.ok(Array.isArray(oLast.content));
  assert.deepEqual(oLast.content.at(-1), { type: 'image_url', image_url: { url: sPng } });
  await assert.rejects(() => call({ action: 'send', id, task: 'What is in @image-1?' }), /paste the image again/);
  await assert.rejects(() => call({ action: 'send', id, task: 'nope', images: [{ url: 'https://example.com/cat.png' }] }),
    /PNG, JPEG, WebP or GIF/);
  await assert.rejects(() => call({ action: 'send', id, task: 'nope', images: Array.from({ length: 9 }, () => ({ url: sPng })) }),
    /eight/);
});

test('the @ file picker index skips noise and stays inside the project', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-index-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'Workspace');
  const put = async sRel => mkdir(path.dirname(path.join(sProject, sRel)), { recursive: true })
    .then(() => writeFile(path.join(sProject, sRel), 'x'));
  for (const sRel of ['README.md', 'web/public/app.js', 'web/public/index.html', 'core/loop.js', 'package.json',
    'package-lock.json', 'node_modules/express/index.js', '.git/config', 'build/app.min.js', 'logo.svg', 'docs/guide.pdf']) {
    await put(sRel);
  }
  const aIndex = await workspaceIndex(sProject);
  const aNames = aIndex.map(o => o.file);
  assert.deepEqual(aNames, ['core/loop.js', 'logo.svg', 'package.json', 'README.md',
    'web/public/app.js', 'web/public/index.html']);
  const aServer = await (async () => {
    const provider = { async *stream() { yield { textDelta: 'ok' }; } };
    const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: sProject, model: 'fixture' });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const oUrl = new URL(url);
    const r = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ action: 'workspace-files', project: sProject }) });
    assert.equal(r.status, 200);
    return r.json();
  })();
  assert.deepEqual(aServer, aIndex);
});

test('a queued image message survives the steer/requeue path with its images', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-steerimg-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sPng = 'data:image/png;base64,iVBORw0KGgo=';
  const aSeen = [];
  const oGate = Promise.withResolvers();
  let i = 0;
  const provider = { async *stream({ messages }) {
    aSeen.push(messages);
    if (++i === 1) { await oGate.promise; }
    yield { textDelta: 'done' };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: process.cwd(), model: 'fixture' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify(oBody) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  const project = (await call({ action: 'state' })).projects[0];
  const { id } = await call({ action: 'send', project, task: 'first' });
  await delay(100);
  try { await call({ action: 'send', id, task: 'look at @image-1', images: [{ url: sPng }] }); }
  finally { oGate.resolve(); }
  for (let iAttempt = 0; iAttempt < 200; iAttempt++) {
    if (!(await call({ action: 'detail', id })).busy) break;
    await delay(20);
  }
  const aDetail = await call({ action: 'detail', id });
  const aUser = aDetail.messages.filter(o => o.role === 'user');
  assert.equal(aUser.at(-1).content, 'look at @image-1');
  assert.deepEqual(aUser.at(-1).images, [{ url: sPng }]);
  const oSteered = aSeen.at(-1).find(o => o.role === 'user' && Array.isArray(o.content));
  assert.equal(oSteered.content.at(0).text, 'look at @image-1');
  assert.deepEqual(oSteered.content.at(-1).image_url, { url: sPng });
});

test('drafts can be discarded through the mail action endpoint', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-draftdel-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const { url, server } = await startWeb({ port: 0, home: sHome, updateStatus: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`,
      'Content-Type': 'application/json' }, body: JSON.stringify(oBody) });
    return { status: oResponse.status, data: await oResponse.json() };
  };
  const project = (await call({ action: 'state' })).data.projects[0];
  const draft = (await call({ action: 'draft', project, task: 'to delete' })).data;
  assert.equal((await call({ action: 'discard-draft', project, key: draft.key })).status, 200);
  const oState = (await call({ action: 'state' })).data;
  assert.deepEqual(oState.drafts, []);
  assert.equal((await call({ action: 'discard-draft', project, key: draft.key })).status, 200);
});

test('a second shortcut opens the owning workbench', { skip: process.platform !== 'win32' }, async t => {
  const server = new EventEmitter();
  const home = `test-${process.pid}`;
  const windows = [];
  t.after(() => server.emit('close'));
  await launchWorkbench(home, async () => ({ server, url: 'private-url' }), (url, { browser }) => windows.push([url, browser]));
  await launchWorkbench(home, () => assert.fail('started a second server'), () => assert.fail('wrong owner'), 'chrome');
  assert.deepEqual(windows, [['private-url', 'edge'], ['private-url', 'chrome']]);
});

test('only idle archived conversations can be deleted and their drafts are removed', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-archive-delete-'));
  const turn = Promise.withResolvers();
  const provider = { async *stream() { await turn.promise; yield { textDelta: 'Done' }; } };
  const { url, server } = await startWeb({ port: 0, cwd: home, home, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => {
    turn.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  async function call(action, fields = {}) {
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: home, task: 'Test archive deletion', ...fields }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  const { id } = await call('send', { babysit: true });
  await assert.rejects(call('delete-conversation', { id }), /archive the conversation/i);
  await call('archive', { id });
  await assert.rejects(call('delete-conversation', { id }), /wait for the conversation/i);
  await assert.rejects(call('archive-cleanup', { rules: { project: home, before: null, keyword: '' }, ids: [id] }), /wait for the conversation/i);
  turn.resolve();
  for (let i = 0; i < 100 && (await call('detail', { id })).busy; i++) await delay(50);
  await call('unarchive', { id });
  assert.equal((await call('detail', { id })).archived, false);
  const draft = await call('draft', { id, runAt: Date.now() + 60_000 });
  assert.equal(draft.created, draft.updated);
  await delay(20);
  const edited = await call('draft', { id, key: draft.key, runAt: Date.now() + 120_000 });
  assert.equal(edited.created, draft.created);
  assert.ok(edited.updated > draft.updated);
  const keep = await call('draft');
  await call('archive', { id });
  assert.deepEqual(await call('delete-conversation', { id }), { deleted: true });
  await assert.rejects(stat(path.join(home, 'sessions', id)), { code: 'ENOENT' });
  const state = await call('state');
  assert.deepEqual(state.chats, []);
  assert.deepEqual(state.drafts.map(draft => draft.key), [keep.key]);
  const saved = JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.archived, []);
  assert.equal(Object.hasOwn(saved.babysit, id), false);
});

test('archive cleanup rechecks the confirmed match set and removes only the matching archives', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-archive-cleanup-'));
  const other = path.join(home, 'other');
  await mkdir(other);
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ projects: [other] }));
  const provider = { async *stream() { yield { textDelta: 'Done' }; } };
  const { url, server } = await startWeb({ port: 0, cwd: home, home, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  async function call(action, fields = {}) {
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: home, ...fields }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  async function conversation(task, project = home, archive = true) {
    const { id } = await call('send', { task, project });
    for (let i = 0; i < 100 && (await call('detail', { id })).busy; i++) await delay(20);
    if (archive) await call('archive', { id });
    return id;
  }
  const first = await conversation('Weekly Report');
  const second = await conversation('Another weekly report');
  const keep = await conversation('Unrelated');
  const outside = await conversation('Weekly report', other);
  const inbox = await conversation('Weekly report', home, false);
  const rules = { project: home, before: Date.now() + 60_000, keyword: ' WEEKLY REPORT ' };
  await assert.rejects(call('archive-cleanup', { rules: { project: '', before: null, keyword: '' }, ids: [first] }), /at least one cleanup rule/i);
  await assert.rejects(call('archive-cleanup', { rules, ids: [first] }), /matches have changed/);
  await assert.rejects(call('archive-cleanup', { rules: { ...rules, before: 1 }, ids: [first, second] }), /matches have changed/);
  await assert.rejects(call('archive-cleanup', { rules, ids: [first, inbox] }), /matches have changed/);
  const { deleted, error } = await call('archive-cleanup', { rules, ids: [first, second] });
  assert.deepEqual(new Set(deleted), new Set([first, second]));
  assert.equal(error, '');
  assert.deepEqual(new Set((await call('state')).chats.map(row => row.id)), new Set([keep, outside, inbox]));
  for (const id of deleted) await assert.rejects(stat(path.join(home, 'sessions', id)), { code: 'ENOENT' });
});

test('running a saved draft consumes just that key and restores its conversation to Inbox', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'thinloop-draft-inbox-'));
  const provider = { async *stream() { yield { textDelta: 'Done' }; } };
  const { url, server } = await startWeb({ port: 0, cwd: home, home, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  async function call(action, fields = {}) {
    const response = await fetch(new URL('/api', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: home, task: 'same prompt', ...fields }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  const keep = await call('draft');
  const first = await call('draft');
  const { id } = await call('send', { key: first.key });
  const followup = await call('draft', { id });
  await call('archive', { id });
  await call('send', { id, key: followup.key });
  await assert.rejects(call('send', { id, key: followup.key }), /already dispatched/);
  const state = await call('state');
  assert.deepEqual(state.drafts.map(d => d.key), [keep.key]);
  assert.deepEqual(state.chats.map(c => [c.id, c.archived]), [[id, false]]);
  const saved = JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.drafts.map(d => d.key), [keep.key]);
  assert.deepEqual(saved.archived, []);
  // Wait for asynchronous turn writes before removing the session directory.
  for (let i = 0; i < 100 && (await call('detail', { id })).busy; i++) await delay(50);
});

test('split view metadata tracks turns, tokens, started time and git file stats across restart', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-split-'));
  const sRepo = path.join(sHome, 'repo');
  await mkdir(sRepo, { recursive: true });
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => exec('git', args, { cwd: sRepo, windowsHide: true });
  await git('init', '--quiet', '-b', 'main');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(sRepo, 'keep.txt'), 'v1\n');
  await writeFile(path.join(sRepo, 'drop.txt'), 'gone1\ngone2\n');
  await git('add', '-A');
  await git('commit', '-m', 'init');
  await writeFile(path.join(sRepo, 'keep.txt'), 'v2\nline2\n');
  await rm(path.join(sRepo, 'drop.txt'));
  await writeFile(path.join(sRepo, 'fresh.txt'), 'new1\nnew2\nnew3\n');

  let iTurn = 0;
  const summaryRequests = [];
  const provider = { async *stream({ showSummary }) {
    iTurn++;
    summaryRequests.push(showSummary);
    yield { summaryDelta: `Thinking step ${iTurn}` };
    yield { textDelta: `Answer ${iTurn}.` };
    yield { usage: { prompt_tokens: 10 * iTurn, completion_tokens: 5 * iTurn, cached_tokens: 4 * iTurn } };
  } };
  const options = { provider, port: 0, home: sHome, cwd: sRepo, model: 'fixture', updateStatus: async () => null };
  let service = await startWeb(options);
  const close = async () => {
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
  };
  t.after(close);
  const call = async (action, fields = {}) => {
    const oUrl = new URL(service.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sRepo, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };
  const idle = async id => {
    for (let i = 0; i < 100; i++) {
      const oDet = await call('detail', { id });
      if (!oDet.busy) return oDet;
      await delay(25);
    }
    assert.fail('Turn did not finish');
  };

  const { id } = await call('send', { task: 'First prompt', effort: 'high' });
  await idle(id);
  await call('send', { id, task: 'Follow-up prompt', effort: 'low' });
  const oDetail = await idle(id);
  assert.ok(Number.isFinite(oDetail.started));
  assert.deepEqual(oDetail.tokens, { input: 30, output: 15, cached: 12 });
  assert.equal(oDetail.turns.length, 2);
  assert.equal(oDetail.turns[0].prompt, 'First prompt');
  assert.equal(oDetail.turns[0].effort, 'high');
  assert.equal(oDetail.turns[0].model, 'fixture');
  assert.equal(oDetail.turns[0].summary, 'Thinking step 1');
  assert.ok(Number.isFinite(oDetail.turns[0].startedAt) && Number.isFinite(oDetail.turns[0].finishedAt));
  assert.equal(oDetail.turns[1].prompt, 'Follow-up prompt');
  assert.equal(oDetail.turns[1].effort, 'low');
  assert.equal(oDetail.turns[1].summary, 'Thinking step 2');

  const oStats = await call('file-stats', { id });
  assert.deepEqual(oStats, { added: 1, edited: 1, deleted: 1, rowsAdded: 5, rowsDeleted: 3, available: true });
  assert.ok(Number.isFinite(oDetail.turns[0].elapsedMs) && oDetail.turns[0].elapsedMs >= 0);

  // Restart server and verify persisted turns, started time and cumulative tokens survive.
  await close();
  service = await startWeb(options);
  const oRestored = await call('detail', { id });
  assert.equal(oRestored.started, oDetail.started);
  assert.deepEqual(oRestored.selection, oDetail.selection);
  assert.equal(oRestored.selection.effort, 'low');
  assert.deepEqual(oRestored.tokens, { input: 30, output: 15, cached: 12 });
  assert.equal(oRestored.turns.length, 2);
  assert.equal(oRestored.turns[1].summary, 'Thinking step 2');
  await call('preferences', { mode: 'update', preferences: { reasoningSummaries: false } });
  assert.equal((await call('state')).preferences.reasoningSummaries, false);
  await call('send', { id, task: 'No summary', effort: 'low' });
  const withoutSummary = await idle(id);
  assert.ok(!withoutSummary.turns[2].summary);
  assert.equal(withoutSummary.selection.effort, 'low');
  assert.equal(withoutSummary.messages.at(-1).content, 'Answer 3.');
  await call('preferences', { mode: 'update', preferences: { reasoningSummaries: true } });
  await call('send', { id, task: 'Restore summary', effort: 'low' });
  assert.equal((await idle(id)).turns[3].summary, 'Thinking step 4');
  assert.deepEqual(summaryRequests, [true, true, false, true]);
});

test('rollback clears a stopped turn with no edits and returns the prompt, but is blocked once files are edited', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-rollback-'));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  let iCalls = 0;
  let oFirstStreaming = Promise.withResolvers();
  let oSecondStreaming = Promise.withResolvers();
  const provider = { async *stream({ signal }) {
    iCalls++;
    if (iCalls === 1) {
      yield { textDelta: 'Starting...' };
      oFirstStreaming.resolve();
      await delay(30000, null, { signal });
    }
    if (iCalls === 2) {
      yield { textDelta: 'First reply.' };
      return;
    }
    if (iCalls === 3) {
      yield { textDelta: 'Second partial...' };
      oSecondStreaming.resolve();
      await delay(30000, null, { signal });
    }
    yield { textDelta: 'Done.' };
  } };
  const { server, url } = await startWeb({ home: sHome, cwd: sProject, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(sHome, { recursive: true, force: true }); });
  const oUrl = new URL(url);
  async function call(action, fields = {}, iExpected = 200) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, iExpected, JSON.stringify(oData));
    return oData;
  }
  async function idle(id) {
    for (let i = 0; i < 200; i++) {
      const oDet = await call('detail', { id });
      if (!oDet.busy) return oDet;
      await delay(25);
    }
    assert.fail('Timed out waiting for turn to stop');
  }

  // Case 1: first turn cancelled before any file edits -> canRollback is true and rollback removes the empty conversation
  const oFirst = await call('send', { task: 'Oops sent too soon' });
  await oFirstStreaming.promise;
  await call('stop', { id: oFirst.id, runId: oFirst.runId });
  const oStoppedFirst = await idle(oFirst.id);
  assert.equal(oStoppedFirst.status, 'Stopped');
  assert.equal(oStoppedFirst.canRollback, true);
  const oRolledFirst = await call('rollback', { id: oFirst.id });
  assert.equal(oRolledFirst.rolledBack, true);
  assert.equal(oRolledFirst.removed, true);
  assert.equal(oRolledFirst.prompt, 'Oops sent too soon');
  const oStateAfterFirst = await call('state');
  assert.equal(oStateAfterFirst.chats.some(o => o.id === oFirst.id), false);

  // Case 2: follow-up turn cancelled before edits -> restores previous context and keeps conversation
  const oSecond = await call('send', { task: 'Keep this turn' });
  await idle(oSecond.id);
  const oFollow = await call('send', { id: oSecond.id, task: 'Cancel this follow-up' });
  await oSecondStreaming.promise;
  await call('stop', { id: oSecond.id, runId: oFollow.runId });
  const oStoppedFollow = await idle(oSecond.id);
  assert.equal(oStoppedFollow.canRollback, true);
  const oRolledFollow = await call('rollback', { id: oSecond.id });
  assert.equal(oRolledFollow.removed, false);
  assert.equal(oRolledFollow.prompt, 'Cancel this follow-up');
  const oRestored = await call('detail', { id: oSecond.id });
  assert.equal(oRestored.canRollback, false);
  assert.equal(oRestored.status, 'Completed');
  assert.equal(oRestored.messages.at(-1).content, 'First reply.');

  // Case 3: shell turn that edits a file before being stopped -> canRollback is false and rollback fails
  await call('send', { id: oSecond.id, task: '!echo first > edited.txt' });
  await idle(oSecond.id);
  const oShell = await call('send', { id: oSecond.id, task: '!powershell.exe -NoProfile -Command "Set-Content edited.txt hi; Start-Sleep -Seconds 30"' });
  for (let i = 0; i < 200; i++) {
    if ((await readFile(path.join(sProject, 'edited.txt'), 'utf8').catch(() => '')).trim() === 'hi') break;
    await delay(25);
  }
  await call('stop', { id: oSecond.id, runId: oShell.runId });
  const oStoppedShell = await idle(oSecond.id);
  assert.equal(oStoppedShell.status, 'Stopped');
  assert.equal(oStoppedShell.canRollback, false);
  assert.equal(oStoppedShell.editablePrompt, null);
  await call('rollback', { id: oSecond.id }, 400);
});

test('skill-index lists global skills and inline /skill-name expands when sent', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-skill-picker-'));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const aSeen = [];
  const provider = { async *stream({ messages }) {
    aSeen.push(messages.at(-1).content);
    yield { textDelta: 'OK' };
  } };
  const { server, url } = await startWeb({ home: sHome, cwd: sProject, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(sHome, { recursive: true, force: true }); });
  const oUrl = new URL(url);
  async function call(action, fields = {}) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  }
  const aSkills = await call('skill-index');
  assert.ok(aSkills.some(o => o.name === 'playwright'), 'starter playwright skill is listed');
  assert.ok(aSkills.some(o => o.name === 'windows-shell'), 'starter windows-shell skill is listed');
  const { id } = await call('send', { task: 'Please test this page with /playwright thanks' });
  let oFinal;
  for (let i = 0; i < 100; i++) {
    oFinal = await call('detail', { id });
    if (!oFinal.busy) break;
    await delay(25);
  }
  // Inference sees the expanded SKILL.md body, while the saved transcript prompt stays clean.
  assert.match(aSeen[0], /playwright/i);
  assert.match(aSeen[0], /---/);
  const oUserMsg = oFinal.messages.find((o, i) => o.role === 'user' && i > 1);
  assert.equal(oUserMsg.content, 'Please test this page with /playwright thanks');
});

test('steering marks transcript messages, records turn steers, clears steerPreview on consume and stays off the wire', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-steer-split-'));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oStep1Gate = Promise.withResolvers();
  const oStep1Started = Promise.withResolvers();
  const oStep2Gate = Promise.withResolvers();
  const oStep2Started = Promise.withResolvers();
  const aWireBatches = [];
  let iCall = 0;
  const provider = { async *stream({ messages }) {
    aWireBatches.push(structuredClone(messages));
    iCall++;
    if (iCall === 1) {
      yield { summaryDelta: 'Working' };
      oStep1Started.resolve();
      await oStep1Gate.promise;
      yield { textDelta: 'Initial partial.' };
      return;
    }
    if (iCall === 2) {
      oStep2Started.resolve();
      await oStep2Gate.promise;
      yield { textDelta: 'Steered final reply.' };
    }
  } };
  const { server, url } = await startWeb({ home: sHome, cwd: sProject, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  async function call(action, fields = {}) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  }

  const { id } = await call('send', { task: 'Build the diagram UI' });
  await oStep1Started.promise;
  await call('send', { id, task: 'Put the side panel on the left' });

  const oWhileQueued = await call('detail', { id });
  assert.deepEqual(oWhileQueued.steerPreview, ['Put the side panel on the left']);
  assert.equal(oWhileQueued.steering, 1);

  oStep1Gate.resolve();
  await oStep2Started.promise;

  // Once consumed by takeSteering, steerPreview clears and live carries a steer-tagged user event
  const oWhileSteered = await call('detail', { id });
  assert.deepEqual(oWhileSteered.steerPreview, []);
  assert.equal(oWhileSteered.steering, 0);
  const aLiveUsers = oWhileSteered.live.filter(o => o.type === 'user');
  assert.equal(aLiveUsers.length, 2);
  assert.equal(Boolean(aLiveUsers[0].steer), false);
  assert.equal(aLiveUsers[1].steer, true);
  assert.equal(aLiveUsers[1].prompt, 'Put the side panel on the left');
  assert.equal(oWhileSteered.currentTurn.steers.length, 1);
  assert.equal(oWhileSteered.currentTurn.steers[0].prompt, 'Put the side panel on the left');

  oStep2Gate.resolve();
  let oDone;
  for (let i = 0; i < 100; i++) {
    oDone = await call('detail', { id });
    if (!oDone.busy) break;
    await delay(25);
  }
  assert.equal(oDone.busy, false);
  assert.equal(oDone.turns.length, 1);
  assert.equal(oDone.turns[0].prompt, 'Build the diagram UI');
  assert.equal(oDone.turns[0].steers.length, 1);
  assert.equal(oDone.turns[0].steers[0].prompt, 'Put the side panel on the left');
  const oSteerMsg = oDone.messages.find(o => o.role === 'user' && o.content === 'Put the side panel on the left');
  assert.equal(oSteerMsg?.steer, true);
  // steer metadata must not leak onto wire messages sent to the provider
  assert.equal(aWireBatches.length, 2);
  assert.ok(!aWireBatches[1].some(o => Object.hasOwn(o, 'steer') || Object.hasOwn(o, 'prompt')));
});

test('file-stats counts nested untracked files in git repos and falls back to conversation changes in non-git folders', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-filestats-'));
  const sNonGit = path.join(sHome, 'fresh-project');
  const sFreshGit = path.join(sHome, 'fresh-git');
  await mkdir(sNonGit, { recursive: true });
  await mkdir(path.join(sFreshGit, 'src'), { recursive: true });
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));

  await exec('git', ['init', '--quiet', '-b', 'main'], { cwd: sFreshGit, windowsHide: true });
  await writeFile(path.join(sFreshGit, 'src', 'a.js'), 'line1\nline2\nline3\n');
  await writeFile(path.join(sFreshGit, 'src', 'b.js'), 'one\ntwo\n');

  let iCall = 0;
  const provider = { async *stream() {
    iCall++;
    if (iCall === 1) {
      yield { toolCall: { id: 'c1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'mkdir -p src && printf "a\nb\nc\n" > src/new.js && printf "x\ny\n" > root.txt', timeoutMs: 15000 }) } } };
      return;
    }
    yield { textDelta: 'Created files.' };
  } };

  const { server, url } = await startWeb({ home: sHome, cwd: sNonGit, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  async function call(action, fields = {}) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sNonGit, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  }

  // Register sFreshGit as well via workspace-level check using workspaceAction directly
  const { workspaceAction } = await import('../web/workspace.js');
  const oGitStats = await workspaceAction(sFreshGit, { action: 'file-stats' });
  assert.equal(oGitStats.available, true);
  assert.equal(oGitStats.added, 2);
  assert.equal(oGitStats.rowsAdded, 5);

  // Non-git folder: run a shell turn that creates files, then query file-stats with conversation id
  const { id } = await call('send', { task: 'Create starter files' });
  for (let i = 0; i < 150; i++) {
    const oDet = await call('detail', { id });
    if (!oDet.busy) break;
    await delay(25);
  }
  const oNonGitStats = await call('file-stats', { id, project: sNonGit });
  assert.equal(oNonGitStats.available, true);
  assert.equal(oNonGitStats.added, 2);
  assert.equal(oNonGitStats.edited, 0);
  assert.equal(oNonGitStats.deleted, 0);
  assert.equal(oNonGitStats.rowsAdded, 5);
  assert.equal(oNonGitStats.rowsDeleted, 0);
});

test('context action appends code standards from instruction.md without mutating transcript.json', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-context-'));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  await writeFile(path.join(sHome, 'instruction.md'), '## Code standards\n\n- Use camelCase everywhere.\n\n## Setup\n\n- Run npm ci.\n', 'utf8');
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));

  const provider = { async *stream() { yield { textDelta: 'Ready.' }; } };
  const { server, url } = await startWeb({ home: sHome, cwd: sProject, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  async function call(action, fields = {}) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  }

  const { id } = await call('send', { task: 'Hello' });
  for (let i = 0; i < 100; i++) {
    if (!(await call('detail', { id })).busy) break;
    await delay(20);
  }
  const oDetail = await call('detail', { id });
  assert.doesNotMatch(oDetail.messages[0].content, /Use camelCase everywhere/);
  const oContext = await call('context', { id });
  assert.match(oContext.messages[0].content, /Use camelCase everywhere/);
  assert.doesNotMatch(oContext.messages[0].content, /Run npm ci/);
});

test('search matches keywords across prompts and responses with project, timeline and archived filters', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-search-'));
  const sProjA = path.join(sHome, 'alpha');
  const sProjB = path.join(sHome, 'beta');
  await mkdir(sProjA, { recursive: true });
  await mkdir(sProjB, { recursive: true });
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));

  const aReplies = ['Configured Power Automate exception handling with retry policy.', 'Added SQLite index for blog search.'];
  let iCall = 0;
  const provider = { async *stream() { yield { textDelta: aReplies[iCall++] ?? 'Done.' }; } };
  const { server, url } = await startWeb({ home: sHome, cwd: sProjA, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const oUrl = new URL(url);
  async function call(action, fields = {}) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProjA, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  }

  // Register second project via config / pickFolder isn't needed if we import or pass project after updating config
  await call('trust', { project: sProjB, value: true }).catch(() => {});
  const { id: idA } = await call('send', { project: sProjA, task: 'Build cloud flow for invoice alerts' });
  for (let i = 0; i < 100 && (await call('detail', { id: idA })).busy; i++) await delay(20);
  const { id: idB } = await call('send', { project: sProjA, task: 'Create local blog CLI' });
  for (let i = 0; i < 100 && (await call('detail', { id: idB })).busy; i++) await delay(20);

  // Keyword only in assistant response should match when scope='all' / includeResponses=true
  const oRespOnly = await call('search', { query: 'retry policy', scope: 'all', includeResponses: true, project: '' });
  assert.equal(oRespOnly.matches.length, 1);
  assert.equal(oRespOnly.matches[0].id, idA);
  assert.equal(oRespOnly.matches[0].snippets[0].role, 'response');

  // Multi-keyword spanning prompt AND response in the same conversation
  const oCross = await call('search', { query: 'invoice exception', scope: 'all', includeResponses: true, project: '' });
  assert.equal(oCross.matches.length, 1);
  assert.equal(oCross.matches[0].id, idA);
  assert.ok(oCross.matches[0].snippets.some(s => s.role === 'prompt'));
  assert.ok(oCross.matches[0].snippets.some(s => s.role === 'response'));

  // Prompts-only scope should not match response-only keyword
  const oPromptsOnly = await call('search', { query: 'retry policy', scope: 'prompts', includeResponses: false, project: '' });
  assert.equal(oPromptsOnly.matches.length, 0);

  // Timeline filter: future 'from' excludes current conversations, past 'from' includes them
  const oFuture = await call('search', { query: 'blog', scope: 'all', includeResponses: true, project: '', from: Date.now() + 60_000 });
  assert.equal(oFuture.matches.length, 0);
  const oRecent = await call('search', { query: 'blog', scope: 'all', includeResponses: true, project: '', from: Date.now() - 60_000, to: Date.now() + 60_000 });
  assert.equal(oRecent.matches.length, 1);
  assert.equal(oRecent.matches[0].id, idB);

  // Archived filter: excluded by default, returned when includeArchived=true
  await call('archive', { id: idB });
  const oDefaultArch = await call('search', { query: 'SQLite', scope: 'all', includeResponses: true, project: '' });
  assert.equal(oDefaultArch.matches.length, 0);
  const oWithArch = await call('search', { query: 'SQLite', scope: 'all', includeResponses: true, includeArchived: true, project: '' });
  assert.equal(oWithArch.matches.length, 1);
  assert.equal(oWithArch.matches[0].id, idB);
  const archiveOnly = await call('search', { query: 'create', mailbox: 'Archive' });
  assert.deepEqual(archiveOnly.matches.map(match => match.id), [idB]);
  const archiveExcludesInbox = await call('search', { query: 'invoice', mailbox: 'Archive' });
  assert.deepEqual(archiveExcludesInbox.matches, []);
});

test('project icons are detected from project favicons and served safely via /project-icon', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-icon-home-'));
  const sWithIcon = await mkdtemp(path.join(os.tmpdir(), 'thinloop-icon-proj-'));
  const sNoIcon = await mkdtemp(path.join(os.tmpdir(), 'thinloop-noicon-proj-'));
  t.after(() => Promise.all([
    rm(sHome, { recursive: true, force: true }),
    rm(sWithIcon, { recursive: true, force: true }),
    rm(sNoIcon, { recursive: true, force: true })
  ]));
  const sSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
  await writeFile(path.join(sWithIcon, 'favicon.svg'), sSvg);
  await writeFile(path.join(sHome, 'config.json'), JSON.stringify({ projects: [sWithIcon, sNoIcon] }));
  const provider = { async *stream() { yield { textDelta: 'ok' }; } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: sWithIcon, model: 'fixture' });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const headers = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const oRes = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers, body: JSON.stringify({ action: 'state' }) });
  const oState = await oRes.json();
  const sRealWithIcon = oState.projects.find(s => s.endsWith(path.basename(sWithIcon)));
  const sRealNoIcon = oState.projects.find(s => s.endsWith(path.basename(sNoIcon)));
  assert.ok(oState.projectIcons[sRealWithIcon], 'expected favicon URL for project with favicon.svg');
  assert.equal(oState.projectIcons[sRealNoIcon], undefined);
  const oIconRes = await fetch(`${oUrl.origin}${oState.projectIcons[sRealWithIcon]}`);
  assert.equal(oIconRes.status, 200);
  assert.match(oIconRes.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.equal(await oIconRes.text(), sSvg);
  const oUnknownRes = await fetch(`${oUrl.origin}/project-icon?project=${encodeURIComponent(sHome)}`);
  assert.equal(oUnknownRes.status, 404);
});

test('dropped non-image files attach into context via @filename and survive drafts and queue-drop', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-dropfiles-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const aSeen = [];
  const oGate = Promise.withResolvers();
  let iCalls = 0;
  const provider = { async *stream({ messages }) {
    aSeen.push(messages);
    if (++iCalls === 1) await oGate.promise;
    yield { textDelta: 'Received.' };
  } };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: sProject, model: 'fixture', updateStatus: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const oHeaders = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async (oBody, iStatus = 200) => {
    const oRes = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: oHeaders, body: JSON.stringify(oBody) });
    const oData = await oRes.json();
    assert.equal(oRes.status, iStatus, JSON.stringify(oData));
    return oData;
  };
  const aFiles = [
    { name: 'report.csv', content: 'col1,col2\n1,2', encoding: 'utf8', mime: 'text/csv', size: 13 },
    { name: 'my spec.pdf', content: Buffer.from('%PDF-1.4\0binary').toString('base64'), encoding: 'base64', mime: 'application/pdf', size: 15 }
  ];
  // Draft round-trips dropped files.
  const oDraft = await call({ action: 'draft', project: sProject, task: 'Review @report.csv and @"my spec.pdf"', files: aFiles });
  assert.equal(oDraft.files.length, 2);
  assert.equal(oDraft.files[0].name, 'report.csv');
  assert.equal(oDraft.files[1].encoding, 'base64');

  // Sending injects both text and binary dropped files into the model context without requiring them in the workspace.
  const { id } = await call({ action: 'send', project: sProject, key: oDraft.key, task: oDraft.task, files: oDraft.files });
  // Queue a second prompt with a dropped file, then pull it back via queue-drop to verify files survive.
  const oQueuedFile = { name: 'notes.md', content: '# Heading', encoding: 'utf8', mime: 'text/markdown', size: 9 };
  const oAfterQueue = await call({ action: 'send', id, queue: true, task: 'Also check @notes.md', files: [oQueuedFile] });
  assert.equal(oAfterQueue.queuePreview.length, 1);
  const oDropped = await call({ action: 'queue-drop', id, queueId: oAfterQueue.queuePreview[0].id });
  assert.equal(oDropped.prompt, 'Also check @notes.md');
  assert.equal(oDropped.files.length, 1);
  assert.equal(oDropped.files[0].name, 'notes.md');
  assert.equal(oDropped.files[0].content, '# Heading');

  oGate.resolve();
  for (let i = 0; i < 100; i++) {
    if (!(await call({ action: 'detail', id })).busy) break;
    await delay(20);
  }
  const oSentUser = aSeen[0].findLast(o => o.role === 'user');
  assert.match(oSentUser.content, /Review @report\.csv and @"my spec\.pdf"/);
  assert.match(oSentUser.content, /report\.csv:\ncol1,col2\n1,2/);
  assert.match(oSentUser.content, /my spec\.pdf \(binary file, application\/pdf, 15 bytes\):\n\[base64\]/);

  // Reject more than twelve attached files or invalid shapes.
  await call({ action: 'send', id, task: 'too many', files: Array.from({ length: 13 }, (_, n) => ({ name: `f${n}.txt`, content: 'x', encoding: 'utf8', size: 1 })) }, 400);
});

test('state strips draft attachment payloads while draft-detail returns them, and detail slims ok tool stdout unless full', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-slim-perf-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const sBigStdout = 'x'.repeat(50_000);
  const sPng = 'data:image/png;base64,' + Buffer.alloc(4096, 1).toString('base64');
  let iStep = 0;
  const provider = {
    async *stream() {
      if (++iStep === 1) {
        yield { toolCall: { id: 'c1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'echo hi', timeoutMs: 5000 }) } } };
      } else {
        yield { textDelta: 'Done.' };
      }
    }
  };
  const { url, server } = await startWeb({ provider, port: 0, home: sHome, cwd: sProject, model: 'fixture', updateStatus: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const oHeaders = { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' };
  const call = async oBody => {
    const oRes = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: oHeaders, body: JSON.stringify(oBody) });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };
  const sRealProject = (await call({ action: 'state' })).projects[0];
  const oDraft = await call({ action: 'draft', project: sRealProject, task: 'Check @image-1', images: [{ url: sPng, name: 'shot.png' }] });
  const oState = await call({ action: 'state' });
  assert.equal(oState.drafts.length, 1);
  assert.equal(oState.drafts[0].key, oDraft.key);
  assert.equal(oState.drafts[0].images, undefined, 'state must not embed base64 draft images');
  assert.equal(oState.drafts[0].imageCount, 1);
  const oFullDraft = await call({ action: 'draft-detail', key: oDraft.key });
  assert.equal(oFullDraft.images.length, 1);
  assert.equal(oFullDraft.images[0].url, sPng);

  // Create a session with a large ok tool result and verify detail({ slim: true }) omits bulky stdout while default keeps it.
  const { id } = await call({ action: 'send', project: sRealProject, task: 'run tool' });
  for (let i = 0; i < 100; i++) {
    if (!(await call({ action: 'detail', id })).busy) break;
    await delay(20);
  }
  const sTranscript = path.join(sHome, 'sessions', id, 'transcript.json');
  const aTranscript = JSON.parse(await readFile(sTranscript, 'utf8'));
  const oToolMsg = aTranscript.find(m => m.role === 'tool');
  assert.ok(oToolMsg, 'expected a tool message in transcript');
  oToolMsg.content = JSON.stringify({ exitCode: 0, timedOut: false, stdout: sBigStdout, stderr: '' });
  await writeFile(sTranscript, JSON.stringify(aTranscript, null, 2), 'utf8');

  const oSlimDetail = await call({ action: 'detail', id, slim: true });
  const oSlimTool = oSlimDetail.messages.find(m => m.role === 'tool');
  assert.equal(oSlimTool.content, '{}', 'slim detail should omit bulky stdout for successful tool calls');
  const oFullDetail = await call({ action: 'detail', id });
  const oFullTool = oFullDetail.messages.find(m => m.role === 'tool');
  assert.ok(oFullTool.content.includes(sBigStdout), 'default detail must preserve full tool output');
});

test('mark-complete clears Needs input status and persists across server restart', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-mark-complete-'));
  const sProject = path.join(sHome, 'proj');
  await mkdir(sProject, { recursive: true });
  const provider = {
    async *stream() {
      yield { textDelta: 'All done! Let me know if you want me to deploy it.' };
      yield { usage: { prompt_tokens: 1, completion_tokens: 1 } };
    }
  };
  let oWeb = await startWeb({ home: sHome, cwd: sProject, port: 0, provider, updateStatus: async () => null });
  t.after(async () => {
    oWeb.server.closeAllConnections();
    if (oWeb.server.listening) await new Promise(resolve => oWeb.server.close(resolve));
    await rm(sHome, { recursive: true, force: true });
  });
  const call = async (oWebInst, oBody) => {
    const oRes = await fetch(new URL('/api', oWebInst.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${new URL(oWebInst.url).hash.slice(1)}` },
      body: JSON.stringify(oBody)
    });
    assert.equal(oRes.status, 200);
    return oRes.json();
  };
  const { id } = await call(oWeb, { action: 'send', project: sProject, task: 'hello' });
  for (let i = 0; i < 100; i++) {
    if (!(await call(oWeb, { action: 'detail', id })).busy) break;
    await delay(20);
  }
  const oBefore = (await call(oWeb, { action: 'state' })).chats.find(c => c.id === id);
  assert.equal(oBefore.status, 'Needs input');

  const oUpdated = await call(oWeb, { action: 'mark-complete', id });
  assert.equal(oUpdated.status, 'Completed');

  // Restart server and verify Completed status persists
  oWeb.server.closeAllConnections();
  await new Promise(resolve => oWeb.server.close(resolve));
  oWeb = await startWeb({ home: sHome, cwd: sProject, port: 0, provider, updateStatus: async () => null });
  const oAfterRestart = (await call(oWeb, { action: 'state' })).chats.find(c => c.id === id);
  assert.equal(oAfterRestart.status, 'Completed');
});
