import { spawn } from 'node:child_process';
import path from 'node:path';

export const AWAKE_MODES = ['normal', 'active', 'open'];
export const awakeSupported = () => process.platform === 'win32';

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED: stops the system from idling into sleep while the
// calling thread lives, without requesting ES_DISPLAY_REQUIRED. The hidden helper waits for
// stdin to close so it also releases its request if the parent process exits unexpectedly.
const AWAKE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ThinLoopPower { [DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint state); }'",
  "if ([ThinLoopPower]::SetThreadExecutionState(2147483649) -eq 0) { throw 'SetThreadExecutionState failed' }",
  '[void][Console]::In.ReadLine()'
].join('; ');

function defaultSpawnAwake(sScript) {
  const sExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const sEncoded = Buffer.from(sScript, 'utf16le').toString('base64');
  const oChild = spawn(sExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', sEncoded],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  oChild.stdin.unref();
  oChild.unref();
  return oChild;
}

export function awakeController({ spawnAwake = defaultSpawnAwake } = {}) {
  let oChild = null;
  function start() {
    if (oChild) return;
    oChild = spawnAwake(AWAKE_SCRIPT);
    // A dead helper clears itself so the next evaluation can spawn a fresh one.
    const oStarted = oChild;
    const clear = () => { if (oChild === oStarted) oChild = null; };
    oChild.on('exit', clear);
    oChild.on('error', clear);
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
