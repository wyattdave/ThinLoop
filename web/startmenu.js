import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { harnessHome, updateConfig } from '../core/trust.js';
import { browserOverride, preferredBrowser } from './launch.js';

const exec = promisify(execFile);

const quote = sValue => sValue.replaceAll("'", "''");
// VBS string literal: double the double quotes and wrap.
const vbsString = sValue => `"${sValue.replaceAll('"', '""')}"`;

export function shortcutPath() {
  return path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ThinLoop.lnk');
}

export function hiddenScriptPath(sHome = harnessHome) {
  return path.join(sHome, 'thinloop-hidden.vbs');
}

// A Start Menu icon that launches the harness with no console at all:
// the shortcut runs a tiny VBScript through wscript (a GUI-subsystem binary,
// so nothing ever appears in the taskbar), which starts the server hidden.
// The server runs with --stop-when-closed, so closing the web UI window
// stops it again.
export async function startMenuShortcut(mode = 'create', { home = harnessHome, menuPath = shortcutPath(),
  scriptPath = hiddenScriptPath(home), browser, desktop = false, desktopPath, run = exec, where = exec } = {}) {
  if (process.platform !== 'win32') throw new Error('Start Menu shortcuts require Windows.');
  const sIconPath = path.join(home, 'thinloop.ico');
  if ((desktop || mode === 'remove') && !desktopPath) {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command',
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('DesktopDirectory')"]);
    if (path.isAbsolute(stdout.trim())) desktopPath = path.join(stdout.trim(), 'ThinLoop.lnk');
    else if (desktop) throw new Error('Could not locate the Windows Desktop.');
  }
  if (mode === 'remove') {
    await rm(menuPath, { force: true });
    if (desktopPath) await rm(desktopPath, { force: true });
    await rm(scriptPath, { force: true });
    await rm(sIconPath, { force: true });
    return { removed: true, path: menuPath };
  }
  let sCommand = null;
  try {
    const { stdout } = await where('where.exe', ['thinloop']);
    // where.exe lists the extensionless Git Bash shim first; only the Windows
    // shims can actually execute here, and never a copy from the npx cache.
    const sInstalled = stdout.trim().split(/\r?\n/).find(sLine =>
      /\.(cmd|bat|exe)$/i.test(sLine) && !/[\\/]_npx[\\/]/i.test(sLine));
    if (sInstalled) sCommand = `"${sInstalled}" web --stop-when-closed`;
  } catch { /* Not installed globally. */ }
  // Never bake an npx command into the shortcut: npx reuses its local cache
  // without re-checking the registry, so the shortcut would keep launching
  // whatever version was cached on the day it was created.
  if (!sCommand) throw new Error('No installed thinloop found. Install it first with "npm install --global @wyattdave/thinloop", then rerun "thinloop startmenu" so the shortcut runs an installed copy that follows npm updates.');
  const sOverride = browserOverride(browser);
  const sBrowser = await preferredBrowser(sOverride, home);
  const sScript = [
    "' Written by thinloop; regenerate with: thinloop startmenu",
    'Dim browserArg: browserArg = ""',
    'If WScript.Arguments.Count = 1 Then',
    '  Select Case WScript.Arguments(0)',
    '    Case "--browser=chrome", "--browser=edge": browserArg = " " & WScript.Arguments(0)',
    '  End Select',
    'End If',
    `CreateObject("WScript.Shell").Run ${vbsString(`"${path.join(process.env.SystemRoot, 'System32', 'cmd.exe')}" /d /s /c "${sCommand}`)} & browserArg & Chr(34), 0, False`
  ].join('\r\n');
  await mkdir(path.dirname(scriptPath), { recursive: true });
  await mkdir(path.dirname(menuPath), { recursive: true });
  await mkdir(home, { recursive: true });
  await copyFile(new URL('../assets/thinloop.ico', import.meta.url), sIconPath);
  await writeFile(scriptPath, `\uFEFF${sScript}`, 'utf16le');
  const sPowerShell = [
    `$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut('${quote(menuPath)}')`,
    `$lnk.TargetPath = '${quote(path.join(process.env.SystemRoot, 'System32', 'wscript.exe'))}'`,
    `$lnk.Arguments = '"${quote(scriptPath)}" --browser=${sBrowser}'`,
    '$lnk.WorkingDirectory = $env:USERPROFILE',
    `$lnk.IconLocation = '${quote(sIconPath)}, 0'`,
    '$lnk.Save()'
  ].filter(Boolean).join('; ');
  await run('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(sPowerShell, 'utf16le').toString('base64')]);
  await stat(menuPath); // Fail loudly if the shortcut was not written.
  if (desktop) await copyFile(menuPath, desktopPath);
  if (sOverride !== undefined) await updateConfig(home, oConfig => { oConfig.browser = sBrowser; });
  return { created: true, path: menuPath, command: `${sCommand} --browser=${sBrowser}`, script: scriptPath };
}
