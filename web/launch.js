import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createHash } from 'node:crypto';

// A second Start Menu launch asks the owner to open its own private URL.
// The listener never sends a workbench token across the pipe.
export async function launchWorkbench(sHome, start, openWindow = openAppWindow) {
  const sKey = createHash('sha256').update(sHome).digest('hex').slice(0, 32);
  const sPipe = `\\\\.\\pipe\\thinloop-workbench-${sKey}`;
  const ready = Promise.withResolvers();
  const listener = createServer(async socket => {
    socket.on('error', () => {});
    try { await openWindow((await ready.promise).url); socket.end('opened'); }
    catch { socket.end('failed'); }
  });
  listener.listen(sPipe);
  try { await once(listener, 'listening'); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const client = createConnection(sPipe);
    let reply = '';
    for await (const data of client) reply += data;
    if (reply !== 'opened') throw new Error('Could not reopen the running workbench.');
    return;
  }
  try {
    const workbench = await start();
    workbench.server.once('close', () => listener.close());
    ready.resolve(workbench);
    await openWindow(workbench.url);
  } catch (error) {
    ready.resolve(null);
    listener.close();
    throw error;
  }
}

const aEdgeLocations = ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA']
  .map(sKey => process.env[sKey] && path.join(process.env[sKey], 'Microsoft', 'Edge', 'Application', 'msedge.exe'));

async function launch(start, sExe, aArgs) {
  const oChild = start(sExe, aArgs, { detached: true, stdio: 'ignore', windowsHide: path.basename(sExe).toLowerCase() === 'cmd.exe' });
  try { await once(oChild, 'spawn'); } catch { return false; } // A missing executable rejects here.
  oChild.unref();
  return true;
}

// Standalone chromeless window: Edge --app first, then the default browser.
export async function openAppWindow(sUrl, { start = spawn } = {}) {
  if (process.platform !== 'win32') return 'unsupported';
  for (const sEdge of aEdgeLocations.filter(Boolean)) {
    if (await launch(start, sEdge, [`--app=${sUrl}`])) return 'edge-app';
  }
  await launch(start, path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/c', 'start', '', sUrl]);
  return 'default-browser';
}
