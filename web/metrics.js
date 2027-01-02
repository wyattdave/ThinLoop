import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { isSessionId, sessionInfo } from '../core/session.js';

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
async function readJson(file) {
  return parseJson(await readFile(file, 'utf8').catch(() => ''));
}
async function readRows(file) {
  return (await readFile(file, 'utf8').catch(() => '')).split('\n').map(parseJson)
    .filter(row => row && typeof row === 'object' && !Array.isArray(row));
}
function metric(value) { return Number.isFinite(value) && value >= 0 ? value : null; }
function identifier(value) { return typeof value === 'string' && value ? value : null; }

async function sessionMetrics(directory, conversation) {
  const { workspace: project, harnessVersion, harness } = await sessionInfo(directory);
  // A native ThinLoop conversation reports its version; imports report the origin harness.
  const origin = harnessVersion ? 'ThinLoop ' + harnessVersion : harness;
  const turns = (await readRows(path.join(directory, 'turns.jsonl'))).filter(turn => Number.isFinite(turn.finishedAt));
  const rows = new Map();
  function group(provider, model) {
    provider = identifier(provider);
    model = identifier(model);
    const key = JSON.stringify([provider, model]);
    if (!rows.has(key)) rows.set(key, { conversation, project, harness: identifier(origin), provider, model, turns: 0,
      inputTokens: null, outputTokens: null, cachedInputTokens: null, elapsedMs: null, created: 0, edited: 0, deleted: 0 });
    return rows.get(key);
  }
  function addTurn(row, turn) {
    row.turns++;
    for (const field of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'elapsedMs']) {
      const value = metric(turn[field]);
      if (value !== null) row[field] = (row[field] ?? 0) + value;
    }
  }
  const windows = turns.map(turn => {
    const row = turn.shell ? group(null, 'Local shell') : group(turn.provider, turn.model);
    const rawElapsed = metric(turn.elapsedMs ?? turn.meter?.elapsedMs);
    // Imported/legacy logs synthesize elapsedMs as wall-clock span between user turns
    // (finishedAt - startedAt with meter === null), which includes hours/days of idle wait.
    const isIdleSpan = turn.meter === null && rawElapsed !== null &&
      Number.isFinite(turn.startedAt) && rawElapsed === (turn.finishedAt - turn.startedAt);
    const elapsedMs = isIdleSpan ? null : rawElapsed;
    // Old workbench turns may have startedAt set to the time they entered the queue.
    const startedAt = turn.executionStartedAt ?? (elapsedMs > 0 && !turn.shell
      ? Math.max(turn.startedAt ?? 0, turn.finishedAt - elapsedMs) : turn.startedAt);
    addTurn(row, { inputTokens: turn.inputTokens ?? turn.meter?.inputTokens,
      outputTokens: turn.outputTokens ?? turn.meter?.outputTokens,
      cachedInputTokens: turn.cachedInputTokens ?? turn.meter?.cachedInputTokens,
      elapsedMs });
    return { startedAt, finishedAt: turn.finishedAt, row };
  }).sort((a, b) => b.startedAt - a.startedAt);
  // Older sessions may only have meters. They have no reliable per-turn model attribution.
  if (!turns.length) {
    const meters = await readRows(path.join(directory, 'meters.jsonl'));
    meters.forEach(meter => addTurn(group(null, null), meter));
    if (!meters.length) {
      const transcript = await readJson(path.join(directory, 'transcript.json'));
      if (Array.isArray(transcript) && transcript.some(message => message?.role === 'user')) group(null, null);
    }
  }
  const jobs = path.join(directory, 'jobs');
  const entries = await readdir(jobs, { withFileTypes: true }).catch(() => []);
  // A change is assigned only if its log timestamp falls inside a recorded turn.
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const record = await readJson(path.join(jobs, entry.name, 'changes.json'));
    if (!Array.isArray(record?.changes)) continue;
    let row;
    for (const change of record.changes) {
      const field = change?.status === 'Added' ? 'created' : change?.status === 'Modified' ? 'edited' : change?.status === 'Deleted' ? 'deleted' : null;
      if (!field) continue;
      row ??= windows.find(turn => record.time >= turn.startedAt && record.time <= turn.finishedAt)?.row ?? group(null, null);
      row[field]++;
    }
  }
  return [...rows.values()];
}

export async function readUsageMetrics(sessions) {
  const entries = await readdir(sessions, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const ids = entries.filter(entry => entry.isDirectory() && isSessionId(entry.name)).map(entry => entry.name).sort();
  const results = [];
  // Keep file I/O bounded even when the workbench has years of sessions.
  for (let offset = 0; offset < ids.length; offset += 12) {
    const batch = await Promise.all(ids.slice(offset, offset + 12).map(id =>
      sessionMetrics(path.join(sessions, id), id).catch(() => [])));
    batch.forEach(rows => results.push(...rows));
  }
  return results;
}
