import { appendFile, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';

export async function createSession(sWorkspace, sSessionsRoot = path.join(homedir(), '.myharness', 'sessions')) {
  const sDirectory = path.join(sSessionsRoot, randomUUID());
  await mkdir(sDirectory, { recursive: true });
  await writeFile(path.join(sDirectory, 'workspace.json'), JSON.stringify({ workspace: sWorkspace }));
  const sTemplate = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
  const sPrompt = sTemplate.trim().replace(/\{\{(workspace|session)\}\}/g,
    (_, sKey) => sKey === 'workspace' ? sWorkspace : sDirectory);
  const oSession = openSession(sDirectory, sWorkspace);
  await writeFile(path.join(sDirectory, 'transcript.json'), JSON.stringify([{ role: 'system', content: sPrompt }], null, 2));
  return oSession;
}

export function openSession(sDirectory, sWorkspace) {
  const sTranscript = path.join(sDirectory, 'transcript.json');
  const sCheckpoint = path.join(sDirectory, 'undo.json');
  async function save(aMessages, sTarget = sTranscript) {
    const sTemp = `${sTarget}.${randomUUID()}.tmp`;
    await writeFile(sTemp, JSON.stringify(aMessages, null, 2), 'utf8');
    await rename(sTemp, sTarget);
  }
  async function read() {
    const aMessages = JSON.parse(await readFile(sTranscript, 'utf8'));
    if (!Array.isArray(aMessages)) throw new Error('transcript.json must contain a message array');
    return aMessages;
  }
  async function append(aNew) {
    await save([...(await read()), ...aNew]);
  }
  async function exclusive(fn) {
    const sName = `thinloop-session-${path.basename(sDirectory)}`;
    const oLock = createServer(oSocket => oSocket.destroy());
    oLock.listen(process.platform === 'win32' ? `\\\\.\\pipe\\${sName}` : path.join(tmpdir(), `${sName}.sock`));
    try { await once(oLock, 'listening'); } catch (oError) {
      if (oError.code === 'EADDRINUSE') throw new Error('This conversation already has a running turn.');
      throw oError;
    }
    try { return await fn(); } finally { await new Promise(resolve => oLock.close(resolve)); }
  }
  return {
    directory: sDirectory, workspace: sWorkspace, read, append,
    turn: fn => exclusive(async () => { await save(await read(), sCheckpoint); return fn(); }),
    undo: () => exclusive(async () => {
      try { await rename(sCheckpoint, sTranscript); } catch (oError) {
        if (oError.code === 'ENOENT') throw new Error('No turn checkpoint is available.');
        throw oError;
      }
    }),
    recordMeter: oMeter => appendFile(path.join(sDirectory, 'meters.jsonl'), `${JSON.stringify(oMeter)}\n`)
  };
}

export async function sessionInfo(sDirectory) {
  let sWorkspace;
  try { sWorkspace = JSON.parse(await readFile(path.join(sDirectory, 'workspace.json'), 'utf8')).workspace; }
  catch (oError) {
    if (oError.code !== 'ENOENT') throw oError;
    const aMessages = JSON.parse(await readFile(path.join(sDirectory, 'transcript.json'), 'utf8'));
    sWorkspace = /The current workspace is (.+?), the starting directory/.exec(aMessages[0]?.content)?.[1];
  }
  if (!sWorkspace || !path.isAbsolute(sWorkspace)) throw new Error('Session has no valid workspace.');
  return { workspace: sWorkspace, updated: (await stat(path.join(sDirectory, 'transcript.json'))).mtimeMs };
}

export const isSessionId = s => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(s);

export async function resumeSession(sWorkspace, sId, sRoot = path.join(homedir(), '.myharness', 'sessions')) {
  if (sId !== undefined) {
    if (!isSessionId(sId)) throw new Error('Invalid session ID.');
    const sDirectory = path.join(sRoot, sId);
    const oInfo = await sessionInfo(sDirectory);
    return openSession(sDirectory, await realpath(oInfo.workspace));
  }
  const sCanonical = await realpath(sWorkspace);
  let oLatest;
  const aIds = await readdir(sRoot).catch(o => { if (o.code === 'ENOENT') return []; throw o; });
  for (const id of aIds.filter(isSessionId)) {
    const directory = path.join(sRoot, id);
    try {
      const oInfo = await sessionInfo(directory);
      if ((!oLatest || oLatest.updated < oInfo.updated) && !path.relative(sCanonical, await realpath(oInfo.workspace))) {
        oLatest = { ...oInfo, directory };
      }
    } catch (oError) { if (oError.code !== 'ENOENT') console.error(`Skipping ${id}: ${oError.message}`); }
  }
  if (!oLatest) throw new Error('No previous conversation in this workspace.');
  return openSession(oLatest.directory, sCanonical);
}
