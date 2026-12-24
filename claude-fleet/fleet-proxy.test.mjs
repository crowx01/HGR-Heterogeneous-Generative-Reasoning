import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 20000 + (process.pid % 20000);
let proxy, home;

const call = (path, { method = 'GET', headers = {}, body, port = PORT } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    let text = '';
    res.on('data', (d) => { text += d; });
    res.on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject);
  req.end(body);
});

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'fleet-proxy-test-')); // no credentials in here
  writeFileSync(join(home, 'token'), 'secret-token\n');
  proxy = spawn(process.execPath, [fileURLToPath(new URL('./fleet-proxy.mjs', import.meta.url))],
    { env: { PATH: '', HOME: home, FLEET_PROXY_PORT: String(PORT), FLEET_TOKEN_FILE: join(home, 'token') }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => proxy.stdout.once('data', resolve));
});
after(() => { proxy.kill(); rmSync(home, { recursive: true, force: true }); });

const count = { method: 'POST', body: '{"messages":[{"role":"user","content":"hello"}]}' };
const json = { 'content-type': 'application/json', authorization: 'Bearer secret-token' };

test('a local client gets through', async () => {
  assert.equal((await call('/health')).status, 200);
  assert.equal((await call('/v1/messages/count_tokens', { ...count, headers: json })).status, 200);
});
test('a web page does not', async () => {
  const cases = {
    'no-cors text/plain': { ...json, 'content-type': 'text/plain' },
    'cross-site origin': { ...json, origin: 'https://evil.example' },
    'sandboxed frame': { ...json, origin: 'null' },
    'cross-site fetch metadata': { ...json, 'sec-fetch-site': 'cross-site' },
    'chunked, no type': { authorization: json.authorization, 'transfer-encoding': 'chunked' },
    'DNS rebinding': { ...json, host: `evil.example:${PORT}` },
  };
  for (const [name, headers] of Object.entries(cases)) {
    assert.equal((await call('/v1/messages/count_tokens', { ...count, headers })).status, 403, name);
  }
  assert.equal((await call('/v1/models/refresh', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
});
test('with a token installed, only its holder gets through', async () => {
  const path = '/v1/messages/count_tokens';
  const bare = { 'content-type': 'application/json' };
  try {
    assert.equal((await call(path, { ...count, headers: bare })).status, 401);
    assert.equal((await call(path, { ...count, headers: { ...json, authorization: 'Bearer wrong-token!' } })).status, 401);
    assert.equal((await call(path, { ...count, headers: { ...json, authorization: 'Bearer secret-token' } })).status, 200);
    assert.equal((await call(path, { ...count, headers: { ...bare, 'x-api-key': 'secret-token' } })).status, 200);
    assert.equal((await call('/health')).status, 200);
    rmSync(join(home, 'token'));
    assert.equal((await call(path, { ...count, headers: json })).status, 401, 'a missing token file closes the proxy');
  } finally { writeFileSync(join(home, 'token'), 'secret-token\n'); }
});
test('an upstream failure is an error for one request, not the end of the proxy', async () => {
  // fetch is replaced in the child, so nothing leaves this machine.
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("network down")}',
    fileURLToPath(new URL('./fleet-proxy.mjs', import.meta.url))], { env: { PATH: '', HOME: home, FLEET_PROXY_PORT: String(PORT + 1), FLEET_TOKEN_FILE: join(home, 'token') }, stdio: ['ignore', 'pipe', 'ignore'] });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() + 9e6 } }));
  try {
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const r = await call('/v1/messages', { method: 'POST', headers: json, body: '{"model":"claude-x"}', port: PORT + 1 });
    assert.equal(r.status, 500);
    assert.equal((await call('/health', { port: PORT + 1 })).status, 200);
  } finally { child.kill(); }
});
test('a prompt too long for a CLI argument is refused clearly', async () => {
  const body = JSON.stringify({ model: 'agy~x', messages: [{ role: 'user', content: 'x'.repeat(200000) }] });
  assert.equal((await call('/v1/messages', { method: 'POST', headers: json, body })).status, 413);
});

