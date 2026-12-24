import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  exportConversationsBundle,
  importConversationsBundle,
  parseVsCodeSession,
  parseCopilotSession,
  parseCodexRollout,
  parseOpenCodeExport,
  parseUploadedExternalFile,
  discoverExternalSessions,
  importExternalSessions
} from '../core/portability.js';
import { startWeb } from '../web/server.js';

test('export and import round-trip ThinLoop conversations across devices keeps the original workspace', async t => {
  const sRoot = await mkdtemp(path.join(os.tmpdir(), 'thinloop-port-'));
  const sHomeA = path.join(sRoot, 'home-a');
  const sHomeB = path.join(sRoot, 'home-b');
  const sProjA = path.join(sRoot, 'proj-a');
  const sProjB = path.join(sRoot, 'proj-b');
  await mkdir(sProjA, { recursive: true });
  await mkdir(sProjB, { recursive: true });
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));

  const provider = { async *stream() { yield { textDelta: 'Portable reply.' }; } };
  const oWebA = await startWeb({ home: sHomeA, cwd: sProjA, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { oWebA.server.closeAllConnections(); await new Promise(r => oWebA.server.close(r)); });

  const callA = async (action, fields = {}) => {
    const oUrl = new URL(oWebA.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProjA, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  const { id } = await callA('send', { task: 'First portable prompt' });
  for (let i = 0; i < 100 && (await callA('detail', { id })).busy; i++) await delay(20);
  await callA('draft', { task: 'Unsent portable draft' });

  const oBundle = await callA('export-conversations');
  assert.equal(oBundle.format, 'thinloop-conversations');
  assert.equal(oBundle.conversations.length, 1);
  assert.equal(oBundle.drafts.length, 1);

  // Simulate another device where sProjA no longer exists
  oBundle.conversations[0].workspace = path.join(sRoot, 'nonexistent-old-device-path');
  oBundle.drafts[0].project = path.join(sRoot, 'nonexistent-old-device-path');

  const oWebB = await startWeb({ home: sHomeB, cwd: sProjB, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { oWebB.server.closeAllConnections(); await new Promise(r => oWebB.server.close(r)); });
  const callB = async (action, fields = {}) => {
    const oUrl = new URL(oWebB.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProjB, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  const oImported = await callB('import-conversations', { bundle: oBundle, targetProject: sProjB, onConflict: 'skip' });
  assert.equal(oImported.imported, 1);
  assert.equal(oImported.skipped, 0);
  assert.equal(oImported.draftsImported, 1);

  // Re-importing with skip ignores duplicate ID
  const oAgain = await callB('import-conversations', { bundle: oBundle, targetProject: sProjB, onConflict: 'skip' });
  assert.equal(oAgain.imported, 0);
  assert.equal(oAgain.skipped, 1);

  const oStateB = await callB('state');
  assert.equal(oStateB.chats.length, 1);
  assert.equal(oStateB.chats[0].id, id);
  // The conversation keeps the workspace from the exporting device instead of
  // silently collapsing onto the runtime's startup project.
  const sOriginalWorkspace = path.join(sRoot, 'nonexistent-old-device-path');
  assert.equal(oStateB.chats[0].project, sOriginalWorkspace);
  const oDetailB = await callB('detail', { id });
  assert.match(oDetailB.messages[0].content, new RegExp(sOriginalWorkspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(oDetailB.messages.at(-1).content, 'Portable reply.');
});

test('importing a bundle keeps each record workspace distinct instead of collapsing onto one project', async t => {
  const sRoot = await mkdtemp(path.join(os.tmpdir(), 'thinloop-import-keep-'));
  const sHome = path.join(sRoot, 'home');
  const sProj = path.join(sRoot, 'startup-project');
  await mkdir(sProj, { recursive: true });
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));

  const provider = { async *stream() { yield { textDelta: 'ok' }; } };
  const oWeb = await startWeb({ home: sHome, cwd: sProj, port: 0, model: 'fixture', provider, updateStatus: async () => null });
  t.after(async () => { oWeb.server.closeAllConnections(); await new Promise(r => oWeb.server.close(r)); });
  const oUrl = new URL(oWeb.url);
  const call = async (action, fields = {}) => {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProj, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  // A bundle exported from another device: several projects whose folders do
  // not exist on this machine (OneDrive paths, removed repos).
  const aMissing = ['OneDrive \\ Documents \\ Flow-Diagram', 'OneDrive \\ Documents \\ ThinLoop', 'OneDrive \\ Documents \\ blogs']
    .map(sSuffix => path.join(sRoot, sSuffix));
  const oBundle = {
    format: 'thinloop-conversations',
    version: 1,
    conversations: aMissing.map((sWorkspace, iIndex) => ({
      id: `0${iIndex}000000-0000-4000-8000-00000000000${iIndex}`,
      workspace: sWorkspace,
      started: 1798000000000 + iIndex,
      selection: { provider: 'fixture', model: 'fixture' },
      title: `Missing workspace ${iIndex}`,
      messages: [{ role: 'user', content: `Prompt ${iIndex}` }, { role: 'assistant', content: `Reply ${iIndex}` }]
    }))
  };

  const oImp = await call('import-external-file', {
    filename: 'thinloop-all.json',
    content: JSON.stringify(oBundle),
    targetProject: sProj,
    onConflict: 'skip'
  });
  assert.equal(oImp.imported, 3);
  assert.equal(oImp.failed, 0);
  assert.equal(oImp.projects.length, 3);
  for (const sWorkspace of aMissing) assert.ok(oImp.projects.includes(sWorkspace));

  const oState = await call('state');
  assert.equal(oState.chats.length, 3);
  const aProjects = oState.chats.map(o => o.project).sort();
  assert.deepEqual(aProjects, [...aMissing].sort());
});
test('external harness parsers handle VS Code (.json and .jsonl), GitHub Copilot, Codex, and OpenCode formats', () => {
  // 1. VS Code JSONL delta format
  const sVsJsonl = [
    JSON.stringify({ kind: 0, v: { version: 3, creationDate: 1780000000000, sessionId: 'vs-1', requests: [] } }),
    JSON.stringify({ kind: 1, k: ['customTitle'], v: 'Fix SharePoint sync' }),
    JSON.stringify({ kind: 2, k: ['requests'], v: [{
      timestamp: 1780000010000,
      modelId: 'copilot/gpt-5.4',
      message: { text: 'Fix the sync bug' },
      response: [
        { kind: 'thinking', value: 'Checking sync module' },
        { value: 'I found the race condition and fixed it.' }
      ]
    }] })
  ].join('\n');
  const oVs = parseVsCodeSession(sVsJsonl, { file: 'vs-1.jsonl', workspace: 'C:\\dev\\demo' });
  assert.equal(oVs.source, 'vscode');
  assert.equal(oVs.title, 'Fix SharePoint sync');
  assert.equal(oVs.messages.length, 2);
  assert.equal(oVs.messages[0].content, 'Fix the sync bug');
  assert.equal(oVs.messages[1].content, 'I found the race condition and fixed it.');
  assert.equal(oVs.turns[0].summary, 'Checking sync module');
  assert.equal(oVs.selection.model, 'gpt-5.4');

  // 2. GitHub Copilot CLI events.jsonl + workspace.yaml
  const sCopEvents = [
    JSON.stringify({ type: 'session.start', data: { sessionId: 'cop-1', startTime: '2026-12-22T10:00:00Z', selectedModel: 'claude-sonnet-5.5', context: { cwd: 'C:\\dev\\app' } } }),
    JSON.stringify({ type: 'user.message', timestamp: '2026-12-22T10:00:05Z', data: { content: 'List open PRs' } }),
    JSON.stringify({ type: 'assistant.message', timestamp: '2026-12-22T10:00:09Z', data: { model: 'claude-sonnet-5.5', content: 'You have 2 open PRs.' } })
  ].join('\n');
  const oCop = parseCopilotSession(sCopEvents, { workspaceYaml: 'id: cop-1\ncwd: C:\\dev\\app\nname: PR Check\n' });
  assert.equal(oCop.source, 'copilot');
  assert.equal(oCop.title, 'PR Check');
  assert.equal(oCop.messages.length, 2);
  assert.equal(oCop.messages[1].content, 'You have 2 open PRs.');

  // 3. Codex rollout JSONL
  const sCodex = [
    JSON.stringify({ timestamp: '2026-12-22T11:00:00Z', type: 'session_meta', payload: { id: 'cdx-1', cwd: 'C:\\dev\\codex', model: 'gpt-5.3-codex' } }),
    JSON.stringify({ timestamp: '2026-12-22T11:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>ignored</environment_context>' }] } }),
    JSON.stringify({ timestamp: '2026-12-22T11:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add unit tests' }] } }),
    JSON.stringify({ timestamp: '2026-12-22T11:00:05Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Inspecting test runner' }] } }),
    JSON.stringify({ timestamp: '2026-12-22T11:00:08Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added 4 unit tests.' }] } })
  ].join('\n');
  const oCdx = parseCodexRollout(sCodex, { file: 'rollout-cdx-1.jsonl' });
  assert.equal(oCdx.source, 'codex');
  assert.equal(oCdx.messages.length, 2);
  assert.equal(oCdx.messages[0].content, 'Add unit tests');
  assert.equal(oCdx.messages[1].content, 'Added 4 unit tests.');
  assert.equal(oCdx.turns[0].summary, 'Inspecting test runner');

  // 4. OpenCode JSON export
  const oOc = parseOpenCodeExport({
    info: { id: 'oc-1', title: 'Refactor router', directory: 'C:\\dev\\oc', time: { created: 1780000000000, updated: 1780000020000 } },
    messages: [
      { info: { role: 'user', time: { created: 1780000001000 } }, parts: [{ type: 'text', text: 'Clean up routes' }] },
      { info: { role: 'assistant', providerID: 'opencode', modelID: 'glm-5', time: { created: 1780000005000, completed: 1780000010000 } }, parts: [
        { type: 'reasoning', text: 'Checking route handlers' },
        { type: 'text', text: 'Routes refactored.' }
      ] }
    ]
  });
  assert.equal(oOc.source, 'opencode');
  assert.equal(oOc.title, 'Refactor router');
  assert.equal(oOc.messages.length, 2);
  assert.equal(oOc.messages[1].content, 'Routes refactored.');
  assert.equal(oOc.selection.model, 'glm-5');

  // Auto-detect uploaded external file
  const oDetected = parseUploadedExternalFile('rollout-cdx-1.jsonl', sCodex);
  assert.equal(oDetected.kind, 'external');
  assert.equal(oDetected.sessions[0].source, 'codex');
});

