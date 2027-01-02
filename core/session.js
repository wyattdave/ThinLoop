import { appendFile, copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { savedJobResult } from '../tools/shell.js';
import { serializeShellResult } from '../tools/shell-result.js';

const sHarnessVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

export async function createSession(sWorkspace, sSessionsRoot = path.join(homedir(), '.myharness', 'sessions'), sSessionId = null) {
  if (sSessionId !== null && !isSessionId(sSessionId)) throw new Error('Invalid conversation ID.');
  const sDirectory = path.join(sSessionsRoot, sSessionId ?? randomUUID());
  await mkdir(sDirectory, { recursive: true });
  const iStarted = Date.now();
  await writeFile(path.join(sDirectory, 'workspace.json'), JSON.stringify({ workspace: sWorkspace, started: iStarted, harnessVersion: sHarnessVersion }));
  const sTemplate = await readFile(new URL('../prompt.md', import.meta.url), 'utf8');
  const sPrompt = sTemplate.trim().replace(/\{\{(workspace|session)\}\}/g,
    (_, sKey) => sKey === 'workspace' ? sWorkspace : sDirectory);
  const oSession = openSession(sDirectory, sWorkspace, iStarted);
  await writeFile(path.join(sDirectory, 'transcript.json'), JSON.stringify([{ role: 'system', content: sPrompt }], null, 2));
  return oSession;
}

function transcriptDigest(aMessages) {
  return createHash('sha256').update(JSON.stringify(aMessages)).digest('hex');
}

export function openSession(sDirectory, sWorkspace, iStarted = null) {
  const sTranscript = path.join(sDirectory, 'transcript.json');
  const sModelContext = path.join(sDirectory, 'compacted-context.json');
  const sCheckpoint = path.join(sDirectory, 'undo.json');
  const sContextCheckpoint = path.join(sDirectory, 'undo-context.json');
  const sActive = path.join(sDirectory, 'active-turn.json');
  // Cache parsed transcript keyed by file stat stamp so external edits to
  // transcript.json are always picked up immediately while repeated reads
  // within a turn avoid re-parsing hundreds of KB of JSON.
  let oReadCache = null;
  function invalidateCache() { oReadCache = null; }
  function cloneMessages(aMessages) { return structuredClone(aMessages); }
  async function activeTurn() {
    try { return JSON.parse(await readFile(sActive, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function save(aMessages, sTarget = sTranscript, { pretty = sTarget === sTranscript } = {}) {
    const sTemp = `${sTarget}.${randomUUID()}.tmp`;
    const sJson = pretty ? JSON.stringify(aMessages, null, 2) : JSON.stringify(aMessages);
    await writeFile(sTemp, sJson, 'utf8');
    await rename(sTemp, sTarget);
    if (sTarget === sTranscript) {
      const oInfo = await stat(sTranscript).catch(() => null);
      oReadCache = oInfo
        ? { stamp: `${oInfo.size}:${oInfo.mtimeMs}:${oInfo.ctimeMs}`, messages: cloneMessages(aMessages) }
        : null;
    }
  }
  async function read() {
    const oInfo = await stat(sTranscript);
    const sStamp = `${oInfo.size}:${oInfo.mtimeMs}:${oInfo.ctimeMs}`;
    if (oReadCache && oReadCache.stamp === sStamp) return cloneMessages(oReadCache.messages);
    const aMessages = JSON.parse(await readFile(sTranscript, 'utf8'));
    if (!Array.isArray(aMessages)) throw new Error('transcript.json must contain a message array');
    oReadCache = { stamp: sStamp, messages: cloneMessages(aMessages) };
    return aMessages;
  }
  // The transcript stays authoritative for UI, exports, undo, and recovery indices.
  // Only use the model snapshot if the transcript prefix it represents is unchanged.
  async function readModelContext(aTranscript) {
    aTranscript ??= await read();
    try {
      const { length, digest, messages } = JSON.parse(await readFile(sModelContext, 'utf8')) ?? {};
      if (Number.isInteger(length) && length > 0 && length <= aTranscript.length &&
          Array.isArray(messages) && messages.length && digest === transcriptDigest(aTranscript.slice(0, length))) {
        return [...messages, ...aTranscript.slice(length)];
      }
    } catch (oError) {
      if (oError.code !== 'ENOENT' && !(oError instanceof SyntaxError)) throw oError;
    }
    return aTranscript;
  }
  function saveModelContext(aTranscript, aMessages) {
    return save({ length: aTranscript.length, digest: transcriptDigest(aTranscript), messages: aMessages }, sModelContext);
  }
  async function append(aNew) {
    await save([...(await read()), ...aNew]);
  }
  async function exclusive(fn) {
    const sName = `thinloop-session-${path.basename(sDirectory)}`;
    const oLock = createServer(oSocket => oSocket.destroy());
    oLock.listen(process.platform === 'win32' ? `\\\\.\\pipe\\${sName}` : path.join(tmpdir(), `${sName}.sock`));
    try { await once(oLock, 'listening'); } catch (oError) {
      if (oError.code === 'EADDRINUSE') throw Object.assign(new Error('This conversation already has a running turn.'), { code: 'TURN_BUSY' });
      throw oError;
    }
    try { return await fn(); } finally { await new Promise(resolve => oLock.close(resolve)); }
  }
  return {
    directory: sDirectory, workspace: sWorkspace, started: iStarted, read, append, replace: aMessages => save(aMessages), activeTurn,
    readModelContext, saveModelContext,
    remove: () => exclusive(() => rm(sDirectory, { recursive: true })),
    // Selection writes happen outside the turn lock, so preserve any existing
    // harness attribution instead of overwriting it with the running version.
    saveSelection: selection => (async () => {
      const oCurrent = JSON.parse(await readFile(path.join(sDirectory, 'workspace.json'), 'utf8').catch(() => ({})));
      await save({ workspace: sWorkspace, started: iStarted, harnessVersion: oCurrent.harnessVersion ?? sHarnessVersion, harness: oCurrent.harness, selection }, path.join(sDirectory, 'workspace.json'));
    })(),
    cancelRetry: id => exclusive(async () => {
      const marker = await activeTurn();
      if (marker?.id === id && marker.retryAt) {
        await append([{ role: 'assistant', content: 'Stopped by user.' }]);
        await rm(sActive);
      }
    }),
    turn: fn => exclusive(async () => {
      await save(await read(), sCheckpoint);
      await rm(sContextCheckpoint, { force: true });
      await rm(sActive, { force: true });
      return fn();
    }),
    workbenchTurn: (task, recoveryId, run) => exclusive(async () => {
      let messages = await read();
      let marker;
      let resume = Boolean(task.resume);
      if (recoveryId) {
        marker = await activeTurn();
        if (marker?.id !== recoveryId) return; // Another owner already handled this turn.
        if (marker.command !== undefined && messages.length <= marker.beforeShell) {
          if (marker.jobs?.length > 1) {
            const oByCall = new Map(marker.jobs.map(o => [o.id, o]));
            const aTools = [];
            for (const call of marker.batch[0].tool_calls) {
              const oJob = oByCall.get(call.id);
              if (!oJob) {
                aTools.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: 'Not executed before the workbench stopped.' }) });
                continue;
              }
              try {
                const oRes = await savedJobResult(path.join(sDirectory, 'jobs', oJob.jobId));
                aTools.push({ role: 'tool', tool_call_id: call.id, content: serializeShellResult(oRes) });
              } catch (cause) {
                const error = new Error(`Interrupted shell command; verify its outcome before continuing:\n${oJob.command}`, { cause });
                error.code = 'UNCERTAIN_COMMAND';
                throw error;
              }
            }
            await append([...marker.batch, ...aTools]);
          } else {
            let result;
            try { result = await savedJobResult(path.join(sDirectory, 'jobs', marker.jobId)); }
            catch (cause) {
              const error = new Error(`Interrupted shell command; verify its outcome before continuing:\n${marker.command}`, { cause });
              error.code = 'UNCERTAIN_COMMAND';
              throw error;
            }
            if (task.shell) {
              await append([{ role: 'user', content: task.task }, { role: 'assistant', shellOutput: true, content: JSON.stringify(result, null, 2) }]);
            } else {
              const batch = marker.batch;
              const remaining = batch[0].tool_calls.slice(batch.length - 1);
              // Only this job was launched. Let the model reconsider later calls after recovery.
              await append([...batch, ...remaining.map((call, i) => ({ role: 'tool', tool_call_id: call.id,
                content: serializeShellResult(i === 0 ? result : { error: 'Not executed before the workbench stopped.' }) }))]);
            }
          }
          messages = await read();
        }
        if (messages.length > marker.startLength) {
          if (messages.at(-1).role === 'assistant') {
            await rm(sActive);
            return messages.at(-1).content; // Final reply was committed before exit.
          }
          resume = true;
        }
      } else {
        await save(messages, sCheckpoint);
        await copyFile(sModelContext, sContextCheckpoint).catch(async error => {
          if (error.code !== 'ENOENT') throw error;
          await rm(sContextCheckpoint, { force: true });
        });
        marker = { id: randomUUID(), startLength: messages.length, task };
        await save(marker, sActive);
      }
      async function beforeShell(command, jobId, batch, beforeShellLength, jobs = null) {
        marker.command = command;
        marker.jobId = jobId;
        marker.batch = batch;
        if (jobs) marker.jobs = jobs; else delete marker.jobs;
        marker.beforeShell = Number.isInteger(beforeShellLength) ? beforeShellLength : (await read()).length;
        await save(marker, sActive);
      }
      let result;
      try { result = await run({ resume, beforeShell }); }
      catch (error) {
        if (error.code === 'RETRY_LATER') {
          marker.retryAt = Date.now() + 60000;
          await save(marker, sActive);
        } else {
          await rm(sActive, { force: true });
          // Keep failures next to the last message, not as model-visible replies.
          if (error.name !== 'AbortError') {
            const transcript = await read();
            if (transcript.length > marker.startLength) {
              transcript.at(-1).turnError = error.message;
              await save(transcript);
            }
          }
        }
        throw error;
      }
      await rm(sActive, { force: true });
      return result;
    }),
    hasCheckpoint: () => stat(sCheckpoint).then(() => true, () => false),
    undo: () => exclusive(async () => {
      try { await rename(sCheckpoint, sTranscript); invalidateCache(); } catch (oError) {
        if (oError.code === 'ENOENT') throw new Error('No turn checkpoint is available.');
        throw oError;
      }
      try { await rename(sContextCheckpoint, sModelContext); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await rm(sActive, { force: true });
    }),
    recordMeter: oMeter => appendFile(path.join(sDirectory, 'meters.jsonl'), `${JSON.stringify(oMeter)}\n`),
    recordTurn: oTurn => appendFile(path.join(sDirectory, 'turns.jsonl'), `${JSON.stringify(oTurn)}\n`),
    replaceTurns: aTurns => writeFile(path.join(sDirectory, 'turns.jsonl'), aTurns.map(oTurn => `${JSON.stringify(oTurn)}\n`).join(''), 'utf8')
  };
}

export async function sessionInfo(sDirectory) {
  let sWorkspace, selection, harnessVersion, harness;
  let iStarted = null;
  try {
    const oMeta = JSON.parse(await readFile(path.join(sDirectory, 'workspace.json'), 'utf8'));
    sWorkspace = oMeta.workspace;
    selection = oMeta.selection;
    harnessVersion = typeof oMeta.harnessVersion === 'string' && oMeta.harnessVersion ? oMeta.harnessVersion : null;
    harness = typeof oMeta.harness === 'string' && oMeta.harness ? oMeta.harness : null;
    if (Number.isFinite(oMeta.started)) iStarted = oMeta.started;
  } catch (oError) {
    if (oError.code !== 'ENOENT') throw oError;
    const aMessages = JSON.parse(await readFile(path.join(sDirectory, 'transcript.json'), 'utf8'));
    sWorkspace = /The current workspace is (.+?), the starting directory/.exec(aMessages[0]?.content)?.[1];
  }
  if (!sWorkspace || !path.isAbsolute(sWorkspace)) throw new Error('Session has no valid workspace.');
  const oStat = await stat(path.join(sDirectory, 'transcript.json'));
  const iBirth = oStat.birthtimeMs > 0 ? oStat.birthtimeMs : oStat.mtimeMs;
  return { workspace: sWorkspace, selection, harnessVersion, harness, updated: oStat.mtimeMs, started: iStarted ?? iBirth };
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
