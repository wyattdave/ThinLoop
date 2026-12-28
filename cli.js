#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createSession, resumeSession } from './core/session.js';
import { runTurn } from './core/loop.js';
import { discover, instructions, loadSkill, skillLine, slashSkillIndex, installStarterSkill } from './core/discovery.js';
import { changeTrust, harnessHome, readConfig } from './core/trust.js';
import { resolveShell } from './tools/shell-backend.js';
import { login } from './providers/codex-auth.js';
import { copilotLogin } from './providers/copilot.js';
import { aEfforts } from './providers/compatible.js';
import { providerRegistry } from './providers/registry.js';

const sHelp = '/help · /model [ID] · /effort [low|medium|high|xhigh|max] · /theme [dark|light|system] · /context · /undo · /skills · /<skill-name> · /quit';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    provider: { type: 'string', default: process.env.THINLOOP_PROVIDER ?? 'openai-responses' },
    'api-base': { type: 'string', default: process.env.THINLOOP_API_BASE },
    'api-key-env': { type: 'string' },
    model: { type: 'string', default: process.env.THINLOOP_MODEL },
    'no-open': { type: 'boolean' },
    browser: { type: 'string' },
    desktop: { type: 'boolean' },
    workbench: { type: 'boolean' },
    lan: { type: 'boolean' },
    'lan-cert': { type: 'string' },
    'lan-key': { type: 'string' },
    'stop-when-closed': { type: 'boolean' },
    yes: { type: 'boolean' },
    prompt: { type: 'string', short: 'p' },
    continue: { type: 'boolean', short: 'c' },
    resume: { type: 'string' },
    effort: { type: 'string' },
    project: { type: 'string' },
    'on-conflict': { type: 'string' },
    'no-archived': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) {
    console.log('thinloop web --lan  # enable private Wi-Fi pairing for this run');
    console.log('thinloop web --lan --lan-cert CERT.pem --lan-key KEY.pem  # trusted HTTPS for the mobile PWA');
    console.log(`thinloop [web] [--provider openai-responses|copilot|opencode-go] [--model MODEL] [--browser=chrome|edge] [--no-open] [--stop-when-closed]\nthinloop shortcut|startmenu [remove] [--browser=chrome|edge] [--desktop]\nthinloop setup-gitbash\nthinloop uninstall [--yes]\nthinloop [--provider compatible --api-base URL --api-key-env NAME] [-p TASK] [-c | --resume ID] [--effort low|medium|high|xhigh|max]\nthinloop login\nthinloop trust|untrust [folder]\nthinloop export [file.json] [--project DIR] [--no-archived]\nthinloop import <file.json|.jsonl> [--project DIR] [--on-conflict skip|duplicate]\nthinloop skills\n${sHelp}`);
    return;
  }
  if (process.platform !== 'win32') throw new Error('Thinloop requires Windows.');
  const [sAction, sFolder = process.cwd()] = positionals;
  const bHeadless = values.prompt !== undefined;
  if (values.continue && values.resume !== undefined) throw new Error('Choose -c or --resume ID.');
  if (bHeadless && !values.prompt.trim()) throw new Error('Provide a non-empty task for -p.');
  if (sAction && (bHeadless || values.continue || values.resume !== undefined)) throw new Error('Session flags apply to CLI conversations only.');
  if (sAction === 'login' && (positionals.length === 1 || (positionals.length === 2 && sFolder === 'copilot'))) {
    if (values.provider === 'copilot' || positionals[1] === 'copilot') {
      await copilotLogin(); console.log('GitHub sign-in complete.'); return;
    }
    return login();
  }
  if (['trust', 'untrust'].includes(sAction) && positionals.length <= 2) {
    console.log(`${sAction}: ${await changeTrust(sFolder, sAction === 'trust')}`);
    return;
  }
  if (['startmenu', 'shortcut'].includes(sAction) && (positionals.length === 1 || (positionals.length === 2 && sFolder === 'remove'))) {
    const { startMenuShortcut } = await import('./web/startmenu.js');
    if (positionals.length === 2) {
      await startMenuShortcut('remove');
      console.log('Removed the Start Menu shortcut.');
    } else {
      const oResult = await startMenuShortcut('create', { browser: values.browser, desktop: values.desktop });
      console.log(`Start Menu shortcut created.\nIt runs ${oResult.command.replaceAll('"', '')} with no console window (via ${oResult.script}); reopen it to reconnect, or use the power button to shut down.`);
    }
    return;
  }
  if (sAction === 'setup-gitbash' && positionals.length === 1) {
    const { installGitBash } = await import('./tools/setup-gitbash.js');
    const oResult = await installGitBash(harnessHome, { log: sMessage => console.log(sMessage) });
    console.log(`Git Bash installed: ${oResult.bashPath}\nThe shell tool uses it on the next start, or immediately in a restarted thinloop web.`);
    return;
  }
  if (sAction === 'uninstall' && positionals.length === 1) {
    const { uninstallThinloop } = await import('./core/uninstall.js');
    const { startMenuShortcut } = await import('./web/startmenu.js');
    const oResult = await uninstallThinloop({
      home: harnessHome,
      portableRoot: path.join(process.env.LOCALAPPDATA ?? '.', 'thinloop'),
      removeShortcut: () => startMenuShortcut('remove'),
      log: sMessage => console.log(sMessage),
      confirm: async () => {
        if (values.yes) return true;
        if (!process.stdin.isTTY) { console.error('Nothing was deleted. Re-run from a terminal to confirm, or pass --yes.'); return false; }
        const oAsk = createInterface({ input: process.stdin, output: process.stdout });
        try { return ['y', 'yes'].includes((await oAsk.question('Delete these now? [y/N] ')).trim().toLowerCase()); }
        finally { oAsk.close(); }
      }
    });
    if (!oResult.cancelled) console.log('Uninstall complete: sign-ins, conversations and settings are gone.');
    return;
  }
  if (sAction === 'export' && positionals.length <= 2) {
    const { exportConversationsBundle } = await import('./core/portability.js');
    const { writeFile } = await import('node:fs/promises');
    const oBundle = await exportConversationsBundle(harnessHome, { project: values.project || '', includeArchived: !values['no-archived'] });
    const sOut = positionals[1] || `thinloop-conversations-${new Date().toISOString().slice(0, 10)}.json`;
    await writeFile(sOut, JSON.stringify(oBundle, null, 2), 'utf8');
    console.log(`Exported ${oBundle.conversations.length} conversation(s) and ${oBundle.drafts.length} draft(s) to ${path.resolve(sOut)}`);
    return;
  }
  if (sAction === 'import' && positionals.length === 2) {
    const { importConversationsBundle, parseUploadedExternalFile } = await import('./core/portability.js');
    const { readFile } = await import('node:fs/promises');
    const { randomUUID } = await import('node:crypto');
    const sFile = positionals[1];
    const sContent = await readFile(sFile, 'utf8');
    const oParsed = parseUploadedExternalFile(path.basename(sFile), sContent);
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
            selection: o.selection,
            title: o.title,
            messages: o.messages,
            turns: o.turns
          }))
        };
    const sConflict = ['skip', 'duplicate'].includes(values['on-conflict'])
      ? values['on-conflict']
      : (oParsed.kind === 'bundle' ? 'skip' : 'duplicate');
    const oRes = await importConversationsBundle(harnessHome, oBundle, {
      // Only used for records without their own workspace; keep others verbatim.
      targetProject: values.project || '',
      onConflict: sConflict
    });
    console.log(`Imported ${oRes.imported}, skipped ${oRes.skipped}, failed ${oRes.failed}${oRes.draftsImported ? `, ${oRes.draftsImported} draft(s)` : ''}.`);
    return;
  }
  if (positionals.length && !(['skills', 'web', 'setup-gitbash', 'uninstall'].includes(sAction) && positionals.length === 1)) throw new Error('Unknown arguments; see --help.');
  if (sAction !== 'web') await installStarterSkill();
  if (sAction === 'skills') {
    const oDiscovery = await discover(process.cwd());
    oDiscovery.warnings.forEach(s => console.error(s));
    console.log([...oDiscovery.skills.values()].map(skillLine).join('\n') || 'No active skills.');
    return;
  }
  const aRates = ['THINLOOP_INPUT_USD_PER_M', 'THINLOOP_OUTPUT_USD_PER_M'].map(sName => process.env[sName]);
  let oPrices;
  if (aRates.some(sRate => sRate !== undefined)) {
    if (!aRates.every(sRate => sRate?.trim() && Number.isFinite(Number(sRate)) && Number(sRate) >= 0)) {
      throw new Error('Set both THINLOOP_INPUT_USD_PER_M and THINLOOP_OUTPUT_USD_PER_M to nonnegative rates.');
    }
    oPrices = { input: Number(aRates[0]), output: Number(aRates[1]) };
  }
  const registry = providerRegistry(values);
  let selection = registry.default;
  if (sAction === 'web') {
    const certPath = values['lan-cert'], keyPath = values['lan-key'];
    if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Provide both --lan-cert and --lan-key for HTTPS.');
    const lanTls = certPath && { cert: await readFile(certPath), key: await readFile(keyPath) };
    const { startWeb } = await import('./web/server.js');
    const { browserOverride, preferredBrowser, openAppWindow, launchWorkbench } = await import('./web/launch.js');
    const browser = values['no-open'] ? undefined : await preferredBrowser(browserOverride(values.browser));
    const restart = () => {
      // A UI-requested restart opens a fresh window with the new server's token.
      const child = spawn(process.execPath, process.argv.slice(1).filter(arg => arg !== '--no-open'), {
        detached: true, windowsHide: true, stdio: 'ignore'
      });
      child.unref();
    };
    // Installed shortcuts from older releases pass --stop-when-closed. A
    // suspended app window is indistinguishable from a closed one over HTTP.
    const bShortcut = !values['no-open'] && (values.workbench || values['stop-when-closed']);
    const start = async () => {
      const workbench = await startWeb({ registry, prices: oPrices, model: selection.model,
        stopWhenClosed: !bShortcut && values['stop-when-closed'], lan: values.lan, lanTls, restart });
      const shutdown = signal => {
        const status = signal === 'SIGINT' ? 130 : 143;
        void workbench.shutdown().finally(() => process.exit(status));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      workbench.server.once('close', () => {
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
      });
      return workbench;
    };
    if (bShortcut) {
      return launchWorkbench(harnessHome, start, openAppWindow, browser);
    }
    const { url, lanUrl } = await start();
    if (lanUrl) console.log(`LAN: ${lanUrl} · Pair a device from local Settings → Remote / LAN.`);
    const sStop = values['stop-when-closed'] ? 'Closing the last window stops the server once active turns finish.' : 'Ctrl+C stops the local server.';
    if (values['no-open']) {
      console.log(`UI launch skipped (--no-open).\nOpen ${url}\n${sStop}`);
    } else {
      const sHow = await openAppWindow(url, { browser });
      const sWindow = { 'chrome-app': 'a standalone Chrome app window', 'edge-app': 'a standalone Edge app window' };
      console.log(`Opened ${sWindow[sHow] ?? 'the URL in your default browser'}.\n${url}\n${sStop}`);
    }
    return;
  }
  const backend = await resolveShell(await readConfig(harnessHome));
  const bResume = values.continue || values.resume !== undefined;
  const oSession = bResume ? await resumeSession(process.cwd(), values.resume) : await createSession(process.cwd());
  const oDiscovery = await discover(oSession.workspace);
  oDiscovery.warnings.forEach(s => console.error(s));
  if (!bResume && oDiscovery.context) await oSession.append([{ role: 'user', content: oDiscovery.context }]);
  console.error(`thinloop | ${selection.model}\nWorkspace: ${oSession.workspace}\nSession: ${oSession.directory}`);
  let sTheme = 'system';
  async function dispatch(sTask) {
    let sEphemeral = '';
    if (sTask.startsWith('/')) {
      const [sCommand, ...aArgs] = sTask.split(/\s+/);
      const sArg = aArgs.join(' ');
      switch (sCommand) {
        case '/quit': return false;
        case '/help': console.log(sHelp); return;
        case '/skills': console.log(slashSkillIndex(oDiscovery.skills).map(({ name, description }) => `${name} | ${description}`).join('\n') || 'No skills found.'); return;
        case '/model':
          if (sArg) selection = registry.selection(selection.provider, sArg);
          console.log(`${selection.provider} · ${selection.model}`); return;
        case '/effort':
          if (sArg && !aEfforts.includes(sArg)) throw new Error('Choose low, medium, high, xhigh or max.');
          selection = registry.selection(selection.provider, selection.model, sArg || undefined);
          console.log(`Reasoning effort: ${sArg || 'provider default'}`); return;
        case '/theme':
          if (sArg && !['dark', 'light', 'system'].includes(sArg)) throw new Error('Choose dark, light or system.');
          sTheme = sArg || sTheme;
          console.log(`Terminal prompt theme: ${sTheme}`); return;
        case '/context': {
          const aCtx = await oSession.readModelContext();
          const sExtra = await instructions();
          if (sExtra && aCtx[0]?.role === 'system') aCtx[0].content += `\n\n${sExtra}`;
          console.log(JSON.stringify(aCtx, null, 2)); return;
        }
        case '/undo': await oSession.undo(); console.log('Previous conversation context restored.'); return;
        default: {
          const oSkill = oDiscovery.skills.get(sCommand.slice(1));
          if (!oSkill) throw new Error('Unknown command. Use /help or /skills.');
          const sBody = `${oSkill.file}\n${await loadSkill(oSkill)}`;
          // One-shot skills inject for this turn only; the transcript keeps just the command line.
          if (oSkill.mode === 'once') sEphemeral = sBody;
          else sTask = `${sTask}\n\n${sBody}`;
        }
      }
    }
    const sReply = await runTurn({
      session: oSession, skills: oDiscovery.skills, instructions: await instructions(), userContent: { content: sTask, selection }, provider: registry.build(selection), prices: oPrices, task: sTask, ephemeral: sEphemeral, backend,
      onText: s => { if (!bHeadless) process.stdout.write(s); },
      onTool: s => console.error(`\n[shell] ${s}`),
      onMeter: m => console.error(`\n[${m.status} | context ${m.contextBytes} B | tokens ${m.inputTokens ?? '?'} in${Number.isFinite(m.cachedInputTokens) ? ` (${m.cachedInputTokens} cached)` : ''} / ${m.outputTokens ?? '?'} out | ${m.estimatedUsd === null ? 'cost unknown' : `$${m.estimatedUsd.toFixed(6)}`} | ${m.elapsedMs} ms]`)
    });
    if (bHeadless) console.log(sReply);
  }
  if (bHeadless) { await dispatch(values.prompt.trim()); return; }
  const oInput = createInterface({ input: process.stdin, output: process.stdout });
  function prompt() {
    if (!process.stdin.isTTY) return;
    const sColor = { dark: '\x1b[92m', light: '\x1b[32m', system: '' }[sTheme];
    oInput.setPrompt(`\n${sColor}you>${sColor ? '\x1b[0m' : ''} `); oInput.prompt();
  }
  try {
    prompt();
    for await (const sLine of oInput) {
      try { if (sLine.trim() && await dispatch(sLine.trim()) === false) break; }
      catch (oError) { console.error(oError.message); }
      prompt();
    }
  } finally { oInput.close(); }
}

main().catch(oError => { console.error(oError.message); process.exitCode = 1; });
