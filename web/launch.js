import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { harnessHome, readConfig } from '../core/trust.js';

export function browserOverride(sBrowser) {
  return sBrowser ?? process.env.THINLOOP_BROWSER ?? process.env.BROWSER;
}

export async function preferredBrowser(sOverride, sHome = harnessHome) {
  const sBrowser = sOverride ?? (await readConfig(sHome)).browser ?? 'edge';
  if (!['chrome', 'edge'].includes(sBrowser)) throw new Error('Choose chrome or edge for the browser.');
  return sBrowser;
}

// A second Start Menu launch asks the owner to open its own private URL.
// The listener never sends a workbench token across the pipe.
export async function launchWorkbench(sHome, start, openWindow = openAppWindow, sBrowser = 'edge') {
  const sKey = createHash('sha256').update(sHome).digest('hex').slice(0, 32);
  const sPipe = `\\\\.\\pipe\\thinloop-workbench-${sKey}`;
  const ready = Promise.withResolvers();
  const listener = createServer(socket => {
    socket.on('error', () => {});
    // Older clients connect without sending a browser preference.
    const timer = setTimeout(() => reopen(sBrowser), 1000);
    socket.once('close', () => clearTimeout(timer));
    socket.once('data', data => {
      clearTimeout(timer);
      reopen(data[0] === 1 ? 'chrome' : 'edge');
    });
    async function reopen(browser) {
      socket.removeAllListeners('data');
      try { await openWindow((await ready.promise).url, { browser }); socket.end('opened'); }
      catch { socket.end('failed'); }
    }
  });
  listener.listen(sPipe);
  try { await once(listener, 'listening'); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const client = createConnection(sPipe);
    client.once('connect', () => client.write(Buffer.from([sBrowser === 'chrome' ? 1 : 0])));
    let reply = '';
    for await (const data of client) reply += data;
    if (reply !== 'opened') throw new Error('Could not reopen the running workbench.');
    return;
  }
  let workbench;
  try {
    workbench = await start();
    workbench.server.once('close', () => listener.close());
    ready.resolve(workbench);
    await openWindow(workbench.url, { browser: sBrowser });
  } catch (error) {
    ready.resolve(null);
    if (workbench) {
      workbench.server.close();
      workbench.server.closeAllConnections();
    } else listener.close();
    throw error;
  }
}

function browserLocations(sBrowser) {
  const bChrome = sBrowser === 'chrome';
  const sExe = bChrome ? 'chrome.exe' : 'msedge.exe';
  const aDirs = bChrome ? ['ProgramFiles', 'ProgramFiles(x86)'] : ['ProgramFiles(x86)', 'ProgramFiles'];
  const aLocations = [...aDirs, 'LOCALAPPDATA'].map(sKey => process.env[sKey]).filter(Boolean)
    .map(sRoot => path.join(sRoot, bChrome ? 'Google' : 'Microsoft', bChrome ? 'Chrome' : 'Edge', 'Application', sExe));
  // Resolve PATH entries explicitly: do not implicitly search the workspace.
  return [...aLocations, ...(process.env.PATH ?? '').split(path.delimiter)
    .map(sDir => sDir.replace(/^"|"$/g, '')).filter(sDir => path.isAbsolute(sDir)).map(sDir => path.join(sDir, sExe))];
}

async function launch(start, sExe, aArgs) {
  const oChild = start(sExe, aArgs, { detached: true, stdio: 'ignore', windowsHide: path.basename(sExe).toLowerCase() === 'cmd.exe' });
  try { await once(oChild, 'spawn'); } catch { return false; } // A missing executable rejects here.
  oChild.unref();
  return true;
}

export async function openAppWindow(sUrl, { start = spawn, browser } = {}) {
  if (process.platform !== 'win32') return 'unsupported';
  const sSelected = await preferredBrowser(browserOverride(browser));
  for (const sBrowser of sSelected === 'chrome' ? ['chrome', 'edge'] : ['edge']) {
    for (const sExe of browserLocations(sBrowser)) {
      if (await launch(start, sExe, [`--app=${sUrl}`, '--start-maximized'])) return `${sBrowser}-app`;
    }
  }
  if (!await launch(start, path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/c', 'start', '', sUrl])) {
    throw new Error('Windows could not open the default browser.');
  }
  return 'default-browser';
}
