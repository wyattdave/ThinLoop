export const runningStatuses = ['Working', 'Stopping', 'Running in another workbench'];

export function compareInboxRows(a, b, pins, isUnread) {
  const group = row => pins.has(row.id) ? 0 : isUnread(row) ? 1 : row.status === 'Waiting for credits' ? 2 :
    runningStatuses.includes(row.status) ? 3 : 4;
  return group(a) - group(b) || (b.lastResponseAt ?? 0) - (a.lastResponseAt ?? 0) || (b.created ?? 0) - (a.created ?? 0);
}

export function compareDraftRows(a, b) {
  return Number(Boolean(b.runAt)) - Number(Boolean(a.runAt)) ||
    (a.runAt && b.runAt ? a.runAt - b.runAt : 0) || (b.updated ?? 0) - (a.updated ?? 0);
}
