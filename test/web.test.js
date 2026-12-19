import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb } from '../web/server.js';
import { openAppWindow } from '../web/launch.js';
import { startMenuShortcut } from '../web/startmenu.js';

const exec = promisify(execFile);

test('web workbench streams, steers the current turn and queues a separate metered turn', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-web-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const aRequests = [];
  const oGate = Promise.withResolvers();
  const oStarted = Promise.withResolvers();
  const provider = { async *stream({ messages, tools }) {
    assert.equal(tools[0].function.name, 'shell');
    aRequests.push(messages.at(-1).content);
    if (aRequests.length === 1) { oStarted.resolve(); await oGate.promise; }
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
  oGate.resolve();
  let oDetail;
  for (let i = 0; i < 200; i++) {
    oDetail = await call({ action: 'detail', id });
    if (!oDetail.busy) break;
    await delay(20);
  }
  assert.deepEqual(aRequests, ['start', 'steer', 'queued']);
  assert.equal(oDetail.messages.at(-1).content, 'Fixture reply.');
  const sMeters = await readFile(path.join(sHome, 'sessions', id, 'meters.jsonl'), 'utf8');
  assert.equal(sMeters.trim().split('\n').length, 2);
  assert.match(new TextDecoder().decode((await oReader.read()).value), /data:/);
  await oReader.cancel();
  const aFiles = await call({ action: 'files', project });
  assert.ok(aFiles.some(o => o.name === 'cli.js'));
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

test('the web port falls back when busy and the PWA manifest is served', async t => {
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
});

test('Edge app launcher prefers --app windows and falls back to the default browser', async () => {
  const aRuns = [];
  const okStart = (sExe, aArgs) => {
    aRuns.push([sExe, aArgs]);
    const oChild = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => oChild.emit('spawn'));
    return oChild;
  };
  assert.equal(await openAppWindow('http://127.0.0.1:9/#token', { start: okStart }), 'edge-app');
  assert.match(aRuns[0][0], /msedge\.exe$/);
  assert.deepEqual(aRuns[0][1], ['--app=http://127.0.0.1:9/#token']);
  const aMissing = [];
  const missingStart = (sExe, aArgs) => {
    aMissing.push([sExe, aArgs]);
    const oChild = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => oChild.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
    return oChild;
  };
  assert.equal(await openAppWindow('http://127.0.0.1:9/#token', { start: missingStart }), 'default-browser');
  assert.ok(aMissing.length >= 2, 'every Edge install location is tried before the fallback');
  assert.match(aMissing.at(-1)[0], /cmd\.exe$/);
  assert.deepEqual(aMissing.at(-1)[1], ['/c', 'start', '', 'http://127.0.0.1:9/#token']);
});

test('Start Menu shortcut launches the web UI and can be removed', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-startmenu-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sMenu = path.join(sHome, 'ThinLoop.lnk');
  // where.exe lists the extensionless Git Bash shim before the Windows .cmd
  // shim; the shortcut must target the one cmd.exe can actually run.
  const aWhere = [
    { stdout: 'C:\\tools\\thinloop\r\nC:\\tools\\thinloop.cmd\r\nC:\\tools\\thinloop.ps1\r\n' },
    { stdout: '' }
  ];
  const oResult = await startMenuShortcut('create', { menuPath: sMenu,
    where: async () => aWhere.shift() });
  assert.equal(oResult.created, true);
  assert.equal(oResult.command, '"C:\\tools\\thinloop.cmd" web');
  assert.equal((await startMenuShortcut('remove', { menuPath: sMenu })).removed, true);
  // Without a global install the shortcut falls back to the scoped npx package.
  const oNpx = await startMenuShortcut('create', { menuPath: sMenu,
    where: async (sExe, aArgs) => { assert.deepEqual([sExe, ...aArgs], ['where.exe', 'thinloop']); throw new Error('not found'); } });
  assert.equal(oNpx.command, 'npx @wyattdave/thinloop web');
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${sMenu.replaceAll("'", "''")}'); Write-Output "$($s.TargetPath)|$($s.Arguments)|$($s.WindowStyle)"`]);
  const [sTarget, sArguments, sStyle] = stdout.trim().split('|');
  assert.match(sTarget, /cmd\.exe$/i);
  assert.equal(sArguments, '/c npx @wyattdave/thinloop web');
  assert.equal(sStyle, '7'); // Minimized console: the Edge app window is the visible UI.
  assert.equal((await startMenuShortcut('remove', { menuPath: sMenu })).removed, true);
  await assert.rejects(stat(sMenu), oError => oError.code === 'ENOENT');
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

test('the bottom terminal runs PowerShell and keeps its working directory', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-term-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const sProject = path.join(sHome, 'project');
  await mkdir(sProject, { recursive: true });
  const { server, url } = await startWeb({ port: 0, home: sHome, cwd: sProject, pickFolder: async () => null });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const oUrl = new URL(url);
  const call = async oBody => {
    const oResponse = await fetch(`${oUrl.origin}/api`, { method: 'POST', headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` },
      body: JSON.stringify({ project: sProject, ...oBody }) });
    const oData = await oResponse.json();
    assert.equal(oResponse.status, 200, JSON.stringify(oData));
    return oData;
  };
  const oHello = await call({ action: 'terminal', command: 'Write-Output hello-terminal' });
  assert.match(oHello.stdout, /hello-terminal/);
  assert.equal(oHello.exitCode, 0);
  assert.equal(path.relative(sProject, oHello.cwd), '');
  const oMove = await call({ action: 'terminal', command: `Set-Location -LiteralPath '${sHome.replaceAll("'", "''")}'` });
  assert.equal(path.relative(sHome, oMove.cwd), ''); // Set-Location persists across lines.
  const oPwd = await call({ action: 'terminal', command: 'Write-Output (Get-Location).Path' });
  assert.ok(oPwd.stdout.toLowerCase().includes(path.basename(sHome).toLowerCase()));
  const oFail = await call({ action: 'terminal', command: 'exit 7' });
  assert.equal(oFail.exitCode, 7);
  assert.equal(path.relative(sHome, oFail.cwd), ''); // A failing line keeps the directory.
});
