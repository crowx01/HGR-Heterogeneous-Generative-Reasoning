import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
