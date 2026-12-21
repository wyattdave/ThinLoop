import { rm, stat } from 'node:fs/promises';

// Complete removal of everything a thinloop install puts on a machine. The
// npm package cannot delete itself while running, so this cleans every other
// location and reports the one final step back to the user.
async function removeTree(sPath) {
  await rm(sPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (await stat(sPath).then(() => true, () => false)) {
    throw new Error('stayed locked; close every running thinloop window and delete it manually');
  }
}

export async function uninstallThinloop({ home, portableRoot, removeShortcut, confirm, log = () => {} }) {
  const bPortable = await stat(portableRoot).then(() => true, () => false);
  log(`This deletes:\n  the Start Menu shortcut and its hidden launcher\n  ${home} (every conversation, sign-in, draft, skill and setting)` +
    (bPortable ? `\n  ${portableRoot} (on-demand Git Bash / GitHub CLI downloads)` : ''));
  if (!await confirm()) { log('Cancelled; nothing was deleted.'); return { cancelled: true }; }
  const removed = [];
  const aFailed = [];
  const aTargets = [['shortcut', 'the Start Menu shortcut', removeShortcut],
    ['home', home, () => removeTree(home)],
    ...(bPortable ? [['portable', portableRoot, () => removeTree(portableRoot)]] : [])];
  for (const [sKey, sLabel, fn] of aTargets) {
    try { await fn(); removed.push(sKey); log(`Removed: ${sLabel}`); }
    catch (oError) { aFailed.push(`${sLabel} (${oError.message})`); }
  }
  if (aFailed.length) log(`Left behind; delete manually:\n  ${aFailed.join('\n  ')}`);
  log('The npm package cannot remove itself while it is running. From a fresh terminal, after closing every thinloop window, run:\n  npm uninstall -g @wyattdave/thinloop');
  log('If you pinned the web UI as an Edge app, remove it under edge://apps. If `where thinloop` still finds a command afterwards, delete the thinloop* files in %APPDATA%\\npm.');
  return { removed, failed: aFailed };
}
