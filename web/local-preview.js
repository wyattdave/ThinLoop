import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { containsPath } from '../core/trust.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const systemTool = name => path.join(process.env.SystemRoot, 'System32', name);
const previewConfig = '.thinloop-preview.json';
const contentTypes = new Map(Object.entries({
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  map: 'application/json', webmanifest: 'application/manifest+json', wasm: 'application/wasm',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8', xml: 'application/xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', pdf: 'application/pdf'
}));

export function localPreviewUrl(value, workbenchPort) {
  let url;
  try { url = new URL(value); } catch { /* checked below */ }
  if (url?.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
      url.username || url.password || Number(url.port || 80) === workbenchPort) {
    throw new Error('Enter an HTTP localhost URL on a different port from ThinLoop.');
  }
  return url.href;
}

export async function openDefaultBrowser(url) {
  // Pass the URL as data, not as part of a cmd.exe or PowerShell command line.
  if (windows) {
    await exec(systemTool('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:THINLOOP_PREVIEW_URL"],
    { windowsHide: true, env: { ...process.env, THINLOOP_PREVIEW_URL: url } });
  } else {
    await exec(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
  }
}

async function readJson(root, file) {
  const text = await readFile(path.join(root, file), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (text === null) return null;
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* report the filename below */ }
  throw new Error(`${file} must contain a valid JSON object.`);
}

function publicPath(relative) {
  return !relative.split(/[\\/]/).some(part => part.startsWith('.') || /[\0:]/.test(part) ||
    /[. ]$/.test(part) || part.toLowerCase() === 'node_modules');
}

async function resolveStaticPath(root, relative) {
  if (path.isAbsolute(relative) || !publicPath(relative)) return null;
  const file = await realpath(path.join(root, relative)).catch(() => null);
  return file && containsPath(root, file) && publicPath(path.relative(root, file)) ? file : null;
}

async function staticPlan(project, directory, entry) {
  const root = directory === '.' ? project : await resolveStaticPath(project, directory);
  if (!root) return null;
  for (const name of entry ? [entry] : ['index.html', 'index.htm']) {
    const file = await resolveStaticPath(root, name);
    if (/\.html?$/i.test(name) && file && await stat(file).then(info => info.isFile(), () => false)) {
      return { directory: root, entry: name.replaceAll('\\', '/'), label: directory === '.' ? 'Static site' : `Static site · ${directory}` };
    }
  }
  return null;
}

async function packageManager(project, manifest) {
  const managers = [['pnpm', 'pnpm-lock.yaml'], ['yarn', 'yarn.lock'], ['bun', 'bun.lock'], ['bun', 'bun.lockb'], ['npm', 'package-lock.json']];
  const declared = /^([\w-]+)@/.exec(manifest.packageManager)?.[1];
  if (declared) {
    if (managers.some(([name]) => name === declared)) return declared;
    throw new Error(`Unsupported package manager: ${declared}. Use ${previewConfig} or start it in Terminal and enter the URL in Preview.`);
  }
  for (const [name, lock] of managers) {
    if (await stat(path.join(project, lock)).then(info => info.isFile(), () => false)) return name;
  }
  return 'npm';
}

async function launchPlan(project, workbenchPort) {
  const config = await readJson(project, previewConfig);
  if (config) {
    if (typeof config.command === 'string' && config.command.trim() && !('directory' in config)) {
      const url = 'url' in config ? localPreviewUrl(config.url, workbenchPort) : undefined;
      return { command: config.command, url, label: 'Custom dev server' };
    }
    if (typeof config.directory === 'string' && config.directory && !('command' in config) &&
        (!('entry' in config) || (typeof config.entry === 'string' && config.entry))) {
      const plan = await staticPlan(project, config.directory, config.entry);
      if (plan) return plan;
      throw new Error(`The static site in ${previewConfig} needs an HTML entry inside the workspace.`);
    }
    throw new Error(`${previewConfig} needs a command (and optional url), or a directory (and optional entry).`);
  }
  const manifest = await readJson(project, 'package.json');
  const script = ['dev', 'start', 'serve'].find(name => typeof manifest?.scripts?.[name] === 'string' && manifest.scripts[name].trim());
  if (script) {
    const manager = await packageManager(project, manifest);
    return { script, manager, source: manifest.scripts[script].trim(), label: `${manager} run ${script}` };
  }
  for (const directory of ['.', 'dist', 'build', 'public']) {
    const plan = await staticPlan(project, directory);
    if (plan) return plan;
  }
  throw new Error(`No dev, start, or serve script or static index.html found. Add ${previewConfig}, or start the app in Terminal and enter its localhost URL in Preview.`);
}

async function staticRequest(plan, workbenchPort, req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', `frame-ancestors 'self' http://127.0.0.1:${workbenchPort}`);
  if (req.headers.host !== `127.0.0.1:${req.socket.localPort}` || req.headers['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403).end(); return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
  let relative;
  const requestPath = req.url.split('?')[0];
  try {
    if (!requestPath.startsWith('/')) throw new Error();
    relative = decodeURIComponent(requestPath.slice(1));
    if (relative.includes('\\')) throw new Error();
  } catch { res.writeHead(400).end(); return; }
  if (!relative) relative = plan.entry;
  let file = await resolveStaticPath(plan.directory, relative);
  let info = file && await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    if (!requestPath.endsWith('/')) {
      // Prefix with a single slash even if the incoming path had extra slashes.
      res.writeHead(308, { Location: `/${requestPath.replace(/^\/+/, '')}/${req.url.slice(requestPath.length)}` }).end(); return;
    }
    file = await resolveStaticPath(plan.directory, path.join(relative, 'index.html'));
    info = file && await stat(file).catch(() => null);
  }
  const mime = file && contentTypes.get(path.extname(file).slice(1).toLowerCase());
  if (!info?.isFile() || !mime) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': info.size });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(file), res);
}

async function listenLoopback(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function availablePort() {
  const server = createServer();
  const port = await listenLoopback(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

function scriptCommand(plan, port) {
  if (plan.command) return plan.command;
  // Forward flags only to simple invocations of known CLIs. Other scripts get HOST/PORT.
  const simple = !/[&|;<>\r\n]/.test(plan.source);
  const flag = simple && (/^vite(?:\s|$)/.test(plan.source) ? '--host' :
    /^next\s+(?:dev|start)(?:\s|$)/.test(plan.source) ? '--hostname' :
    /^astro\s+(?:dev|preview)(?:\s|$)/.test(plan.source) ? '--host' : '');
  const strict = /^vite(?:\s|$)/.test(plan.source) ? ' --strictPort' : '';
  return `${plan.manager} run ${plan.script}${flag ? `${plan.manager === 'npm' ? ' --' : ''} ${flag} 127.0.0.1 --port ${port}${strict}` : ''}`;
}

async function stopProcess(child) {
  if (!child?.pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode) return;
    await exec(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      .catch(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function reportedUrls(log, workbenchPort) {
  return [...log.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/[^\s"'<>]*)?(?=[\s"'<>]|$)/gi)].reverse().flatMap(match => {
    try { return [localPreviewUrl(match[0], workbenchPort)]; } catch { return []; }
  });
}

async function waitForHttp(urls, signal) {
  for (const url of new Set(urls)) {
    signal.throwIfAborted();
    try {
      await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(350)]) });
      return url;
    } catch { /* not listening yet */ }
  }
  return null;
}

export function localPreviews({ workbenchPort, onChange = () => {}, startupMs = 45000 }) {
  const entries = new Map();
  const revisions = new Map();
  let revision = 0;
  let closed = false;
  const snapshot = (project, entry = entries.get(project)) => ({ project, status: entry?.status ?? 'idle',
    label: entry?.label ?? '', url: entry?.url ?? '', error: entry?.error ?? '', revision: revisions.get(project) ?? 0 });
  function publish(project, entry, status, fields = {}) {
    Object.assign(entry, fields, { status });
    revisions.set(project, ++revision);
    const state = snapshot(project, entry);
    onChange(state);
    return state;
  }
  async function dispose(entry) {
    if (entry.server?.listening) {
      const stopped = new Promise(resolve => entry.server.close(resolve));
      entry.server.closeAllConnections();
      await stopped;
    }
    await stopProcess(entry.child);
  }
  async function stop(project) {
    const entry = entries.get(project);
    if (!entry) return snapshot(project);
    if (!entry.stopping) {
      publish(project, entry, 'stopping', { url: '', error: '' });
      entry.controller.abort();
      entry.stopping = (async () => {
        try { await entry.task; await dispose(entry); }
        finally { entries.delete(project); }
        return publish(project, entry, 'idle', { label: '' });
      })();
    }
    return entry.stopping;
  }
  async function boot(project, entry) {
    const signal = entry.controller.signal;
    const port = workbenchPort();
    let log = '';
    function failure(error) {
      const tail = stripVTControlCharacters(log).trim().split(/\r?\n/).slice(-10).join('\n').slice(-1600);
      return `${error.message}${tail ? `\n\n${tail}` : ''}`;
    }
    try {
      const root = await realpath(project);
      const plan = await launchPlan(root, port);
      signal.throwIfAborted();
      entry.label = plan.label;
      if (plan.directory) {
        entry.server = createServer((req, res) => staticRequest(plan, port, req, res).catch(() => res.destroy()));
        const previewPort = await listenLoopback(entry.server);
        signal.throwIfAborted();
        const page = ['index.html', 'index.htm'].includes(plan.entry) ? '' : plan.entry.split('/').map(encodeURIComponent).join('/');
        publish(project, entry, 'running', { url: `http://127.0.0.1:${previewPort}/${page}` });
        return;
      }
      const previewPort = await availablePort();
      signal.throwIfAborted();
      const child = entry.child = spawn(scriptCommand(plan, previewPort), {
        cwd: root, shell: windows ? systemTool('cmd.exe') : true, detached: !windows, windowsHide: true,
        env: { ...process.env, HOST: '127.0.0.1', HOSTNAME: '127.0.0.1', PORT: String(previewPort), BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const capture = chunk => { log = (log + chunk.toString()).slice(-8192); };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      let exitError;
      const exited = new AbortController();
      function onExit(error) {
        exitError = error;
        exited.abort();
        if (!signal.aborted && entry.status === 'running') publish(project, entry, 'error', { url: '', error: failure(error) });
      }
      child.on('error', onExit);
      child.on('close', (code, reason) => { if (!exitError) onExit(new Error(`${plan.label} exited (${reason ?? code}).`)); });
      const startup = AbortSignal.any([signal, exited.signal, AbortSignal.timeout(startupMs)]);
      const fallback = `http://127.0.0.1:${previewPort}/`;
      while (!startup.aborted) {
        const candidates = plan.url ? [plan.url] : [...reportedUrls(stripVTControlCharacters(log), port).slice(0, 4), fallback];
        const url = await waitForHttp(candidates, startup).catch(() => null);
        if (startup.aborted) break;
        if (url) { publish(project, entry, 'running', { url }); return; }
        await delay(250, undefined, { signal: startup }).catch(() => {});
      }
      signal.throwIfAborted();
      throw exitError ?? new Error(`${plan.label} did not respond on localhost. Check the startup output, install dependencies in Terminal if needed, or set the URL in ${previewConfig}.`);
    } catch (error) {
      if (signal.aborted) return;
      await dispose(entry).catch(() => {});
      if (!signal.aborted) publish(project, entry, 'error', { url: '', error: failure(error) });
    }
  }
  return {
    status: snapshot,
    launch(project) {
      if (closed) throw new Error('ThinLoop is closing.');
      const existing = entries.get(project);
      if (existing && existing.status !== 'error') return snapshot(project, existing);
      const entry = { controller: new AbortController() };
      entries.set(project, entry);
      const state = publish(project, entry, 'starting');
      entry.task = boot(project, entry);
      return state;
    },
    stop,
    async close() {
      closed = true;
      await Promise.allSettled([...entries.keys()].map(stop));
    }
  };
}
