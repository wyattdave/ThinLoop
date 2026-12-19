import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);

const quote = sValue => sValue.replaceAll("'", "''");

export function shortcutPath() {
  return path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ThinLoop.lnk');
}

// A Start Menu icon that launches the harness: the shortcut runs `thinloop web`
// (or `npx @wyattdave/thinloop web` when the package is not installed globally)
// in a minimized console, which starts the server and opens the Edge app window.
export async function startMenuShortcut(mode = 'create', { menuPath = shortcutPath(), run = exec, where = exec } = {}) {
  if (process.platform !== 'win32') throw new Error('Start Menu shortcuts require Windows.');
  if (mode === 'remove') {
    await rm(menuPath, { force: true });
    return { removed: true, path: menuPath };
  }
  let sCommand = 'npx @wyattdave/thinloop web';
  try {
    const { stdout } = await where('where.exe', ['thinloop']);
    // where.exe lists the extensionless Git Bash shim first; cmd.exe can only
    // run the Windows shims, so prefer .cmd/.bat/.exe.
    const sInstalled = stdout.trim().split(/\r?\n/).find(sLine => /\.(cmd|bat|exe)$/i.test(sLine));
    if (sInstalled) sCommand = `"${sInstalled}" web`; // Prefer an installed copy over an npx fetch.
  } catch { /* Not installed globally; the shortcut falls back to npx. */ }
  const sCmd = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
  const sEdge = ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA']
    .map(sKey => process.env[sKey] && path.join(process.env[sKey], 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find(Boolean);
  const sScript = [
    `$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut('${quote(menuPath)}')`,
    `$lnk.TargetPath = '${quote(sCmd)}'`,
    `$lnk.Arguments = '/c ${sCommand}'`,
    '$lnk.WindowStyle = 7', // The console starts minimized; the Edge app window is the UI.
    '$lnk.WorkingDirectory = $env:USERPROFILE',
    sEdge && `$lnk.IconLocation = '${quote(sEdge)},0'`,
    '$lnk.Save()'
  ].filter(Boolean).join('; ');
  await run('powershell.exe', ['-NoProfile', '-Command', sScript]);
  await stat(menuPath); // Fail loudly if the shortcut was not written.
  return { created: true, path: menuPath, command: sCommand };
}
