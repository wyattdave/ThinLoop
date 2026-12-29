import { readdir, readFile, stat, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createPatch } from 'diff';

// Keep pre-command text in memory only. Persist patches, not workspace copies.
const skip = new Set(['.git', '.svn', '.hg', 'node_modules', '.venv', '.cache']);
const maxBytes = 1024 * 1024;
const maxConcurrency = 64;
// One bounded cache for the foreground worker. Always re-stat files so edits
// made between commands become the next baseline, not conversation changes.
let last;
const pendingChanges = new Map();

export async function flushPendingChanges(root) {
  const task = pendingChanges.get(root);
  if (task) await task;
}

export function scheduleRecordChanges(root, job, before) {
  const prev = pendingChanges.get(root) ?? Promise.resolve();
  const next = prev.then(() => recordChanges(root, job, before))
    .catch(error => console.warn(`Change tracking: ${error.message}`));
  pendingChanges.set(root, next);
  next.finally(() => { if (pendingChanges.get(root) === next) pendingChanges.delete(root); });
  return next;
}

export async function snapshot(root, job, previous = last?.root === root ? last.files : undefined) {
  const session = path.resolve(job, '../..');
  const excluded = new Set([session, path.dirname(session)]);
  const files = new Map();
  let budget = 48 * maxBytes;
  async function inspect(full, file) {
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) return;
    const stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const old = previous?.get(file);
    if (old?.stamp === stamp && (old.text === undefined || budget >= info.size)) {
      if (old.text !== undefined) budget -= info.size;
      files.set(file, old);
      return;
    }
    let text;
    if (info.size <= Math.min(maxBytes, budget)) {
      budget -= info.size;
      const data = await readFile(full).catch(() => null);
      if (data && !data.includes(0)) text = data.toString('utf8');
    }
    files.set(file, { stamp, text });
  }
  const pending = [];
  async function flushPending() {
    if (pending.length) await Promise.all(pending.splice(0));
  }
  async function walk(dir, prefix) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const subdirs = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const file = prefix + entry.name;
      if (entry.isSymbolicLink() || excluded.has(full)) continue;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) subdirs.push([full, file + '/']);
      } else if (entry.isFile()) {
        pending.push(inspect(full, file));
        if (pending.length >= maxConcurrency) await flushPending();
      }
    }
    if (subdirs.length) {
      for (let i = 0; i < subdirs.length; i += 8) {
        await Promise.all(subdirs.slice(i, i + 8).map(([full, nextPrefix]) => walk(full, nextPrefix)));
      }
    }
  }
  await walk(root, '');
  await flushPending();
  last = { root, files };
  return files;
}

export async function recordChanges(root, job, before) {
  const after = await snapshot(root, job, before);
  const changes = [];
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(file), b = after.get(file);
    if (a && b && (a.stamp === b.stamp || (a.text !== undefined && a.text === b.text))) continue;
    const status = !a ? 'Added' : !b ? 'Deleted' : 'Modified';
    const binary = (a && a.text === undefined) || (b && b.text === undefined);
    const patch = binary ? null : createPatch(file, a?.text ?? '', b?.text ?? '', '', '', { context: 3, maxEditLength: 2000, timeout: 150 });
    changes.push({ file, status, patch: patch || 'Preview unavailable for binary or large changes.' });
  }
  if (!changes.length) return;
  await writeFile(path.join(job, 'changes.tmp'), JSON.stringify({ time: Date.now(), changes }));
  await rename(path.join(job, 'changes.tmp'), path.join(job, 'changes.json'));
}

export async function conversationChanges(session, file, { recordsOnly = false } = {}) {
  if (session.workspace) await flushPendingChanges(session.workspace);
  const jobs = path.join(session.directory, 'jobs');
  const records = [];
  const names = new Set();
  for (const entry of await readdir(jobs, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    try {
      const recordFile = path.join(jobs, entry.name, 'changes.json');
      if (recordsOnly) {
        await stat(recordFile);
        records.push(entry.name);
        continue;
      }
      const record = JSON.parse(await readFile(recordFile, 'utf8'));
      if (file) records.push({ time: record.time, changes: record.changes.filter(change => change.file === file) });
      else for (const change of record.changes) names.add(change.file);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (recordsOnly) return records;
  return file ? records.sort((a, b) => a.time - b.time).flatMap(record => record.changes) : [...names].sort();
}

export async function conversationChangeStats(session) {
  if (session.workspace) await flushPendingChanges(session.workspace);
  const sJobs = path.join(session.directory, 'jobs');
  const aRecords = [];
  for (const oEntry of await readdir(sJobs, { withFileTypes: true }).catch(() => [])) {
    if (!oEntry.isDirectory()) continue;
    try {
      const oRecord = JSON.parse(await readFile(path.join(sJobs, oEntry.name, 'changes.json'), 'utf8'));
      if (Array.isArray(oRecord?.changes)) aRecords.push({ time: oRecord.time ?? 0, changes: oRecord.changes });
    } catch (oError) { if (oError.code !== 'ENOENT') throw oError; }
  }
  aRecords.sort((a, b) => a.time - b.time);
  const oByFile = new Map();
  let iRowsAdded = 0;
  let iRowsDeleted = 0;
  for (const oRecord of aRecords) {
    for (const oChange of oRecord.changes) {
      const sPrev = oByFile.get(oChange.file);
      if (!sPrev) oByFile.set(oChange.file, oChange.status);
      else if (sPrev === 'Added' && oChange.status === 'Deleted') oByFile.delete(oChange.file);
      else if (sPrev === 'Deleted' && oChange.status === 'Added') oByFile.set(oChange.file, 'Modified');
      else if (oChange.status === 'Deleted') oByFile.set(oChange.file, 'Deleted');
      if (typeof oChange.patch === 'string' && oChange.patch.includes('@@')) {
        for (const sLine of oChange.patch.split(/\r?\n/)) {
          if (sLine.startsWith('+') && !sLine.startsWith('+++')) iRowsAdded++;
          else if (sLine.startsWith('-') && !sLine.startsWith('---')) iRowsDeleted++;
        }
      }
    }
  }
  let iAdded = 0, iEdited = 0, iDeleted = 0;
  for (const sStatus of oByFile.values()) {
    if (sStatus === 'Added') iAdded++;
    else if (sStatus === 'Deleted') iDeleted++;
    else iEdited++;
  }
  return { added: iAdded, edited: iEdited, deleted: iDeleted, rowsAdded: iRowsAdded, rowsDeleted: iRowsDeleted, available: true };
}
