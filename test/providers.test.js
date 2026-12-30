import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { responsesProvider } from '../providers/responses.js';
import { compatibleProvider } from '../providers/compatible.js';
import { saveCredentials, login, credentials } from '../providers/codex-auth.js';
import { shellTool } from '../tools/shell.js';

test('Codex maps transcript, tool calls and usage across Responses SSE', async t => {
  t.mock.method(globalThis, 'fetch', async (sUrl, oRequest) => {
    assert.equal(new URL(sUrl).hostname, 'chatgpt.com');
    const oBody = JSON.parse(oRequest.body);
    assert.equal(oBody.tools[0].name, 'shell');
    assert.equal(oBody.instructions, 'runtime');
    assert.deepEqual(oBody.reasoning, { summary: 'auto' });
    assert.equal(oBody.input.at(-1).type, 'function_call_output');
    const aEvents = [
      { type: 'response.reasoning_summary_text.delta', delta: 'Checking the workspace.' },
      { type: 'response.output_text.delta', delta: 'hello' },
      { type: 'response.output_item.done', item: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'second' } },
      { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 9, input_tokens_details: { cached_tokens: 8 } } } }
    ];
    return new Response(aEvents.map(o => `data: ${JSON.stringify(o)}\n\n`).join(''));
  });
  const oProvider = responsesProvider('test', async () => ({ accessToken: 'fixture' }), { supportsSummary: true });
  const aEvents = await Array.fromAsync(oProvider.stream({
    messages: [{ role: 'system', content: 'runtime' }, { role: 'user', content: 'test' },
      { role: 'assistant', tool_calls: [{ id: 'first', function: { name: 'powershell', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'first', content: '{}' }], tools: [shellTool], showSummary: true
  }));
  assert.deepEqual(aEvents.shift(), { summaryDelta: 'Checking the workspace.' });
  assert.equal(aEvents[0].textDelta, 'hello');
  assert.equal(aEvents[1].toolCall.id, 'second');
  assert.deepEqual(aEvents[2].usage, { prompt_tokens: 12, completion_tokens: 9, cached_tokens: 8 });
});

test('Copilot rejects nonlocal endpoints before fetch', async () => {
  const oProvider = compatibleProvider({ localOnly: true, apiBase: 'https://example.com/v1', model: 'test' });
  await assert.rejects(Array.fromAsync(oProvider.stream({ messages: [], tools: [] })), /loopback/);
});

test('device sign-in persists and refreshes a rotating grant without a vendor agent', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-oauth-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  const aGrants = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (sUrl, oRequest) => {
    const { hostname, pathname } = new URL(sUrl);
    assert.equal(hostname, 'auth.openai.com');
    if (pathname.endsWith('/usercode')) return Response.json({ user_code: 'TEST', device_auth_id: 'test-device', interval: '1' });
    if (pathname.endsWith('/deviceauth/token')) return Response.json({ authorization_code: 'fixture', code_verifier: 'fixture' });
    assert.equal(pathname, '/oauth/token');
    const sGrant = oRequest.body.get('grant_type');
    aGrants.push(sGrant);
    const bRefresh = sGrant === 'refresh_token';
    if (bRefresh) assert.equal(oRequest.body.get('refresh_token'), 'initial');
    const oClaims = { exp: Math.floor(Date.now() / 1000) + (bRefresh ? 3600 : 1),
      'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } };
    return Response.json({ access_token: `fixture.${Buffer.from(JSON.stringify(oClaims)).toString('base64url')}.fixture`,
      refresh_token: bRefresh ? 'rotated' : 'initial' });
  });
  await login(sHome);
  assert.equal((await credentials(sHome)).refreshToken, 'rotated');
  assert.equal((await credentials(sHome)).accountId, 'test-account');
  assert.deepEqual(aGrants, ['authorization_code', 'refresh_token']);
});

test('saved credentials have a protected user-only ACL', { skip: process.platform !== 'win32' }, async t => {
  const sHome = await mkdtemp(path.join(os.tmpdir(), 'thinloop-auth-'));
  t.after(() => rm(sHome, { recursive: true, force: true }));
  await saveCredentials({ accessToken: 'fixture' }, sHome);
  const sFile = path.join(sHome, 'auth.json');
  assert.equal(JSON.parse(await readFile(sFile)).accessToken, 'fixture');
  const sAcl = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `$a=[IO.File]::GetAccessControl('${sFile.replaceAll("'", "''")}'); $r=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); $a.AreAccessRulesProtected -and $r.Count -eq 1 -and $r[0].IdentityReference.Value -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`], { encoding: 'utf8' });
  assert.equal(sAcl.trim(), 'True');
});

test('text-only model can continue image history without modifying it or dropping fresh images', async t => {
  const { executeTurn } = await import('../core/loop.js');
  const image = { url: 'data:image/png;base64,AAAA' };
  const history = [{ role: 'user', content: 'Look at @image-1', images: [image] }];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    const { messages } = JSON.parse(request.body);
    requests.push(messages);
    if (messages.some(m => Array.isArray(m.content))) {
      return Response.json({ error: { message: "Upstream request failed: [invalid_request_error] messages.content.type is invalid, allowed values: ['text'] (request_id: gw-test)" } }, { status: 400 });
    }
    return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n');
  });
  const options = {
    provider: compatibleProvider({ apiBase: 'https://example.invalid', model: 'text' }),
    backend: { kind: 'bash' }, onText() {}, onMeter() {}, task: 'Continue',
    session: { read: async () => structuredClone(history), append: async batch => history.push(...batch), recordMeter() {} }
  };
  await executeTurn(options);
  assert.equal(requests.length, 2);
  const userMessages = requests[1].filter(message => message.role === 'user');
  assert.match(userMessages[0].content, /Look at @image-1.*\n.*unavailable/);
  assert.equal(userMessages[1].content, 'Continue');
  assert.deepEqual(history[0].images, [image]);
  assert.equal(history.at(-1).content, 'Done');
  await assert.rejects(executeTurn({ ...options, userContent: { content: 'New image', images: [image] } }), /vision model/);
  assert.equal(requests.length, 3);
});
