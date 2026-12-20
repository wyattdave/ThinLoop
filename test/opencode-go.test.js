import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { clearGoAuth, goLogin, goSaveApiKey, goToken, opencodeGoAdapter, readGoAuth } from '../providers/opencode-go.js';
import { saveCredentials } from '../providers/codex-auth.js';
import { providerRegistry } from '../providers/registry.js';
import { shellTool } from '../tools/shell.js';

function aclProtected(sFile) {
  return execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `$a=[IO.File]::GetAccessControl('${sFile.replaceAll("'", "''")}'); $r=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); $a.AreAccessRulesProtected -and $r.Count -eq 1 -and $r[0].IdentityReference.Value -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`], { encoding: 'utf8' }).trim();
}

test('device PIN flow polls, verifies /v1/models and stores an ACL-protected namespaced entry', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-go-device-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  await saveCredentials({ accessToken: 'codex-kept', refreshToken: 'codex-refresh' }, sHome);
  let iPolls = 0;
  const aCodes = [];
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    const oUrl = new URL(sUrl);
    assert.equal(oUrl.origin, 'https://opencode.ai');
    if (oUrl.pathname === '/zen/go/v1/models') {
      assert.equal(oInit.headers.Authorization, 'Bearer go-access');
      assert.equal(oInit.body, undefined);
      return Response.json({ data: [{ id: 'glm-4.7' }, { id: 'claude-sonnet-4-5' }] });
    }
    const oBody = JSON.parse(oInit.body);
    if (oUrl.pathname === '/console/auth/device/code') {
      assert.equal(oBody.client_id, 'thinloop');
      return Response.json({ device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: '/console/device',
        verification_uri_complete: '/console/device?user_code=ABCD-EFGH', interval: 1, expires_in: 600 });
    }
    if (oUrl.pathname === '/console/auth/device/token') {
      assert.equal(oBody.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
      assert.equal(oBody.device_code, 'dc');
      iPolls++;
      if (iPolls === 1) return Response.json({ error: 'authorization_pending' }, { status: 400 });
      return Response.json({ access_token: 'go-access', refresh_token: 'go-refresh', expires_in: 3600 });
    }
    throw new Error(`Unexpected OpenCode Go URL: ${oUrl.pathname}`);
  });
  const oResult = await goLogin(sHome, oCode => aCodes.push(oCode));
  assert.deepEqual(aCodes, [{ url: 'https://opencode.ai/console/device?user_code=ABCD-EFGH', code: 'ABCD-EFGH' }]);
  assert.deepEqual(oResult.models, ['glm-4.7', 'claude-sonnet-4-5']);
  const oFile = JSON.parse(await readFile(path.join(sHome, 'auth.json')));
  assert.equal(oFile.accessToken, 'codex-kept'); // The Codex entry survives the Go sign-in.
  assert.deepEqual(oFile['opencode-go'], { method: 'oauth', accessToken: 'go-access', refreshToken: 'go-refresh',
    expiresAt: oFile['opencode-go'].expiresAt });
  assert.ok(oFile['opencode-go'].expiresAt > Date.now());
  assert.equal(await goToken(sHome), 'go-access');
  assert.equal(aclProtected(path.join(sHome, 'auth.json')), 'True');
});

test('device flow surfaces slow_down, denial and expiry without crashing', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-go-errors-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  for (const [aSequence, sPattern] of [
    [['slow_down', 'slow_down', 'access_denied'], /denied/],
    [['expired_token'], /expired/]
  ]) {
    let iPolls = 0;
    t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
      const oUrl = new URL(sUrl);
      if (oUrl.pathname === '/console/auth/device/code') {
        return Response.json({ device_code: 'dc', user_code: 'PIN-1234', verification_uri: '/console/device', interval: 1, expires_in: 600 });
      }
      const sError = aSequence[Math.min(iPolls++, aSequence.length - 1)];
      return Response.json({ error: sError }, { status: 400 });
    });
    await assert.rejects(goLogin(sHome, () => {}), sPattern);
    assert.equal(await readGoAuth(sHome), null);
    t.mock.restoreAll();
  }
});

