import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { uninstallThinloop } from '../core/uninstall.js';

test('uninstall removes the shortcut, harness home and portable git after confirmation', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-uninstall-'));
  t.after(() => rm(sTemp, { recursive: true, force: true }));
  const sHome = path.join(sTemp, 'home');
  const sPortable = path.join(sTemp, 'Local', 'thinloop');
  await mkdir(path.join(sHome, 'sessions'), { recursive: true });
  await mkdir(path.join(sHome, 'skills'), { recursive: true });
  await writeFile(path.join(sHome, 'config.json'), '{}');
  await mkdir(sPortable, { recursive: true });
  await writeFile(path.join(sPortable, 'bash.exe'), 'fixture');
  const aLog = [];
  const oResult = await uninstallThinloop({ home: sHome, portableRoot: sPortable,
    removeShortcut: async () => { await rm(path.join(sTemp, 'ThinLoop.lnk'), { force: true }); },
    log: sMessage => aLog.push(sMessage), confirm: async () => true });
  assert.deepEqual(oResult, { removed: ['shortcut', 'home', 'portable'], failed: [] });
  await assert.rejects(stat(sHome), oError => oError.code === 'ENOENT');
  await assert.rejects(stat(sPortable), oError => oError.code === 'ENOENT');
  // The plan names every location, and the final step is the npm removal.
  assert.ok(aLog.some(s => s.includes(sHome) && s.includes('conversation')));
  assert.ok(aLog.some(s => s.includes('npm uninstall -g @wyattdave/thinloop')));
  assert.ok(aLog.some(s => s.includes('edge://apps')));
});

test('uninstall without confirmation deletes nothing', async t => {
  const sTemp = await mkdtemp(path.join(os.tmpdir(), 'thinloop-uninstall-'));
  t.after(() => rm(sTemp, { recursive: true, force: true }));
  const sHome = path.join(sTemp, 'home');
  await mkdir(sHome, { recursive: true });
  await writeFile(path.join(sHome, 'config.json'), '{}');
  const aShortcuts = [];
  const oResult = await uninstallThinloop({ home: sHome, portableRoot: path.join(sTemp, 'missing'),
    removeShortcut: async () => { aShortcuts.push('removed'); },
    log: () => {}, confirm: async () => false });
  assert.deepEqual(oResult, { cancelled: true });
  assert.deepEqual(aShortcuts, []);
  assert.equal((await stat(sHome)).isDirectory(), true);
});
