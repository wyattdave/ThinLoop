import { WebSocketServer, WebSocket } from 'ws';
import { stat } from 'node:fs/promises';
import path from 'node:path';


async function firstFile(aPaths) {
  for (const sPath of aPaths) {
    if (await stat(sPath).then(o => o.isFile(), () => false)) return sPath;
  }
}

let sResolver;
function resolvePowershell() {
  sResolver ??= (async () => {
    const aDirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)
      .map(s => s.replace(/^"(.*)"$/, '$1')).filter(s => path.isAbsolute(s));
    const sExe = await firstFile([...new Set(['pwsh.exe', 'powershell.exe'].flatMap(s => aDirs.map(d => path.join(d, s))))]);
    if (!sExe) throw new Error('No PowerShell on PATH. Install PowerShell 7, or check Windows PowerShell.');
    return sExe;
  })();
  return sResolver;
}

function validSize({ cols, rows }) {
  return Number.isInteger(cols) && cols >= 2 && cols <= 1000 && Number.isInteger(rows) && rows >= 1 && rows <= 500;
}

// Each socket owns a separate ConPTY. Never broadcast terminal data on the chat event stream.
export function terminalServer(projects) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  sockets.on('connection', socket => {
    let shell;
    socket.on('error', () => socket.terminate());
    socket.once('close', () => shell?.kill());
    socket.once('message', async data => {
      try {
        const { project, cols, rows } = JSON.parse(data);
        if (!projects.includes(project) || !validSize({ cols, rows })) return socket.close(1008, 'Invalid project or terminal size');
        const [exe, { default: pty }] = await Promise.all([resolvePowershell(), import('node-pty')]);
        if (socket.readyState !== WebSocket.OPEN) return;
        shell = pty.spawn(exe, ['-NoLogo'], { cwd: project, cols, rows, name: 'xterm-256color' });
        shell.onData(text => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 1024 * 1024) {
            shell?.pause();
            socket.send(text, () => shell?.resume());
          } else socket.send(text);
        });
        shell.onExit(({ exitCode }) => {
          socket.close(1000, `PowerShell exited with code ${exitCode}`);
        });
        socket.on('message', frame => {
          try {
            const message = JSON.parse(frame);
            if (typeof message.input === 'string') shell.write(message.input);
            else if (validSize(message)) shell.resize(message.cols, message.rows);
            else socket.close(1008, 'Invalid terminal message');
          } catch { socket.close(1011, 'Terminal input failed'); }
        });
        socket.send(JSON.stringify({ ready: true }));
      } catch (error) {
        socket.send(JSON.stringify({ error: error.message }));
        socket.close(1011, 'Could not start PowerShell');
      }
    });
  });
  return sockets;
}