test('API key flow validates against /v1/models before saving and rejects invalid keys', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-go-key-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    assert.equal(new URL(sUrl).pathname, '/zen/go/v1/models');
    return oInit.headers.Authorization === 'Bearer good-key'
      ? Response.json({ data: [{ id: 'glm-4.7' }] })
      : new Response('denied', { status: 401 });
  });
  await assert.rejects(goSaveApiKey('bad-key', sHome), /HTTP 401/);
  await assert.rejects(goSaveApiKey('bad\nkey', sHome), /valid OpenCode Go API key/);
  assert.equal(await readGoAuth(sHome), null); // A rejected key never reaches auth.json.
  assert.deepEqual(await goSaveApiKey('good-key', sHome), ['glm-4.7']);
  assert.deepEqual(await readGoAuth(sHome), { method: 'api-key', apiKey: 'good-key' });
  assert.equal(await goToken(sHome), 'good-key');
});

test('expired OAuth tokens refresh; a refused refresh clears the entry to prompt re-auth', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-go-refresh-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  const oExpired = { 'opencode-go': { method: 'oauth', accessToken: 'stale', refreshToken: 'rt-1', expiresAt: Date.now() - 1000 } };
  await writeFile(path.join(sHome, 'auth.json'), JSON.stringify(oExpired));
  let sRefreshToken = 'rt-1';
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    const oBody = JSON.parse(oInit.body);
    assert.equal(oBody.grant_type, 'refresh_token');
    assert.equal(oBody.refresh_token, sRefreshToken);
    if (sRefreshToken === 'rt-1') return Response.json({ access_token: 'fresh', refresh_token: 'rt-2', expires_in: 3600 });
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  assert.equal(await goToken(sHome), 'fresh');
  assert.equal((await readGoAuth(sHome)).refreshToken, 'rt-2'); // Rotated grant persisted.
  await writeFile(path.join(sHome, 'auth.json'), JSON.stringify({ 'opencode-go': { ...oExpired['opencode-go'], refreshToken: 'rt-dead' } }));
  sRefreshToken = 'rt-dead';
  await assert.rejects(goToken(sHome), /Sign in again/);
  assert.equal(await readGoAuth(sHome), null); // Falls back to prompting a fresh sign-in.
});

test('adapter streams through the Go endpoint with the harness session header', async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-go-stream-'));
  t.after(() => rm(sHome, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(path.join(sHome, 'auth.json'), JSON.stringify({ 'opencode-go': { method: 'api-key', apiKey: 'key-x' } }));
  let oSeen;
  t.mock.method(globalThis, 'fetch', async (sUrl, oInit) => {
    if (new URL(sUrl).pathname.endsWith('/models')) {
      assert.equal(oInit.headers.Authorization, 'Bearer key-x');
      return Response.json({ data: [{ id: 'glm-4.7', capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } } }] });
    }
    oSeen = { url: new URL(sUrl), headers: oInit.headers, body: JSON.parse(oInit.body) };
    return new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const oAdapter = opencodeGoAdapter(sHome);
  assert.deepEqual(await oAdapter.models(), [{ id: 'glm-4.7', efforts: ['low', 'high', 'max'] }]);
  const aEvents = await Array.fromAsync(oAdapter.build('glm-4.7', 'max')
    .stream({ messages: [{ role: 'user', content: 'x' }], tools: [shellTool] }));
  assert.deepEqual(aEvents, [{ textDelta: 'hi' }]);
  assert.equal(oSeen.url.href, 'https://opencode.ai/zen/go/v1/chat/completions');
  assert.equal(oSeen.headers.Authorization, 'Bearer key-x');
  assert.ok(typeof oSeen.headers['x-opencode-session'] === 'string' && oSeen.headers['x-opencode-session'].length >= 8);
  assert.equal(oSeen.body.model, 'glm-4.7');
  assert.equal(oSeen.body.reasoning_effort, 'max');
  await clearGoAuth(sHome);
  assert.equal(await readGoAuth(sHome), null);
});

test('registry lists OpenCode Go and keeps the compatible profile CLI-only', () => {
  const oRegistry = providerRegistry({ provider: 'openai-responses' });
  const aVisible = oRegistry.list().filter(o => !o.hidden);
  assert.deepEqual(aVisible.map(o => o.id), ['openai-responses', 'copilot', 'opencode-go']);
  assert.ok(oRegistry.list().some(o => o.id === 'compatible' && o.hidden));
  assert.equal(aVisible.find(o => o.id === 'opencode-go').endpoint, 'https://opencode.ai');
});
