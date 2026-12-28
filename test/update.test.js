import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, runGlobalUpdate, updateStatus } from '../web/update.js';
import { fileURLToPath } from 'node:url';

const globalPrefix = 'file:///C:/alternate%20npm';
const globalModule = `${globalPrefix}/node_modules/@wyattdave/thinloop/web/update.js`;
const inspectShim = async () => ({ isFile: () => true });

test('version comparison only flags genuinely newer releases', () => {
  assert.equal(isNewer('0.8.0', '0.7.0'), true);
  assert.equal(isNewer('1.0.0', '0.9.9'), true);
  assert.equal(isNewer('0.7.0', '0.7.0'), false);
  assert.equal(isNewer('0.7.0', '0.8.0'), false);
  assert.equal(isNewer('0.10.0', '0.9.0'), true);
});

test('prereleases follow npm version precedence', () => {
  assert.equal(isNewer('0.12.2-test.0', '0.12.1'), true);
  assert.equal(isNewer('0.12.2-test.10', '0.12.2-test.9'), true);
  assert.equal(isNewer('0.12.2-test.9', '0.12.2-test.10'), false);
  assert.equal(isNewer('0.12.2', '0.12.2-test.10'), true);
  assert.equal(isNewer('0.12.2-test.10', '0.12.2'), false);
  assert.equal(isNewer('0.12.2+build.2', '0.12.2+build.1'), false);
  assert.equal(isNewer(null, '0.12.2'), false);
  assert.equal(isNewer('0.12.2', 'unknown'), false);
});

test('the same registry advertises a prerelease only to Early Release installs', async () => {
  const fetchImpl = async () => Response.json({ 'dist-tags': { latest: '0.12.1', test: '0.12.2-test.1' } });
  const stable = await updateStatus('0.12.1', { fetchImpl });
  const preview = await updateStatus('0.12.1', { fetchImpl, channel: 'test' });
  const nextPreview = await updateStatus('0.12.2-test.0', { fetchImpl, channel: 'test' });
  assert.equal(stable.latest, '0.12.1');
  assert.equal(stable.upToDate, true);
  assert.equal(preview.latest, '0.12.2-test.1');
  assert.equal(preview.upToDate, false);
  assert.equal(nextPreview.upToDate, false);
});

