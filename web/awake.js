import { spawn } from 'node:child_process';
import path from 'node:path';

export const AWAKE_MODES = ['normal', 'active', 'scheduled', 'open'];
export const awakeSupported = () => process.platform === 'win32';

// Keep this loop on one thread: SetThreadExecutionState applies to the calling thread.
// Poll the power source even while a request is held, and treat unknown power as unplugged.
// The parent owns the input pipe, so EOF releases the request even after an unexpected exit.
const AWAKE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class ThinLoopPower {
    [StructLayout(LayoutKind.Sequential)]
    private struct PowerStatus {
        public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
        public uint BatteryLifeTime, BatteryFullLifeTime;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetSystemPowerStatus(out PowerStatus status);
    [DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint flags);
    private const uint Continuous = 0x80000000;
    private const uint SystemRequired = 0x00000001;

    public static void Run() {
        Task parentClosed = Task.Run(() => { Console.In.ReadLine(); });
        bool holding = false;
        try {
            while (!parentClosed.IsCompleted) {
                PowerStatus status;
                bool pluggedIn = GetSystemPowerStatus(out status) && status.ACLineStatus == 1;
                if (pluggedIn != holding) {
                    if (SetThreadExecutionState(Continuous | (pluggedIn ? SystemRequired : 0u)) == 0)
                        throw new InvalidOperationException("SetThreadExecutionState failed");
                    holding = pluggedIn;
                }
                if (parentClosed.Wait(2000)) break;
            }
        } finally {
            if (holding) SetThreadExecutionState(Continuous);
        }
    }
}
'@
[ThinLoopPower]::Run()
`;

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
