import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDraftRows, compareInboxRows } from '../web/public/mailbox.js';

test('inbox groups by pin, unread, credit wait, running and read before sorting by response time', () => {
  const row = (id, status, lastResponseAt, updated = lastResponseAt) => ({ id, status, lastResponseAt, updated, created: 1 });
  const rows = [
    row('read-older', 'Completed', 3, 99), row('running-older', 'Stopping', 5), row('wait-older', 'Waiting for credits', 6),
    row('unread-older', 'Completed', 9, 99), row('pin-older', 'Failed', 7, 99), row('read-newer', 'Completed', 10),
    row('running-newer', 'Running in another workbench', 8), row('wait-newer', 'Waiting for credits', 12),
    row('unread-newer', 'Completed', 11), row('pin-newer', 'Working', 8), { ...row('no-reply', 'Working', null, 100), created: 99 }
  ];
  const pins = new Set(['pin-newer', 'pin-older']);
  rows.sort((a, b) => compareInboxRows(a, b, pins, chat => chat.id.startsWith('unread-')));
  assert.deepEqual(rows.map(chat => chat.id), ['pin-newer', 'pin-older', 'unread-newer', 'unread-older', 'wait-newer',
    'wait-older', 'running-newer', 'running-older', 'no-reply', 'read-newer', 'read-older']);
});

test('drafts sort by next scheduled start, then unscheduled drafts by last edit', () => {
  const rows = [{ key: 'far', runAt: 100, updated: 99 }, { key: 'old', updated: 10 }, { key: 'new', updated: 25 },
    { key: 'near', runAt: 60, updated: 5 }, { key: 'other', runAt: 60, updated: 1 }];
  assert.deepEqual(rows.sort(compareDraftRows).map(draft => draft.key), ['near', 'other', 'far', 'new', 'old']);
});