test('update status reads dist-tags and detects the install kind', async () => {
  const oGlobal = await updateStatus('0.8.0', {
    fetchImpl: async sUrl => {
      assert.equal(sUrl, 'https://registry.npmjs.org/@wyattdave/thinloop');
      return Response.json({
        'dist-tags': { latest: '0.9.0' },
        versions: { '0.9.0': { dist: { tarball: 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.9.0.tgz' } } }
      });
    },
    selfUrl: globalModule, inspect: inspectShim
  });
  assert.deepEqual(oGlobal, { current: '0.8.0', channel: 'stable', latest: '0.9.0',
    tarball: 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.9.0.tgz',
    upToDate: false, install: 'global',
    npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop' });

  const oNpx = await updateStatus('0.8.0', {
    fetchImpl: async () => Response.json({ 'dist-tags': { latest: '0.8.0' } }),
    run: async () => { throw new Error('not found'); }
  });
  assert.equal(oNpx.upToDate, true);
  assert.equal(oNpx.install, 'source');

  // A copy running from the npx cache stays an npx run even when a global
  // install also exists: restarting re-enters the same cache.
  const oNpxCache = await updateStatus('0.8.0', {
    fetchImpl: async () => Response.json({ 'dist-tags': { latest: '0.9.0' } }),
    run: async () => ({ stdout: 'C:\\tools\\thinloop.cmd\r\n' }),
    selfUrl: 'file:///C:/Users/x/AppData/Local/npm-cache/_npx/a1b2c3/node_modules/@wyattdave/thinloop/web/update.js'
  });
  assert.equal(oNpxCache.upToDate, false);
  assert.equal(oNpxCache.install, 'npx');

  const oOffline = await updateStatus('0.8.0', {
    fetchImpl: async () => new Response('unavailable', { status: 503 }),
    run: async () => { throw new Error('not found'); }
  });
  assert.equal(oOffline.latest, null);
  assert.equal(oOffline.upToDate, null); // Unknown, not silently up to date.
});

test('the global update runs npm against the scoped package', async () => {
  const aRuns = [];
  const sStdout = await runGlobalUpdate(async (sExe, aArgs, oOptions) => {
    assert.equal(oOptions.env.npm_config_prefix, fileURLToPath(globalPrefix));
    aRuns.push([sExe, aArgs, oOptions.windowsHide]);
    return { stdout: 'added 1 package' };
  }, globalModule, inspectShim);
  // npm must run through cmd.exe: spawning the npm.cmd shim directly fails
  // with EINVAL on Windows Node.
  assert.match(aRuns[0][0], /system32\\cmd\.exe$/i);
  assert.deepEqual(aRuns[0][1], ['/d', '/s', '/c', 'npm install --global @wyattdave/thinloop@latest']);
  assert.equal(aRuns[0][2], true);
  assert.match(sStdout, /added 1 package/);
});

test('the global update waits for the tarball to propagate before running npm', async () => {
  let iProbes = 0;
  let iNpmCalls = 0;
  const sTarball = 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.10.4.tgz';
  const sStdout = await runGlobalUpdate(async () => {
    iNpmCalls++;
    return { stdout: 'added 1 package' };
  }, globalModule, inspectShim, {
    tarball: sTarball,
    sleep: async () => {},
    fetchImpl: async (sUrl, oInit) => {
      assert.equal(sUrl, sTarball);
      assert.equal(oInit.method, 'HEAD');
      iProbes++;
      return new Response('', { status: iProbes < 3 ? 404 : 200 });
    }
  });
  assert.equal(iProbes, 3);
  assert.equal(iNpmCalls, 1);
  assert.match(sStdout, /added 1 package/);
});

test('the global update aborts before npm if the tarball keeps returning 404', async () => {
  let iNpmCalls = 0;
  await assert.rejects(() => runGlobalUpdate(async () => {
    iNpmCalls++;
    return { stdout: '' };
  }, globalModule, inspectShim, {
    tarball: 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.10.4.tgz',
    sleep: async () => {},
    fetchImpl: async () => new Response('', { status: 404 })
  }), /still propagating on npm/i);
  assert.equal(iNpmCalls, 0);
});

test('the global update retries transient 404 or EPERM failures and formats the error', async () => {
  let iAttempts = 0;
  const sStdout = await runGlobalUpdate(async () => {
    iAttempts++;
    if (iAttempts < 2) {
      const oErr = new Error('Command failed');
      oErr.stderr = 'npm warn cleanup EPERM\nnpm error code E404\nnpm error 404 Not Found';
      throw oErr;
    }
    return { stdout: 'updated' };
  }, globalModule, inspectShim, { sleep: async () => {}, retries: 3 });
  assert.equal(iAttempts, 2);
  assert.equal(sStdout, 'updated');

  await assert.rejects(() => runGlobalUpdate(async () => {
    const oErr = new Error('Command failed');
    oErr.stderr = 'npm warn cleanup EPERM\nnpm error code E404\nnpm error 404 Not Found';
    throw oErr;
  }, globalModule, inspectShim, { sleep: async () => {}, retries: 2 }), /still propagating on npm/i);

  await assert.rejects(() => runGlobalUpdate(async () => {
    const oErr = new Error('Command failed');
    oErr.stderr = 'npm error code EPERM\nnpm error syscall rmdir';
    throw oErr;
  }, globalModule, inspectShim, { sleep: async () => {}, retries: 2 }), /EPERM\/EBUSY/i);
});

test('early release status reads the test dist-tag and installs it', async () => {
  const oStatus = await updateStatus('0.11.13', {
    channel: 'test',
    fetchImpl: async sUrl => {
      assert.equal(sUrl, 'https://registry.npmjs.org/@wyattdave/thinloop');
      return Response.json({
        'dist-tags': { latest: '0.11.13', test: '0.12.0' },
        versions: { '0.12.0': { dist: { tarball: 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.12.0.tgz' } } }
      });
    },
    selfUrl: globalModule, inspect: inspectShim
  });
  assert.deepEqual(oStatus, { current: '0.11.13', channel: 'test', latest: '0.12.0',
    tarball: 'https://registry.npmjs.org/@wyattdave/thinloop/-/thinloop-0.12.0.tgz',
    upToDate: false, install: 'global', npmUrl: 'https://www.npmjs.com/package/@wyattdave/thinloop' });

  // A missing test tag is unknown, not silently up to date.
  const oMissing = await updateStatus('0.11.13', {
    channel: 'test',
    fetchImpl: async () => Response.json({ 'dist-tags': { latest: '0.11.13' } }),
    selfUrl: globalModule, inspect: inspectShim
  });
  assert.equal(oMissing.latest, null);
  assert.equal(oMissing.upToDate, null);

  // An older test tag never downgrades an Early Release install.
  const oOlder = await updateStatus('0.12.0', {
    channel: 'test',
    fetchImpl: async () => Response.json({ 'dist-tags': { latest: '0.13.0', test: '0.11.13' } }),
    selfUrl: globalModule, inspect: inspectShim
  });
  assert.equal(oOlder.upToDate, true);

  let sInstalledTag = '';
  const sStdout = await runGlobalUpdate(async (sExe, aArgs) => {
    sInstalledTag = aArgs[3];
    return { stdout: 'added 1 package' };
  }, globalModule, inspectShim, { tag: 'test' });
  assert.match(sInstalledTag, /@wyattdave\/thinloop@test$/);
  assert.match(sStdout, /added 1 package/);
});
