import { Terminal } from '/xterm.mjs';
import { FitAddon } from '/addon-fit.mjs';
import { WebLinksAddon } from '/addon-web-links.mjs';

const panel = document.getElementById('terminal');
const viewport = document.getElementById('terminalViewport');
const sessions = new Map();
let active;

function palette() {
  const styles = getComputedStyle(panel);
  const color = key => styles.getPropertyValue(`--${key}`).trim();
  return { background: color('rail'), foreground: color('text'), cursor: color('text'), cursorAccent: color('rail'),
    selectionBackground: '#598fce66', red: color('danger'), blue: color('info') };
}
new MutationObserver(() => {
  for (const { term } of sessions.values()) term.options.theme = palette();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

function start(project) {
  const host = document.createElement('div');
  viewport.append(host);
  const term = new Terminal({ theme: palette(), fontFamily: '"Cascadia Mono", Consolas, monospace',
    fontSize: 14, lineHeight: 1.12, cursorBlink: true, scrollback: 10000, minimumContrastRatio: 4.5 });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((event, url) => {
    if (event.ctrlKey && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
  }));
  term.open(host);
  fit.fit();
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/terminal`);
  const send = frame => socket.send(JSON.stringify(frame));
  const size = () => ({ cols: term.cols, rows: term.rows });
  const pending = [];
  let ready = false;
  socket.onopen = () => send({ project, ...size() });
  socket.onmessage = ({ data }) => {
    if (ready) return term.write(data);
    const message = JSON.parse(data);
    if (message.error) return term.writeln(message.error);
    ready = true;
    send(size());
    pending.splice(0).forEach(send);
  };
  socket.onclose = event => {
    term.options.disableStdin = true;
    term.writeln(`\r\n[${event.reason || 'Terminal disconnected'} · Restart to open a new shell]`);
  };
  term.onResize(() => { if (ready && socket.readyState === WebSocket.OPEN) send(size()); });
  term.onData(input => {
    if (!ready) pending.push({ input });
    else if (socket.readyState === WebSocket.OPEN) send({ input });
  });
  term.attachCustomKeyEventHandler(event => {
    if (!event.ctrlKey) return true;
    const key = event.key.toLowerCase();
    if (key === 'c' && term.hasSelection()) {
      if (event.type === 'keydown') {
        event.preventDefault();
        navigator.clipboard.writeText(term.getSelection()).then(() => term.clearSelection());
      }
      return false;
    }
    return key !== 'j' && key !== 'v';
  });
  return { project, term, host, fit, socket };
}

export function showTerminal(project) {
  panel.hidden = false;
  if (active) active.host.hidden = true;
  if (!sessions.has(project)) sessions.set(project, start(project));
  active = sessions.get(project);
  active.host.hidden = false;
  active.fit.fit();
  active.term.focus();
}
new ResizeObserver(() => {
  if (viewport.clientHeight && viewport.clientWidth) active?.fit.fit();
}).observe(viewport);

document.getElementById('terminalClear').onclick = () => {
  active.term.clear();
  active.term.focus();
};
document.getElementById('terminalRestart').onclick = () => {
  const { project, term, host, socket } = active;
  if (socket.readyState === WebSocket.OPEN && !confirm('Stop the current PowerShell session and its running commands?')) return;
  socket.onclose = socket.onmessage = null;
  socket.close();
  term.dispose();
  host.remove();
  sessions.delete(project);
  showTerminal(project);
};
const grip = document.getElementById('terminalGrip');
grip.onpointerdown = event => grip.setPointerCapture(event.pointerId);
grip.onpointermove = event => {
  if (grip.hasPointerCapture(event.pointerId)) panel.style.height = `${panel.getBoundingClientRect().bottom - event.clientY}px`;
};
grip.ondblclick = () => { panel.style.height = ''; };
