import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { installGitBash } from '../tools/setup-gitbash.js';

test('PortableGit install downloads, extracts and pins gitBashPath in config', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-gitbash-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const sTarget = path.join(sHome, 'PortableGit');
  const aFetches = [];
  const fetchImpl = async sUrl => {
    aFetches.push(String(sUrl));
    if (String(sUrl).includes('api.github.com')) {
      return Response.json({ assets: [{ name: 'PortableGit-2.99.0.2-64-bit.7z.exe', browser_download_url: 'https://example.test/portable-git.exe' }] });
    }
    return new Response('sfx-bytes');
  };
  const aRuns = [];
  const oResult = await installGitBash(sHome, { fetchImpl, run: async (sExe, aArgs) => {
    aRuns.push([sExe, aArgs]);
    // Simulate the self-extracting archive creating a portable install.
    assert.match(aArgs[0], new RegExp(`^-o${sTarget.replaceAll('\\', '\\\\')}`));
    assert.equal(aArgs[1], '-y');
    await mkdir(path.join(sTarget, 'bin'), { recursive: true });
    await writeFile(path.join(sTarget, 'bin', 'bash.exe'), 'stub');
    return { stdout: '' };
  }, target: sTarget });
  assert.equal(aFetches.at(-1), 'https://example.test/portable-git.exe');
  assert.equal(aRuns.length, 1);
  assert.equal(path.relative(sTarget, path.dirname(oResult.bashPath)), 'bin');
  assert.equal(JSON.parse(await readFile(path.join(sHome, 'config.json'), 'utf8')).gitBashPath, oResult.bashPath);
  await assert.rejects(stat(path.join(sHome, 'gitbash-download.tmp')), oError => oError.code === 'ENOENT'); // No leftover installer.
});

test('a failed extraction reports clearly and leaves no installer behind', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-gitbash-fail-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const fetchImpl = async sUrl => String(sUrl).includes('api.github.com')
    ? Response.json({ assets: [{ name: 'PortableGit-2.99.0-64-bit.7z.exe', browser_download_url: 'https://example.test/pg.exe' }] })
    : new Response('sfx-bytes');
  await assert.rejects(installGitBash(sHome, { fetchImpl,
    run: async () => { throw new Error('exit 2'); }, target: path.join(sHome, 'out') }), /exit 2/);
  await assert.rejects(stat(path.join(sHome, 'gitbash-download.tmp')), oError => oError.code === 'ENOENT');
});
