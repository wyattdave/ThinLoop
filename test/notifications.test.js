import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startWeb, replyNeedsInput } from '../web/server.js';
import { buildToastScript, escapeXml, notificationPayload, sendWindowsNotification, toastXml } from '../web/notify.js';

function startSseReader(oUrl) {
  const oAbort = new AbortController();
  const aEvents = [];
  const pLoop = (async () => {
    const oRes = await fetch(`${oUrl.origin}/events`, {
      signal: oAbort.signal,
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}` }
    });
    assert.equal(oRes.status, 200);
    const oReader = oRes.body.pipeThrough(new TextDecoderStream()).getReader();
    let sBuf = '';
    try {
      while (true) {
        const { value, done } = await oReader.read();
        if (done) break;
        sBuf += value;
        let iEnd;
        while ((iEnd = sBuf.indexOf('\n\n')) !== -1) {
          const sLine = sBuf.slice(0, iEnd);
          sBuf = sBuf.slice(iEnd + 2);
          if (sLine.startsWith('data: ')) aEvents.push(JSON.parse(sLine.slice(6)));
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    events: aEvents,
    async waitFor(fnPred, iTimeoutMs = 10000) {
      const iDeadline = Date.now() + iTimeoutMs;
      while (Date.now() < iDeadline) {
        const oFound = aEvents.find(fnPred);
        if (oFound) return oFound;
        await delay(40);
      }
      assert.fail(`Timed out waiting for SSE event. Saw: ${JSON.stringify(aEvents)}`);
    },
    async close() {
      oAbort.abort();
      await pLoop.catch(() => {});
    }
  };
}

test('Windows notification XML escapes special characters and encodes PowerShell toast command', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-notify-unit-'));
  t.after(() => rm(sTemp, { recursive: true, force: true, maxRetries: 5 }));

  assert.equal(escapeXml(`a & b <c> "d" 'e'`), 'a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;');

  const oPayload = notificationPayload({
    kind: 'question',
    project: path.join('C:', 'work', 'demo-app'),
    title: 'Deploy changes?',
    detail: 'Confirm <prod> & "staging"'
  });
  assert.equal(oPayload.title, 'Question · demo-app');
  assert.match(oPayload.body, /Deploy changes\?/);

  const sXml = toastXml({ ...oPayload, iconPath: path.join(sTemp, 'thinloop.ico') });
  assert.match(sXml, /&lt;prod&gt;/);
  assert.match(sXml, /&amp;/);
  assert.match(sXml, /&quot;staging&quot;/);
  assert.match(sXml, /appLogoOverride/);

  const sScript = buildToastScript({ xml: sXml, iconPath: path.join(sTemp, 'thinloop.ico') });
  assert.match(sScript, /ToastNotificationManager/);
  assert.match(sScript, /AppUserModelId\\ThinLoop/);

  const aCalls = [];
  const bSent = await sendWindowsNotification(
    { kind: 'complete', project: path.join(sTemp, 'proj'), title: 'Build finished' },
    { home: sTemp, run: async (sExe, aArgs, oMeta) => aCalls.push({ sExe, aArgs, oMeta }) }
  );
  if (process.platform === 'win32') {
    assert.equal(bSent, true);
    assert.equal(aCalls.length, 1);
    assert.match(aCalls[0].sExe, /powershell\.exe$/i);
    assert.equal(aCalls[0].aArgs[2], '-EncodedCommand');
    const sDecoded = Buffer.from(aCalls[0].aArgs[3], 'base64').toString('utf16le');
    assert.match(sDecoded, /Complete · proj/);
    assert.match(sDecoded, /Build finished/);
  }
});

test('status change toasts fire for complete, question, error, and schedule-start and respect Windows notification setting', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-notify-web-'));
  t.after(() => rm(sTemp, { recursive: true, force: true, maxRetries: 5 }));
  const sHome = path.join(sTemp, 'home');
  const sProject = path.join(sTemp, 'project');
  await mkdir(sProject, { recursive: true });

  const aReplies = [
    { text: 'All tasks are done.' },
    { text: 'Should I proceed with the migration?' },
    { error: 'Simulated provider outage' },
    { text: 'Scheduled task completed.' }
  ];
  let iCall = 0;
  const aWinNotifies = [];

  const { server, url } = await startWeb({
    port: 0,
    home: sHome,
    cwd: sProject,
    model: 'fixture',
    updateStatus: async () => null,
    notify: async oEvent => { aWinNotifies.push(oEvent); },
    provider: {
      async *stream() {
        const oNext = aReplies[iCall++] ?? { text: 'ok' };
        if (oNext.error) throw new Error(oNext.error);
        yield { textDelta: oNext.text };
      }
    }
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const oUrl = new URL(url);
  async function call(action, oFields = {}, iStatus = 200) {
    const oRes = await fetch(`${oUrl.origin}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oUrl.hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, project: sProject, ...oFields })
    });
    const oData = await oRes.json();
    assert.equal(oRes.status, iStatus, JSON.stringify(oData));
    return oData;
  }

  // Default setting is disabled
  const oInitial = await call('state');
  assert.equal(oInitial.windowsNotifications, false);
  await call('windows-notifications', { enabled: 'yes' }, 400);

  const oSse = startSseReader(oUrl);
  t.after(() => oSse.close());
  await delay(100);

  // 1. Complete toast (Windows notifications off -> no desktop notify)
  const oChat1 = await call('send', { task: 'Run build' });
  const oCompleteToast = await oSse.waitFor(e => e.type === 'toast' && e.id === oChat1.id && e.kind === 'complete');
  assert.equal(oCompleteToast.title, 'Run build');
  assert.equal(oCompleteToast.project, sProject);
  assert.equal(aWinNotifies.length, 0);

  // Enable Windows notifications and verify persistence in config.json
  const oEnabled = await call('windows-notifications', { enabled: true });
  assert.equal(oEnabled.windowsNotifications, true);
  assert.equal((await call('state')).windowsNotifications, true);
  const oSavedConfig = JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8'));
  assert.equal(oSavedConfig.windowsNotifications, true);

  // 2. Question toast (reply ends with '?') -> triggers SSE toast + Windows notification
  const oChat2 = await call('send', { task: 'Plan migration' });
  const oQuestionToast = await oSse.waitFor(e => e.type === 'toast' && e.id === oChat2.id && e.kind === 'question');
  assert.equal(oQuestionToast.title, 'Plan migration');
  assert.ok(aWinNotifies.some(e => e.id === oChat2.id && e.kind === 'question'));

  // 3. Error toast -> triggers SSE toast + Windows notification with error detail
  const oChat3 = await call('send', { task: 'Trigger failure' });
  const oErrorToast = await oSse.waitFor(e => e.type === 'toast' && e.id === oChat3.id && e.kind === 'error');
  assert.match(oErrorToast.detail, /Simulated provider outage/);
  assert.ok(aWinNotifies.some(e => e.id === oChat3.id && e.kind === 'error'));

  // 4. Schedule start toast + subsequent complete toast
  await call('draft', { task: 'Nightly report', runAt: Date.now() + 250 });
  const oSchedToast = await oSse.waitFor(e => e.type === 'toast' && e.kind === 'schedule-start' && e.title === 'Nightly report', 8000);
  assert.ok(oSchedToast.id);
  const oSchedDone = await oSse.waitFor(e => e.type === 'toast' && e.id === oSchedToast.id && e.kind === 'complete', 8000);
  assert.equal(oSchedDone.title, 'Nightly report');
  assert.ok(aWinNotifies.some(e => e.id === oSchedToast.id && e.kind === 'schedule-start'));
  assert.ok(aWinNotifies.some(e => e.id === oSchedToast.id && e.kind === 'complete'));

  // Disable Windows notifications again
  const oDisabled = await call('windows-notifications', { enabled: false });
  assert.equal(oDisabled.windowsNotifications, false);
});

test('replyNeedsInput detects confirmation prompts without trailing question marks as well as questions', () => {
  assert.equal(replyNeedsInput('Should I proceed?'), true);
  assert.equal(replyNeedsInput('Should I proceed?**'), true);
  assert.equal(replyNeedsInput('Before I PATCH all 39 records:\n1. **Please confirm** you want me to proceed.\n2. Let me know once you\'re ready to sign in and proceed.'), true);
  assert.equal(replyNeedsInput('Please confirm you want me to deploy to production.'), true);
  assert.equal(replyNeedsInput('Let me know if you want any changes.'), true);
  assert.equal(replyNeedsInput('All 39 environment variable values have been updated successfully.'), false);
  assert.equal(replyNeedsInput(''), false);
});
