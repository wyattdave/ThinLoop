import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { ensureGh, findGh, installGh } from '../tools/setup-gh.js';

test('GitHub CLI install downloads, extracts and pins ghPath in config', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-gh-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const sTarget = path.join(sHome, 'gh');
  const aFetches = [];
  const fetchImpl = async sUrl => {
    aFetches.push(String(sUrl));
    if (String(sUrl).includes('api.github.com')) {
      return Response.json({ assets: [
        { name: 'gh_2.108.0_windows_arm64.zip', browser_download_url: 'https://example.test/gh-arm64.zip' },
        { name: 'gh_2.108.0_windows_amd64.zip', browser_download_url: 'https://example.test/gh-amd64.zip' }
      ] });
    }
    return new Response('zip-bytes');
  };
  const aLogs = [];
  const oResult = await installGh(sHome, {
    fetchImpl, arch: 'x64', target: sTarget, log: s => aLogs.push(s),
    run: async (sExe, aArgs) => {
      assert.equal(sExe, 'powershell.exe');
      assert.equal(aArgs[1], '-EncodedCommand');
      const sDecoded = Buffer.from(aArgs[2], 'base64').toString('utf16le');
      assert.ok(sDecoded.includes('Expand-Archive'));
      assert.ok(sDecoded.includes(sTarget));
      await mkdir(path.join(sTarget, 'bin'), { recursive: true });
      await writeFile(path.join(sTarget, 'bin', 'gh.exe'), 'stub');
      return { stdout: '' };
    }
  });
  assert.equal(aFetches.at(-1), 'https://example.test/gh-amd64.zip');
  assert.equal(oResult.ghPath, path.join(sTarget, 'bin', 'gh.exe'));
  assert.equal(JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8')).ghPath, oResult.ghPath);
  assert.ok(aLogs.some(s => s.includes('Downloading')));
  await assert.rejects(stat(path.join(sHome, 'gh-download.zip')), oError => oError.code === 'ENOENT');
});

test('a failed GitHub CLI extraction leaves no archive behind', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-gh-fail-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const fetchImpl = async sUrl => String(sUrl).includes('api.github.com')
    ? Response.json({ assets: [{ name: 'gh_2.108.0_windows_amd64.zip', browser_download_url: 'https://example.test/gh.zip' }] })
    : new Response('zip-bytes');
  await assert.rejects(installGh(sHome, {
    fetchImpl, arch: 'x64', target: path.join(sHome, 'out'),
    run: async () => { throw new Error('extract boom'); }
  }), /extract boom/);
  await assert.rejects(stat(path.join(sHome, 'gh-download.zip')), oError => oError.code === 'ENOENT');
});

test('findGh prefers config path, then local portable install, then PATH', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-find-gh-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const sTarget = path.join(sHome, 'gh');
  const sPathGh = path.join(sHome, 'path-gh.exe');
  await writeFile(sPathGh, 'stub');
  const where = async () => ({ stdout: `${sPathGh}\r\n` });

  // Only on PATH
  assert.equal(await findGh(sHome, { target: sTarget, where }), sPathGh);

  // Portable install takes precedence over PATH
  const sLocalGh = path.join(sTarget, 'bin', 'gh.exe');
  await mkdir(path.dirname(sLocalGh), { recursive: true });
  await writeFile(sLocalGh, 'stub');
  assert.equal(await findGh(sHome, { target: sTarget, where }), sLocalGh);

  // Pinned config path takes precedence over both
  const sPinned = path.join(sHome, 'pinned-gh.exe');
  await writeFile(sPinned, 'stub');
  await writeFile(path.join(sHome, 'config.json'), JSON.stringify({ ghPath: sPinned }));
  assert.equal(await findGh(sHome, { target: sTarget, where }), sPinned);

  // ensureGh skips downloading when found
  assert.equal(await ensureGh(sHome, {
    target: sTarget, where,
    fetchImpl: () => { throw new Error('should not fetch'); }
  }), sPinned);
});
