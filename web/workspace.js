import path from 'node:path';
import { open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { containsPath } from '../core/trust.js';
import { findGh } from '../tools/setup-gh.js';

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
  const aExist = [];
  for (const sCode of aCandidates) {
    try { await stat(sCode); aExist.push(sCode); } catch { /* Keep the installed locations. */ }
  }
  for (const sCode of aExist.length ? aExist : [aCandidates[0]].filter(Boolean)) {
    try {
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

// Open the folder holding the file in Windows Explorer, selecting the file when one is chosen.
async function openInExplorer(sPath, bFile) {
  const oChild = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), bFile ? ['/select,', sPath] : [sPath], { detached: true, stdio: 'ignore' });
  await once(oChild, 'spawn');
  oChild.unref();
}

const oConflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export function parseRemotePullRefs(sLsRemoteOut) {
  const aPulls = [];
  for (const sLine of String(sLsRemoteOut || '').split(/\r?\n/)) {
    const oMatch = /^([0-9a-f]{40})\s+refs\/pull\/(\d+)\/head$/i.exec(sLine.trim());
    if (oMatch) aPulls.push({ number: Number(oMatch[2]), sha: oMatch[1] });
  }
  return aPulls.sort((a, b) => b.number - a.number);
}

export async function workspaceAction(sRoot, { action, file = '', message, branch, number, home, remote = 'origin' }) {
  if (['files', 'file', 'editor', 'open-folder'].includes(action)) {
    const sPath = await realpath(path.resolve(sRoot, file));
    if (!containsPath(sRoot, sPath)) throw new Error('Path is outside this project.');
    if (action === 'files') {
      return (await readdir(sPath, { withFileTypes: true })).filter(o => o.isFile() || o.isDirectory())
        .map(o => ({ name: o.name, directory: o.isDirectory(), file: path.relative(sRoot, path.join(sPath, o.name)) }))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    }
    const oStat = await stat(sPath);
    if (action === 'open-folder') {
      if (!oStat.isFile() && !oStat.isDirectory()) throw new Error('Choose a file or folder first.');
      await openInExplorer(sPath, oStat.isFile());
      return `Opened ${path.basename(sPath)} in Explorer.`;
    }
    if (!oStat.isFile()) throw new Error('Choose a file first.');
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
  const hasOrigin = async () => (await git('remote')).trim().split(/\r?\n/).includes('origin');
  switch (action) {
    case 'main-sync-status': {
      if ((await git('branch', '--show-current')).trim() !== 'main' || !await hasOrigin()) {
        throw new Error('Switch to local main and configure origin before syncing.');
      }
      const local = (await git('rev-parse', '--verify', 'refs/heads/main').catch(() => '')).trim();
      if (!local) throw new Error('Create a local main commit before syncing.');
      const remote = (await git('ls-remote', '--refs', 'origin', 'refs/heads/main')).trim().split(/\s+/)[0];
      if (!remote) return { ahead: 1, behind: 0, remoteMissing: true };
      if (remote === local) return { ahead: 0, behind: 0 };
      const remoteCommit = remote + '^{commit}';
      if (!await git('cat-file', '-t', remoteCommit).catch(() => '')) {
        await git('fetch', '--no-tags', '--no-write-fetch-head', 'origin', 'refs/heads/main');
      }
      const [ahead, behind] = (await git('rev-list', '--left-right', '--count', `${local}...${remote}`)).trim().split(/\s+/).map(Number);
      return { ahead, behind };
    }
    case 'source-control': {
      const [current, refs, status, origin] = await Promise.all([git('branch', '--show-current'),
        git('for-each-ref', '--format=%(refname:short)', 'refs/heads'), git('status', '--porcelain=v1', '-z', '--', '.'), hasOrigin()]);
      const entries = status.split('\0').filter(Boolean);
      const files = [];
      while (entries.length) {
        const entry = entries.shift();
        files.push({ status: entry.slice(0, 2), file: entry.slice(3) });
        if (/[RC]/.test(entry.slice(0, 2))) entries.shift();
      }
      const conflicts = files.filter(o => oConflictCodes.has(o.status)).map(o => o.file);
      return { current: current.trim(), branches: refs.trim().split('\n').filter(Boolean), files, conflicts, hasOrigin: origin };
    }
    case 'pull-requests': {
      const aRemotes = (await git('remote')).trim().split(/\r?\n/).filter(Boolean);
      if (!aRemotes.length) return { available: false, remote: '', pulls: [], unfetchedCount: 0, conflictCount: 0 };
      const sRemote = aRemotes.includes(remote) ? remote : aRemotes[0];
      const sLocalRefs = await git('for-each-ref', '--format=%(objectname)\t%(refname)', 'refs/heads', 'refs/remotes').catch(() => '');
      const oLocalShas = new Set();
      const oLocalByRef = new Map();
      for (const sLine of sLocalRefs.split(/\r?\n/)) {
        const [sSha, sRef] = sLine.split('\t');
        if (sSha && sRef) {
          oLocalShas.add(sSha.toLowerCase());
          oLocalByRef.set(sRef, sSha.toLowerCase());
        }
      }
      const sGh = await findGh(home).catch(() => null);
      if (sGh) {
        try {
          const { stdout } = await exec(sGh, [
            'pr', 'list', '--state', 'open', '--limit', '30',
            '--json', 'number,title,headRefName,headRefOid,mergeable,url'
          ], {
            cwd: sRoot, windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }
          });
          const aRaw = JSON.parse(stdout || '[]');
          if (Array.isArray(aRaw)) {
            const aPulls = aRaw.map(oPr => {
              const sSha = String(oPr.headRefOid || '').toLowerCase();
              const sPrRef = `refs/heads/pr-${oPr.number}`;
              const sBranchRef = oPr.headRefName ? `refs/remotes/${sRemote}/${oPr.headRefName}` : '';
              const bFetched = Boolean(
                (sSha && oLocalShas.has(sSha)) ||
                (sSha && oLocalByRef.get(sPrRef) === sSha) ||
                (sSha && sBranchRef && oLocalByRef.get(sBranchRef) === sSha)
              );
              return {
                number: Number(oPr.number),
                title: String(oPr.title || `PR #${oPr.number}`),
                branch: String(oPr.headRefName || `pr-${oPr.number}`),
                sha: sSha,
                url: typeof oPr.url === 'string' ? oPr.url : '',
                fetched: bFetched,
                hasConflicts: oPr.mergeable === 'CONFLICTING'
              };
            });
            return {
              available: true,
              source: 'gh',
              remote: sRemote,
              pulls: aPulls,
              unfetchedCount: aPulls.filter(o => !o.fetched).length,
              conflictCount: aPulls.filter(o => o.hasConflicts).length
            };
          }
        } catch { /* Fall back to git ls-remote below when gh is unauthenticated or non-GitHub. */ }
      }
      // Fallback using git ls-remote for remotes exposing refs/pull/*/head (GitHub, Gitea, Forgejo, etc.)
      let sRemoteOut = '';
      try {
        sRemoteOut = await git('ls-remote', sRemote, 'refs/pull/*/head');
      } catch {
        return { available: false, remote: sRemote, pulls: [], unfetchedCount: 0, conflictCount: 0 };
      }
      const aRemotePulls = parseRemotePullRefs(sRemoteOut).slice(0, 30);
      const aPulls = aRemotePulls.map(oPr => {
        const sSha = oPr.sha.toLowerCase();
        const bFetched = oLocalShas.has(sSha) || oLocalByRef.get(`refs/heads/pr-${oPr.number}`) === sSha;
        return {
          number: oPr.number,
          title: `PR #${oPr.number}`,
          branch: `pr-${oPr.number}`,
          sha: sSha,
          url: '',
          fetched: bFetched,
          hasConflicts: false
        };
      });
      return {
        available: true,
        source: 'git',
        remote: sRemote,
        pulls: aPulls,
        unfetchedCount: aPulls.filter(o => !o.fetched).length,
        conflictCount: 0
      };
    }
    case 'fetch-pr': {
      const aRemotes = (await git('remote')).trim().split(/\r?\n/).filter(Boolean);
      if (!aRemotes.length) throw new Error('No git remote configured for this repository.');
      const sRemote = aRemotes.includes(remote) ? remote : aRemotes[0];
      const aNumbers = Array.isArray(number)
        ? number.map(Number).filter(n => Number.isInteger(n) && n > 0)
        : (Number.isInteger(Number(number)) && Number(number) > 0 ? [Number(number)] : []);
      if (!aNumbers.length) throw new Error('Choose at least one pull request number to fetch.');
      if (aNumbers.length > 30) throw new Error('Fetch up to thirty pull requests at a time.');
      const aSpecs = aNumbers.map(n => `+refs/pull/${n}/head:refs/remotes/${sRemote}/pr/${n}`);
      await git('fetch', sRemote, ...aSpecs);
      return { fetched: aNumbers, remote: sRemote, message: `Fetched ${aNumbers.length} PR${aNumbers.length === 1 ? '' : 's'} from ${sRemote}.` };
    }
    case 'file-stats': {
      const [status, unstaged, staged] = await Promise.all([
        git('status', '--porcelain=v1', '-z', '-uall', '--', '.'),
        git('diff', '--numstat', '--no-ext-diff', '--', '.'),
        git('diff', '--cached', '--numstat', '--no-ext-diff', '--', '.')
      ]);
      const entries = status.split('\0').filter(Boolean);
      const files = [];
      while (entries.length) {
        const entry = entries.shift();
        files.push({ status: entry.slice(0, 2), file: entry.slice(3) });
        if (/[RC]/.test(entry.slice(0, 2))) entries.shift();
      }
      let added = 0, edited = 0, deleted = 0, rowsAdded = 0, rowsDeleted = 0;
      const aUntracked = [];
      for (const row of files) {
        const sCode = row.status ?? '';
        if (sCode === '??' || sCode.includes('A')) {
          added++;
          if (sCode === '??') aUntracked.push(row.file);
        } else if (sCode.includes('D')) deleted++;
        else if (sCode.trim()) edited++;
      }
      const addNumstat = sOut => {
        for (const sLine of sOut.split(/\r?\n/)) {
          if (!sLine) continue;
          const [sAdd, sDel] = sLine.split('\t');
          const iAdd = Number(sAdd), iDel = Number(sDel);
          if (Number.isFinite(iAdd)) rowsAdded += iAdd;
          if (Number.isFinite(iDel)) rowsDeleted += iDel;
        }
      };
      addNumstat(unstaged);
      addNumstat(staged);
      const sTop = aUntracked.length ? (await git('rev-parse', '--show-toplevel')).trim() : '';
      for (const sRel of aUntracked) {
        try {
          const sFull = path.resolve(sTop || sRoot, sRel);
          if (!containsPath(sRoot, sFull)) continue;
          const oStat = await stat(sFull);
          if (!oStat.isFile() || oStat.size === 0 || oStat.size > 2 * 1024 * 1024) continue;
          const oHandle = await open(sFull);
          try {
            const oBuf = Buffer.alloc(oStat.size);
            const { bytesRead } = await oHandle.read(oBuf, 0, oStat.size, 0);
            const oSlice = oBuf.subarray(0, bytesRead);
            if (oSlice.includes(0)) continue;
            let iLines = 0;
            for (let i = 0; i < oSlice.length; i++) if (oSlice[i] === 10) iLines++;
            if (oSlice.length && oSlice[oSlice.length - 1] !== 10) iLines++;
            rowsAdded += iLines;
          } finally { await oHandle.close(); }
        } catch { /* ignore unreadable or vanished untracked files */ }
      }
      return { added, edited, deleted, rowsAdded, rowsDeleted, available: true };
    }
    case 'push-main':
    case 'pull-main': {
      if ((await git('branch', '--show-current')).trim() !== 'main') throw new Error('Switch to local main before syncing with origin/main.');
      if (!await hasOrigin()) throw new Error('Add a remote named origin to sync main.');
      if (action === 'push-main') {
        const result = await git('push', '--porcelain', '--no-follow-tags', 'origin', 'refs/heads/main:refs/heads/main');
        return result.includes('[up to date]') ? 'origin/main is already up to date.' : 'Pushed main to origin/main.';
      }
      const result = await git('pull', '--ff-only', '--no-rebase', '--no-autostash', 'origin', 'refs/heads/main');
      return result.includes('Already up to date.') ? 'Local main is already up to date.' : 'Pulled origin/main into main.';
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

const oIconTypes = new Map([
  ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif']
]);

const aIconCandidates = [
  'favicon.svg', 'favicon.ico', 'favicon.png', 'icon.svg', 'icon.png', 'logo.svg', 'logo.png',
  'public/favicon.svg', 'public/favicon.ico', 'public/favicon.png', 'public/icon.svg', 'public/icon.png', 'public/logo.svg', 'public/logo.png',
  'web/public/favicon.svg', 'web/public/favicon.ico', 'web/public/favicon.png', 'web/public/icon.svg', 'web/public/icon.png',
  'assets/favicon.svg', 'assets/favicon.ico', 'assets/favicon.png', 'assets/icon.svg', 'assets/icon.png', 'assets/logo.svg', 'assets/logo.png',
  'static/favicon.svg', 'static/favicon.ico', 'static/favicon.png', 'static/icon.svg', 'static/icon.png',
  'src/favicon.svg', 'src/favicon.ico', 'src/favicon.png', 'src/assets/favicon.svg', 'src/assets/favicon.ico', 'src/assets/logo.svg',
  'app/favicon.ico', 'app/icon.svg', 'app/icon.png', 'images/favicon.ico', 'images/favicon.png', 'img/favicon.ico'
];

const aIconHtmlCandidates = ['index.html', 'public/index.html', 'web/public/index.html', 'src/index.html'];

function parseHtmlIconHref(sHtml) {
  const aLinks = sHtml.match(/<link\b[^>]*>/gi) ?? [];
  for (const sTag of aLinks) {
    const oRel = sTag.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const sRel = (oRel?.[1] ?? oRel?.[2] ?? oRel?.[3] ?? '').toLowerCase();
    if (!/\b(?:icon|shortcut icon|apple-touch-icon)\b/.test(sRel)) continue;
    const oHref = sTag.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const sHref = (oHref?.[1] ?? oHref?.[2] ?? oHref?.[3] ?? '').trim();
    if (!sHref || /^(?:https?:|data:|\/\/)/i.test(sHref)) continue;
    return sHref.split(/[?#]/, 1)[0];
  }
  return '';
}

async function verifyIconFile(sRootReal, sCandidatePath) {
  try {
    const sReal = await realpath(sCandidatePath);
    if (!containsPath(sRootReal, sReal)) return null;
    const oStat = await stat(sReal);
    if (!oStat.isFile() || oStat.size === 0 || oStat.size > 512 * 1024) return null;
    const sMime = oIconTypes.get(path.extname(sReal).toLowerCase());
    if (!sMime) return null;
    return { path: sReal, mime: sMime };
  } catch { return null; }
}

const aProjectManifestCandidates = [
  'package.json',
  'manifest.webmanifest', 'manifest.json', 'site.webmanifest',
  'public/manifest.webmanifest', 'public/manifest.json', 'public/site.webmanifest',
  'web/public/manifest.webmanifest', 'web/public/manifest.json',
  'src/manifest.webmanifest', 'src/manifest.json'
];

async function readManifestName(sRootReal, sCandidatePath) {
  try {
    const sReal = await realpath(sCandidatePath);
    if (!containsPath(sRootReal, sReal)) return null;
    const oInfo = await stat(sReal);
    if (!oInfo.isFile() || oInfo.size > 1024 * 1024) return null;
    const oManifest = JSON.parse((await readFile(sReal, 'utf8')).replace(/^\uFEFF/, '')) ?? {};
    const sName = typeof oManifest.name === 'string' ? oManifest.name.trim() : '';
    if (sName) return sName;
    const sShortName = typeof oManifest.short_name === 'string' ? oManifest.short_name.trim() : '';
    return sShortName || null;
  } catch { return null; }
}

function parseHtmlManifestHref(sHtml) {
  const aLinks = sHtml.match(/<link\b[^>]*>/gi) ?? [];
  for (const sTag of aLinks) {
    const oRel = sTag.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const sRel = (oRel?.[1] ?? oRel?.[2] ?? oRel?.[3] ?? '').toLowerCase();
    if (!/\bmanifest\b/.test(sRel)) continue;
    const oHref = sTag.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const sHref = (oHref?.[1] ?? oHref?.[2] ?? oHref?.[3] ?? '').trim();
    if (!sHref || /^(?:https?:|data:|\/\/)/i.test(sHref)) continue;
    return sHref.split(/[?#]/, 1)[0];
  }
  return '';
}

// Read package.json or PWA web manifest for a project display label (not a project ID).
export async function findProjectName(root) {
  let realRoot;
  try { realRoot = await realpath(root); } catch { return null; }
  for (const sRel of aProjectManifestCandidates) {
    const sName = await readManifestName(realRoot, path.join(realRoot, sRel));
    if (sName) return sName;
  }
  // Fall back to <link rel="manifest" href="..."> in common index.html locations.
  for (const sHtmlRel of aIconHtmlCandidates) {
    const sHtmlPath = path.join(realRoot, sHtmlRel);
    let sHtml = '';
    try {
      const sRealHtml = await realpath(sHtmlPath);
      if (!containsPath(realRoot, sRealHtml)) continue;
      const oHandle = await open(sRealHtml, 'r');
      try {
        const oBuf = Buffer.alloc(16384);
        const { bytesRead } = await oHandle.read(oBuf, 0, oBuf.length, 0);
        sHtml = oBuf.subarray(0, bytesRead).toString('utf8');
      } finally { await oHandle.close(); }
    } catch { continue; }
    const sHref = parseHtmlManifestHref(sHtml);
    if (!sHref) continue;
    const sTarget = sHref.startsWith('/')
      ? path.join(realRoot, sHref.slice(1))
      : path.join(path.dirname(sHtmlPath), sHref);
    const sName = await readManifestName(realRoot, sTarget);
    if (sName) return sName;
  }
  return null;
}

// Locate a project favicon/icon file inside sRoot (used for conversation inbox avatars).
export async function findProjectIcon(sRoot) {
  let sRootReal;
  try { sRootReal = await realpath(sRoot); } catch { return null; }
  for (const sRel of aIconCandidates) {
    const oFound = await verifyIconFile(sRootReal, path.join(sRootReal, sRel));
    if (oFound) return oFound;
  }
  // Check <link rel="icon" href="..."> in common index.html locations.
  for (const sHtmlRel of aIconHtmlCandidates) {
    const sHtmlPath = path.join(sRootReal, sHtmlRel);
    let sHtml = '';
    try {
      const sRealHtml = await realpath(sHtmlPath);
      if (!containsPath(sRootReal, sRealHtml)) continue;
      const oHandle = await open(sRealHtml, 'r');
      try {
        const oBuf = Buffer.alloc(16384);
        const { bytesRead } = await oHandle.read(oBuf, 0, oBuf.length, 0);
        sHtml = oBuf.subarray(0, bytesRead).toString('utf8');
      } finally { await oHandle.close(); }
    } catch { continue; }
    const sHref = parseHtmlIconHref(sHtml);
    if (!sHref) continue;
    const sClean = sHref.replace(/^\/+/, '');
    const aDirs = [path.dirname(sHtmlPath), sRootReal, path.join(sRootReal, 'public')];
    for (const sBase of aDirs) {
      const oFound = await verifyIconFile(sRootReal, path.resolve(sBase, sClean));
      if (oFound) return oFound;
    }
  }
  // Finally check any .ico / favicon* / icon* directly inside root, assets/, or public/.
  for (const sDir of ['', 'assets', 'public']) {
    const sFullDir = sDir ? path.join(sRootReal, sDir) : sRootReal;
    const aEntries = await readdir(sFullDir, { withFileTypes: true }).catch(() => []);
    const aMatches = aEntries
      .filter(o => o.isFile() && (/\.ico$/i.test(o.name) || /^(?:favicon|icon|logo)\.(?:svg|png|ico|webp)$/i.test(o.name)))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const oEntry of aMatches) {
      const oFound = await verifyIconFile(sRootReal, path.join(sFullDir, oEntry.name));
      if (oFound) return oFound;
    }
  }
  return null;
}
