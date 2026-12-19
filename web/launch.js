import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';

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