// A second proxy with stub CLIs on its PATH and a fake kilo upstream that echoes what it was sent.
let next = 2;
async function stubbed(stubs, env, run) {
  const port = PORT + next++, dir = mkdtempSync(join(home, 's-')), node = dirname(process.execPath);
  for (const [name, body] of Object.entries(stubs)) { writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(dir, name), 0o755); }
  mkdirSync(join(home, '.local/share/kilo'), { recursive: true });
  writeFileSync(join(home, '.local/share/kilo/auth.json'), '{"kilo":{"access":"k"}}');
  const mock = 'globalThis.fetch=async(u,o)=>new Response(JSON.stringify({choices:[{message:{role:"assistant",content:o.body},finish_reason:"stop"}]}))';
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, fileURLToPath(new URL('./fleet-proxy.mjs', import.meta.url))],
    { env: { PATH: `${dir}:/usr/bin:/bin:${node}`, HOME: home, FLEET_PROXY_PORT: String(port), FLEET_TOKEN_FILE: join(home, 'token'), ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const post = (path, body) => call(path, { method: 'POST', headers: json, body: JSON.stringify(body), port });
  try { await run({ port, dir, post }); } finally { child.kill(); }
}
const gonePid = async (pid) => {
  for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const hi = [{ role: 'user', content: 'hi' }];

test('a CLI that fails is an error, even with some output', () => stubbed({ opencode: 'echo half an answer; echo "no quota" >&2; exit 3' }, {}, async ({ post }) => {
  const r = await post('/v1/messages', { model: 'opencode~x', messages: hi });
  assert.equal(r.status, 500);
  assert.match(r.text, /no quota/);
}));
test('a CLI that reads stdin does not hang', () => stubbed({ opencode: 'cat; echo done' }, {}, async ({ post }) => {
  assert.match((await post('/v1/messages', { model: 'opencode~x', messages: hi })).text, /done/);
}));
test('a timeout ends the CLI and its children', () => stubbed({ opencode: 'sleep 60 & echo $! > "$HOME/kid"; wait' }, { FLEET_CLI_TIMEOUT_MS: '500' }, async ({ post }) => {
  const r = await post('/v1/messages', { model: 'opencode~x', messages: hi });
  assert.match(r.text, /timed out/);
  assert.ok(await gonePid(Number(readFileSync(join(home, 'kid'), 'utf8'))));
}));
test('a client that hangs up ends the CLI', () => stubbed({ opencode: 'echo $$ > "$HOME/hung"; sleep 60' }, {}, async ({ port }) => {
  const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: json });
  req.on('error', () => {});
  req.end(JSON.stringify({ model: 'opencode~x', messages: hi }));
  while (!existsSync(join(home, 'hung')) || !readFileSync(join(home, 'hung'), 'utf8')) await new Promise((r) => setTimeout(r, 30));
  req.destroy();
  assert.ok(await gonePid(Number(readFileSync(join(home, 'hung'), 'utf8'))));
}));
test('tool results come first, errors are marked, images are kept', () => stubbed({}, {}, async ({ post }) => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const r = await post('/v1/messages', { model: 'kilo~x', messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] },
    { role: 'user', content: [{ type: 'text', text: 'look' }, image, { type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'boom' }, image] }] },
  ] });
  const { messages } = JSON.parse(JSON.parse(r.text).content[0].text);
  assert.deepEqual(messages.slice(1), [
    { role: 'tool', tool_call_id: 't1', content: 'Error: boom[image omitted]' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
  ]);
}));
test('OpenAI clients: messages pass unchanged, streams work', () => stubbed({}, {}, async ({ post }) => {
  const messages = [{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c', content: 'r' }];
  const plain = JSON.parse((await post('/v1/chat/completions', { model: 'kilo~x', messages })).text);
  assert.deepEqual(JSON.parse(plain.choices[0].message.content).messages, messages);
  const lines = (await post('/v1/chat/completions', { model: 'kilo~x', messages, stream: true })).text.trim().split('\n\n');
  assert.equal(lines.at(-1), 'data: [DONE]');
  assert.match(JSON.parse(lines[0].slice(6)).choices[0].delta.content, /tool_calls/);
}));
test('the hijack also matches a dated model id', () => stubbed({}, { FLEET_HIJACK_CLAUDE: 'kilo~free', FLEET_HIJACK_TARGET: 'claude-haiku-5-5' }, async ({ post }) => {
  for (const model of ['claude-haiku-5-5', 'claude-haiku-5-5-20261001']) {
    assert.equal(JSON.parse((await post('/v1/messages', { model, messages: hi })).text).model, 'kilo~free', model);
  }
}));
test('the -mem wrappers fail when their CLI fails', () => {
  const dir = mkdtempSync(join(home, 'w-'));
  mkdirSync(join(home, '.local/lib'), { recursive: true });
  writeFileSync(join(home, '.local/lib/claude-fleet-system.sh'), 'fleet_system_text() { echo sys; }\nfleet_log_call() { :; }\n');
  for (const cli of ['agy', 'opencode', 'cline']) {
    writeFileSync(join(dir, cli), '#!/bin/sh\necho partial; echo "not logged in" >&2; exit 4\n'); chmodSync(join(dir, cli), 0o755);
    const r = spawnSync('bash', [fileURLToPath(new URL(`./wrappers/${cli}-mem`, import.meta.url)), 'm/x', 'hi'], { env: { PATH: `${dir}:/usr/bin:/bin`, HOME: home }, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout, /not logged in/.test(r.stderr)], [4, '', true], cli);
  }
});
