import { spawn } from 'node:child_process';
import path from 'node:path';

export const AWAKE_MODES = ['normal', 'active', 'open'];
export const awakeSupported = () => process.platform === 'win32';

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED: stops the system from idling into sleep while the
// calling thread lives. We hold the state inside a hidden PowerShell helper process so the
// display can still turn off and the server process itself stays unencumbered.
const AWAKE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ThinLoopPower { [DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint state); }'",
  "if ([ThinLoopPower]::SetThreadExecutionState(2147483650) -eq 0) { throw 'SetThreadExecutionState failed' }",
  'while ($true) { Start-Sleep -Seconds 300 }'
].join('; ');

function defaultSpawnAwake(sScript) {
  const sExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const sEncoded = Buffer.from(sScript, 'utf16le').toString('base64');
  const oChild = spawn(sExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', sEncoded],
    { windowsHide: true, stdio: 'ignore' });
  oChild.unref();
  return oChild;
}

export function awakeController({ spawnAwake = defaultSpawnAwake } = {}) {
  let oChild = null;
  function start() {
    if (oChild) return;
    oChild = spawnAwake(AWAKE_SCRIPT);
    // A dead helper clears itself so the next evaluation can spawn a fresh one.
    oChild.on('exit', () => { oChild = null; });
    oChild.on('error', () => { oChild = null; });
  }
  function stop() {
    if (!oChild) return;
    const oDying = oChild;
    oChild = null;
    oDying.kill();
  }
  return {
    setAwake(bOn) {
      if (bOn) start(); else stop();
    },
    isAwake() { return Boolean(oChild); }
  };
}