test('discoverExternalSessions and external-sessions-import scan and import VS Code, Copilot, Codex and OpenCode fixtures', async t => {
  const sRoot = await mkdtemp(path.join(os.tmpdir(), 'thinloop-ext-'));
  const sHome = path.join(sRoot, 'thinloop-home');
  const sTarget = path.join(sRoot, 'target-project');
  const sVsUser = path.join(sRoot, 'vscode-user');
  const sCopRoot = path.join(sRoot, 'copilot-state');
  const sCodexRoot = path.join(sRoot, 'codex-home');
  const sOpenCodeRoot = path.join(sRoot, 'opencode-home');

  await mkdir(sTarget, { recursive: true });
  await mkdir(path.join(sVsUser, 'workspaceStorage', 'abc123', 'chatSessions'), { recursive: true });
  await mkdir(path.join(sCopRoot, '11111111-1111-4111-8111-111111111111'), { recursive: true });
  await mkdir(path.join(sCodexRoot, 'sessions', '2026', '12', '22'), { recursive: true });
  await mkdir(path.join(sOpenCodeRoot, 'storage', 'session', 'proj1'), { recursive: true });
  await mkdir(path.join(sOpenCodeRoot, 'storage', 'message', 'ses_oc1'), { recursive: true });
  await mkdir(path.join(sOpenCodeRoot, 'storage', 'part', 'msg_u1'), { recursive: true });
  await mkdir(path.join(sOpenCodeRoot, 'storage', 'part', 'msg_a1'), { recursive: true });
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));

  // VS Code fixture
  await writeFile(path.join(sVsUser, 'workspaceStorage', 'abc123', 'workspace.json'), JSON.stringify({ folder: pathToFileURL(sTarget).href }));
  await writeFile(path.join(sVsUser, 'workspaceStorage', 'abc123', 'chatSessions', 's1.json'), JSON.stringify({
    version: 3, creationDate: 1780000000000, sessionId: 's1', customTitle: 'VS Code Session',
    requests: [{ timestamp: 1780000001000, modelId: 'copilot/gpt-5.4', message: { text: 'Hello from VS Code' }, response: [{ value: 'Hi from Copilot in VS Code' }] }]
  }));

  // Copilot CLI fixture
  await writeFile(path.join(sCopRoot, '11111111-1111-4111-8111-111111111111', 'workspace.yaml'), `id: 11111111-1111-4111-8111-111111111111\ncwd: ${sTarget}\nname: Copilot CLI Session\n`);
  await writeFile(path.join(sCopRoot, '11111111-1111-4111-8111-111111111111', 'events.jsonl'), [
    JSON.stringify({ type: 'session.start', data: { sessionId: '11111111-1111-4111-8111-111111111111', startTime: '2026-12-22T09:00:00Z' } }),
    JSON.stringify({ type: 'user.message', timestamp: '2026-12-22T09:00:01Z', data: { content: 'Hello from Copilot CLI' } }),
    JSON.stringify({ type: 'assistant.message', timestamp: '2026-12-22T09:00:02Z', data: { content: 'Hi from Copilot CLI' } })
  ].join('\n'));

  // Codex fixture
  await writeFile(path.join(sCodexRoot, 'sessions', '2026', '12', '22', 'rollout-1.jsonl'), [
    JSON.stringify({ timestamp: '2026-12-22T08:00:00Z', type: 'session_meta', payload: { id: 'codex-1', cwd: sTarget, model: 'gpt-5.3-codex' } }),
    JSON.stringify({ timestamp: '2026-12-22T08:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello from Codex' }] } }),
    JSON.stringify({ timestamp: '2026-12-22T08:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi from Codex' }] } })
  ].join('\n'));

  // OpenCode file-storage fixture
  await writeFile(path.join(sOpenCodeRoot, 'storage', 'session', 'proj1', 'ses_oc1.json'), JSON.stringify({
    id: 'ses_oc1', title: 'OpenCode Session', directory: sTarget, time: { created: 1780000000000, updated: 1780000005000 }
  }));
  await writeFile(path.join(sOpenCodeRoot, 'storage', 'message', 'ses_oc1', 'msg_u1.json'), JSON.stringify({
    id: 'msg_u1', role: 'user', time: { created: 1780000001000 }
  }));
  await writeFile(path.join(sOpenCodeRoot, 'storage', 'part', 'msg_u1', 'p1.json'), JSON.stringify({ type: 'text', text: 'Hello from OpenCode' }));
  await writeFile(path.join(sOpenCodeRoot, 'storage', 'message', 'ses_oc1', 'msg_a1.json'), JSON.stringify({
    id: 'msg_a1', role: 'assistant', providerID: 'opencode', modelID: 'glm-5', time: { created: 1780000002000 }
  }));
  await writeFile(path.join(sOpenCodeRoot, 'storage', 'part', 'msg_a1', 'p1.json'), JSON.stringify({ type: 'text', text: 'Hi from OpenCode' }));

  const oRoots = { vscode: [sVsUser], copilot: [sCopRoot], codex: [sCodexRoot], opencode: [sOpenCodeRoot] };
  const oFound = await discoverExternalSessions({ source: 'all', limit: 20, roots: oRoots });
  assert.deepEqual(oFound.counts, { vscode: 1, copilot: 1, codex: 1, opencode: 1 });

  // Test full web API scan + import
  const provider = { async *stream() { yield { textDelta: 'ok' }; } };
  const { server, url } = await startWeb({ home: sHome, cwd: sTarget, port: 0, model: 'fixture', provider, updateStatus: async () => null, externalRoots: oRoots });
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const oUrl = new URL(url);
  const call = async (action, fields = {}) => {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sTarget, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  const oScanned = await call('external-sessions-scan', { source: 'all' });
  assert.equal(oScanned.sessions.length, 4);
  const oImp = await call('external-sessions-import', { keys: oScanned.sessions.map(o => o.key), targetProject: sTarget });
  assert.equal(oImp.imported, 4);
  assert.equal(oImp.failed, 0);

  const oState = await call('state');
  assert.equal(oState.chats.length, 4);
  const aTitles = oState.chats.map(o => o.title).sort();
  assert.deepEqual(aTitles, ['Hello from Codex', 'Hello from Copilot CLI', 'Hello from OpenCode', 'Hello from VS Code']);
});

