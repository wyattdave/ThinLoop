import path from 'node:path';
import { access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sDialog = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
namespace Thinloop {
  public static class PickerFront {
    public delegate bool Callback(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback c, IntPtr l);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    static Timer timer;

    static void Raise(object state) {
      IntPtr dialog = IntPtr.Zero;
      uint process = GetCurrentProcessId();
      EnumWindows(delegate(IntPtr h, IntPtr l) {
        uint owner;
        StringBuilder name = new StringBuilder(64);
        GetClassName(h, name, 64);
        if (dialog == IntPtr.Zero && IsWindowVisible(h) && name.ToString() == "#32770" && GetWindowThreadProcessId(h, out owner) != 0 && owner == process) dialog = h;
        return true;
      }, IntPtr.Zero);
      if (dialog == IntPtr.Zero) return;
      uint other;
      uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), out other);
      uint me = GetCurrentThreadId();
      // A background server may not take the foreground, so the dialog raises itself to the topmost band first.
      SetWindowPos(dialog, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
      bool attached = foreground != 0 && foreground != me && AttachThreadInput(me, foreground, true);
      BringWindowToTop(dialog);
      SetForegroundWindow(dialog);
      if (attached) AttachThreadInput(me, foreground, false);
    }
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    public static void Start() { timer = new Timer(Raise, null, 300, 400); }
    public static void Stop() { if (timer != null) timer.Dispose(); }
  }
}
'@
[Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object Windows.Forms.FolderBrowserDialog
$owner = New-Object Windows.Forms.Form
try {
  $owner.TopMost = $true
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.Show()
  $dialog.Description = 'Choose a Thinloop project folder'
  $dialog.SelectedPath = $env:THINLOOP_PICKER_START
  [Thinloop.PickerFront]::Start()
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    [Console]::Write($dialog.SelectedPath)
  }
} finally {
  [Thinloop.PickerFront]::Stop()
  $dialog.Dispose()
  $owner.Dispose()
}`;

export async function selectFolder(sStart, sDescription = 'Choose a Thinloop project folder') {
  const sModern = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const sShell = await access(sModern).then(() => sModern, () =>
    path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const { stdout } = await exec(sShell, ['-NoProfile', '-STA', '-EncodedCommand',
    Buffer.from(sDialog.replace('Choose a Thinloop project folder', sDescription), 'utf16le').toString('base64')], {
    windowsHide: true, env: { ...process.env, THINLOOP_PICKER_START: sStart }
  }).catch(oError => { throw new Error(`Folder picker failed to start: ${String(oError.stderr || oError.message).slice(0, 200)}`); });
  return stdout.trim() || null;
}
