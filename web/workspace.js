import path from 'node:path';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { containsPath } from '../core/trust.js';

const exec = promisify(execFile);

const sSkipFolder = /^(?:\$RECYCLE\.BIN|System Volume Information|node_modules|[.](?:git|hg|svn|next|cache|venv|env|venvs?))$/i;
const sSkipFile = /(?:^package-lock\.json|^pnpm-lock\.yaml|\.lock|\.min\.(?:js|css)|\.(?:map|exe|dll|obj|zip|gz|msi|pdf|woff2?|png|jpe?g|gif|webp|wasm|node))$/i;

// Bound autocomplete results and never follow links outside the workspace.
export async function workspaceIndex(sRoot, iLimit = 4000) {
  const aFiles = [];
  async function scan(sDirectory, sPrefix) {
    const aEntries = await readdir(sDirectory, { withFileTypes: true }).catch(() => []);
    aEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const oEntry of aEntries) {
      if (aFiles.length >= iLimit) return;
      const sName = oEntry.name;
      if (oEntry.isDirectory()) {
        if (sSkipFolder.test(sName)) continue;
        const sSub = path.join(sDirectory, sName);
        await scan(sSub, sPrefix ? `${sPrefix}/${sName}` : sName);
      } else {
        if (!oEntry.isFile() || sSkipFile.test(sName)) continue;
        aFiles.push({ name: sName, file: sPrefix ? `${sPrefix}/${sName}` : sName });
      }
    }
  }
  await scan(await realpath(sRoot), '');
  return aFiles;
}

// Launch the file in VS Code when it is installed, otherwise fall back to Notepad.
async function openInEditor(sPath) {
  const aCandidates = ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']
    .flatMap(sKey => process.env[sKey] ? [path.join(process.env[sKey], 'Microsoft VS Code', 'Code.exe')] : []);
  for (const sCode of aCandidates) {
    try {
      await stat(sCode);
      const oChild = spawn(sCode, [sPath], { detached: true, stdio: 'ignore' });
      await once(oChild, 'spawn');
      oChild.unref();
      return 'VS Code';
    } catch { /* Try the next install location, then Notepad. */ }
  }
  const oChild = spawn(path.join(process.env.SystemRoot, 'System32/notepad.exe'), [sPath], { detached: true, stdio: 'ignore' });
  await once(oChild, 'spawn');
  oChild.unref();
  return 'Notepad';
}

export async function workspaceAction(sRoot, { action, file = '', message, branch }) {
  if (['files', 'file', 'editor'].includes(action)) {
    const sPath = await realpath(path.resolve(sRoot, file));
    if (!containsPath(sRoot, sPath)) throw new Error('Path is outside this project.');
    if (action === 'files') {
      return (await readdir(sPath, { withFileTypes: true })).filter(o => o.isFile() || o.isDirectory())
        .map(o => ({ name: o.name, directory: o.isDirectory(), file: path.relative(sRoot, path.join(sPath, o.name)) }))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    }
    if (!(await stat(sPath)).isFile()) throw new Error('Choose a file first.');
    if (action === 'editor') return `Opened in ${await openInEditor(sPath)}.`;
    const oFile = await open(sPath);
    try {
      const oBuffer = Buffer.alloc(65536);
      const { bytesRead } = await oFile.read(oBuffer);
      return oBuffer.subarray(0, bytesRead).toString('utf8') + ((await oFile.stat()).size > bytesRead ? '\n[preview truncated]' : '');
    } finally { await oFile.close(); }
  }
  async function git(...aArgs) {
    const { stdout } = await exec('git.exe', ['--no-pager', ...aArgs], {
      cwd: sRoot, windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });
    return stdout;
  }
  switch (action) {
    case 'source-control': {
      const [current, refs, status] = await Promise.all([git('branch', '--show-current'),
        git('for-each-ref', '--format=%(refname:short)', 'refs/heads'), git('status', '--porcelain=v1', '-z', '--', '.')]);
      const entries = status.split('\0').filter(Boolean);
      const files = [];
      while (entries.length) {
        const entry = entries.shift();
        files.push({ status: entry.slice(0, 2), file: entry.slice(3) });
        if (/[RC]/.test(entry.slice(0, 2))) entries.shift();
      }
      return { current: current.trim(), branches: refs.trim().split('\n').filter(Boolean), files };
    }
    case 'branch':
      if (!branch || !(await git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).trimEnd().split('\n').includes(branch)) throw new Error('Choose a local branch.');
      return git('switch', '--', branch);
    case 'stage-file': {
      const root = (await git('rev-parse', '--show-toplevel')).trim();
      const target = path.resolve(root, file);
      if (!file || !containsPath(sRoot, target)) throw new Error('Choose a changed project file.');
      return git('--literal-pathspecs', 'add', '--', path.relative(sRoot, target));
    }
    case 'changes': return [await git('status', '--short'), await git('diff', '--no-ext-diff'), await git('diff', '--cached', '--no-ext-diff')].filter(Boolean).join('\n') || 'Working tree clean.';
    case 'git': return await git('status', '--short', '--branch') + '\n' + await git('log', '--all', '-10', '--oneline');
    case 'stage': return await git('add', '-A', '--', '.') || 'Workspace changes staged.';
    case 'commit':
      if (!message?.trim()) throw new Error('Enter a commit message.');
      return git('commit', '-m', message);
    default: throw new Error('Unknown workspace action.');
  }
}