test('export filters by specific project and includeArchived, and import appends without overwriting', async t => {
  const sRoot = await mkdtemp(path.join(os.tmpdir(), 'thinloop-export-filter-'));
  const sHome = path.join(sRoot, 'home');
  const sProjA = path.join(sRoot, 'proj-alpha');
  const sProjB = path.join(sRoot, 'proj-beta');
  await mkdir(sProjA, { recursive: true });
  await mkdir(sProjB, { recursive: true });
  t.after(() => rm(sRoot, { recursive: true, force: true, maxRetries: 5 }));

  const provider = { async *stream() { yield { textDelta: 'Original reply.' }; } };
  const oWeb = await startWeb({ home: sHome, cwd: sProjA, port: 0, model: 'fixture', provider, updateStatus: async () => null, pickFolder: async () => sProjB });
  t.after(async () => { oWeb.server.closeAllConnections(); await new Promise(r => oWeb.server.close(r)); });

  const call = async (action, fields = {}) => {
    const oUrl = new URL(oWeb.url);
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProjA, ...fields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, 200, JSON.stringify(oData));
    return oData;
  };

  await call('choose-folder');
  const { id: idA1 } = await call('send', { project: sProjA, task: 'Alpha active' });
  for (let i = 0; i < 100 && (await call('detail', { id: idA1 })).busy; i++) await delay(20);
  const { id: idA2 } = await call('send', { project: sProjA, task: 'Alpha archived' });
  for (let i = 0; i < 100 && (await call('detail', { id: idA2 })).busy; i++) await delay(20);
  await call('archive', { id: idA2 });
  const { id: idB1 } = await call('send', { project: sProjB, task: 'Beta active' });
  for (let i = 0; i < 100 && (await call('detail', { id: idB1 })).busy; i++) await delay(20);

  // Export everything including archived -> 3 conversations
  const oAll = await call('export-conversations', { exportProject: '', includeArchived: true });
  assert.equal(oAll.conversations.length, 3);

  // Export everything excluding archived -> 2 conversations
  const oNoArch = await call('export-conversations', { exportProject: '', includeArchived: false });
  assert.equal(oNoArch.conversations.length, 2);
  assert.ok(!oNoArch.conversations.some(c => c.id === idA2));

  // Export specific project (Alpha) including archived -> 2 conversations, no Beta
  const oAlphaAll = await call('export-conversations', { exportProject: sProjA, includeArchived: true });
  assert.equal(oAlphaAll.conversations.length, 2);
  assert.ok(oAlphaAll.conversations.every(c => c.workspace === sProjA));

  // Export specific project (Alpha) excluding archived -> 1 conversation
  const oAlphaActive = await call('export-conversations', { exportProject: sProjA, includeArchived: false });
  assert.equal(oAlphaActive.conversations.length, 1);
  assert.equal(oAlphaActive.conversations[0].id, idA1);

  // Import must append and never overwrite existing conversation content even if onConflict='overwrite' is passed
  const oModified = structuredClone(oAlphaActive);
  oModified.conversations[0].messages.at(-1).content = 'TAMPERED OVERWRITE';
  const oImp = await call('import-conversations', { bundle: oModified, onConflict: 'overwrite' });
  assert.equal(oImp.imported, 0);
  assert.equal(oImp.skipped, 1);
  const oDetail = await call('detail', { id: idA1 });
  assert.equal(oDetail.messages.at(-1).content, 'Original reply.');
});
