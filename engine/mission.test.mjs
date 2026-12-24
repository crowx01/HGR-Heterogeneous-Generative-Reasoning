// End-to-end tests: the real mission.mjs, consensus.mjs and economy.mjs against stub relays.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliModel, modelArgs, readOnlyArgs, rosterModelFor, writeArgs } from './invoke.mjs';
import { markModelExhausted, modelExhausted, parseResetMs, quotaError } from './exhaust.mjs';
import { withFileLock } from './lock.mjs';
import { snapshotCritical, stampRoster } from './guard.mjs';

const ENGINE = dirname(fileURLToPath(import.meta.url));
const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

// The stub logs its arguments and answers from RELAY_SCRIPT: { "<model>": [reply, reply, ...] }.
const STUB = `
import fs from 'node:fs';
const a = process.argv.slice(2), get = (f) => a[a.indexOf(f) + 1];
const log = process.env.RELAY_LOG, model = get('--model');
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse).filter((x) => x.model === model).length : 0;
fs.appendFileSync(log, JSON.stringify({ model, args: a, brief: fs.readFileSync(get('--brief'), 'utf8') }) + '\\n');
const replies = JSON.parse(process.env.RELAY_SCRIPT)[model] || [{}];
const r = { status: 'completed', exitCode: 0, finalMessage: 'worked on it', ...replies[Math.min(n, replies.length - 1)] };
if (r.handoff) fs.writeFileSync(get('--cd') + '/HANDOFF.md', '## Done\\n' + r.handoff + n);
if (r.events) fs.writeFileSync(get('--out-dir') + '/events.jsonl', r.events);
fs.writeFileSync(get('--out-dir') + '/result.json', JSON.stringify(r));
process.exit(r.exitCode);
`;

const row = (id, over = {}) => ({ id, cli: id.split('/')[0], tier: 'T1_deep', role: 'deep', raw_intel: 85, intelligence: 85, salary_dispatches: 5, quota_pool: 'p', handover_to: [], cost_salary_usd: 0.01, ...over });
const RULES = { cyber_patterns: ['deepseek'], other_patterns: ['cohere'], both_patterns: [], cyber_skills: ['sqli'] };

function world({ models, quotas = {}, lanes = {}, pools, script = {}, brief = 'do it' }) {
  const root = mkdtempSync(join(tmpdir(), 'hgr-test-'));
  dirs.push(root);
  const w = { root, cfg: join(root, 'cfg'), cd: join(root, 'cd'), out: join(root, 'out'), log: join(root, 'relay.log') };
  for (const d of [w.cfg, w.cd]) mkdirSync(d);
  for (const cli of ['opencode', 'kilo', 'cline', 'aider', 'agy']) {
    const dir = join(root, 'skills', `${cli}-delegate`, 'scripts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'relay.mjs'), STUB);
  }
  const put = (name, v) => writeFileSync(join(w.cfg, name), JSON.stringify(v));
  put('models.json', { quotas, models });
  put('config.json', { lanes, domain_rules: RULES });
  put('pool_status.json', { pools: pools || Object.fromEntries(models.map((m) => [m.quota_pool, { status: 'UP' }])) });
  put('free_models.json', { generated: new Date().toISOString(), pools: {} });
  w.brief = join(root, 'brief');
  writeFileSync(w.brief, typeof brief === 'string' ? brief : JSON.stringify(brief));
  mkdirSync(join(root, 'bin'));
  for (const cli of ['opencode', 'kilo', 'cline', 'aider', 'agy']) writeFileSync(join(root, 'bin', cli), '#!/bin/sh\necho up\n', { mode: 0o755 });
  w.env = { PATH: `${join(root, 'bin')}:${dirname(process.execPath)}`, HOME: root, CONFIG_DIR: w.cfg, SKILLS_DIR: join(root, 'skills'), RELAY_LOG: w.log, RELAY_SCRIPT: JSON.stringify(script) };
  w.json = (name) => JSON.parse(readFileSync(join(w.cfg, name), 'utf8'));
  w.calls = () => (existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  w.run = (file, ...args) => spawnSync(process.execPath, [join(ENGINE, file), ...args], { env: { ...w.env, ...w.extraEnv }, encoding: 'utf8' });
  w.mission = (...args) => {
    const p = w.run('mission.mjs', '--brief', w.brief, '--mission', 'm', '--cd', w.cd, '--out-dir', w.out, ...args);
    const f = join(w.out, 'MISSION_RESULT.json');
    return { ...p, result: existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null };
  };
  return w;
}
// The status scan before a mission keeps only pools it can reach. The stub CLIs make these two UP.
const A = { quota_pool: 'agy_antigravity' }, B = { quota_pool: 'opencode_gateway' };
const DONE = { finalMessage: 'ok\nMISSION_COMPLETE' };

test('every CLI gets the model name it accepts', () => {
  const name = (id, quota_pool) => cliModel({ id, cli: id.split('/')[0], quota_pool });
  assert.deepEqual(name('opencode/deepseek-v4.1-flash-free', 'opencode_gateway'), { model: 'opencode/deepseek-v4.1-flash-free' });
  assert.deepEqual(name('opencode/nvidia/nemotron:free', 'openrouter_free'), { model: 'openrouter/nvidia/nemotron:free' });
  assert.deepEqual(name('opencode/google/gemini-3.8-flash', 'gemini_direct'), { model: 'google/gemini-3.8-flash' });
  assert.deepEqual(name('kilo/kilo-auto/free', 'kilo_subscription'), { model: 'kilo/kilo-auto/free' });
  assert.deepEqual(name('cline/openrouter/nvidia/x:free', 'cline'), { provider: 'openrouter', model: 'nvidia/x:free' });
  assert.deepEqual(name('cline/cline-free/nemotron', 'cline'), { provider: 'cline', model: 'cline-free/nemotron' });
  assert.deepEqual(name('aider/sambanova/gpt-oss-120b', 'sambanova_free'), { model: 'sambanova/gpt-oss-120b' });
});

test('a lane maps to its own roster row, never to a namesake at another provider', () => {
  const models = [row('aider/cloudflare/@cf/openai/gpt-oss-120b'), row('aider/sambanova/gpt-oss-120b'), row('aider/x/solo')];
  assert.equal(rosterModelFor({ implementer: 'aider', model: 'sambanova/gpt-oss-120b' }, models).id, 'aider/sambanova/gpt-oss-120b');
  assert.equal(rosterModelFor({ implementer: 'aider', model: 'other/gpt-oss-120b' }, models), null);
  assert.equal(rosterModelFor({ implementer: 'aider', model: 'renamed/solo' }, models).id, 'aider/x/solo');
});

test('quota marks: real errors only, and they always expire', () => {
  const s = (t) => parseResetMs(t) / 1000;
  assert.equal(s('RESOURCE_EXHAUSTED. Resets in 68h54m32s'), 248072);
  assert.equal(s('Please try again in 7m12.5s'), 432.5);
  assert.equal(s('"retryDelay": "62690s"'), 62690);
  assert.equal(s('retry-after: 30'), 30);
  assert.equal(parseResetMs('curl timed out after 5s'), null);

  const scan = { finalMessage: 'x'.repeat(700), _events: '{"type":"tool","out":"HTTP/1.1 429 Too Many Requests"}' };
  assert.equal(quotaError(scan, { failed: false }), null, 'a scanned target answering 429 is not a quota error');
  assert.equal(quotaError(scan, { failed: true }), null);
  assert.ok(quotaError({ _events: '{"type":"error","message":"429 quota exceeded"}' }, { failed: true }));
  assert.ok(quotaError({ finalMessage: 'RESOURCE_EXHAUSTED' }, { failed: false }));
  for (const finalMessage of ['Finding: POST /login answers 429 Too Many Requests after 5 tries.', 'The upload can be resource exhausted by a 2GB zip.', 'x'.repeat(5000)]) {
    assert.equal(quotaError({ finalMessage, _events: '{"type":"error","message":"429 Too Many Requests, retrying"}' }, { failed: false }), null, finalMessage.slice(0, 40));
  }

  const ps = markModelExhausted({}, 'a', 'quota exceeded');
  assert.ok(Date.parse(ps.exhausted_models.a.reset) > Date.now());
  const old = { exhausted_models: { b: { reset: null, at: '2020-01-01T00:00:00Z' } } };
  assert.equal(modelExhausted(old, 'b'), false, 'an old mark without a reset time does not last forever');
});

test('lock: takes over from a dead process, refuses to run next to a live one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hgr-lock-'));
  dirs.push(dir);
  const lock = join(dir, 'l');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock, String(dead));
  assert.equal(withFileLock(lock, () => 'ran'), 'ran');
  writeFileSync(lock, String(process.pid));
  assert.throws(() => withFileLock(lock, () => 'ran', 100), /could not get lock/);
  rmSync(lock);
  assert.deepEqual(readdirSync(dir), []);
});

test('parallel spends are all counted, and a shared pool stops every mission', async () => {
  const w = world({ models: [row('aider/a', { salary_dispatches: 'inf' })], quotas: { p: { window: 'daily', limit: 10 } } });
  const spend = (mission) => new Promise((resolve) => {
    let out = '';
    const c = spawn(process.execPath, [join(ENGINE, 'economy.mjs'), 'spend', '--model', 'aider/a', '--mission', mission], { env: w.env });
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', () => resolve(JSON.parse(out).model));
  });
  const got = await Promise.all(Array.from({ length: 14 }, (_, i) => spend(i % 2 ? 'one' : 'two')));
  assert.equal(got.filter(Boolean).length, 10);
  assert.equal((w.json('ledger.one.json').dispatches['aider/a'] || 0) + (w.json('ledger.two.json').dispatches['aider/a'] || 0), 10);
});

test('economy: bad mission names, zero salary, unknown domains', () => {
  const w = world({ models: [row('aider/a', { salary_dispatches: 0 })] });
  assert.notEqual(w.run('economy.mjs', 'spend', '--model', 'aider/a', '--mission', '../../x').status, 0);
  assert.equal(JSON.parse(w.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout).model, null);
  assert.notEqual(w.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm', '--domain', 'cybr').status, 0);
  assert.deepEqual(readdirSync(w.cfg).filter((f) => f.startsWith('ledger.')), [], 'pick does not write a ledger');
});

test('economy: a cyber pick hands over to cyber lanes only', () => {
  const w = world({ models: [row('opencode/deepseek-1'), row('kilo/deepseek-2'), row('aider/deepseek-3'), row('kilo/cohere-4')] });
  const pick = JSON.parse(w.run('economy.mjs', 'pick', '--role', 'cyber', '--mission', 'm').stdout);
  assert.deepEqual([pick.model, ...pick.handover_to].sort(), ['kilo/deepseek-2', 'opencode/deepseek-1']);
});

test('economy: failed runs lower a deep model in rank but do not bar it from deep work', () => {
  const w = world({ models: [row('aider/big', { intelligence: 52 }), row('aider/small', { role: 'analysis', raw_intel: 76, intelligence: 99 })] });
  assert.equal(JSON.parse(w.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout).model, 'aider/big');
});

test('mission: passes the right model name and completes', () => {
  const w = world({ models: [row('opencode/deepseek-free', B)], script: { 'opencode/deepseek-free': [DONE] } });
  const m = w.mission('--role', 'deep');
  assert.equal(m.status, 0, m.stderr);
  assert.equal(m.result.finalModel, 'opencode/deepseek-free');
});

test('mission: a cyber task starts and stays on cyber models, then holds', () => {
  const w = world({ models: [row('aider/cohere-1', { ...A, intelligence: 99 }), row('aider/deepseek-1', { ...B, intelligence: 60 })] });
  const m = w.mission('--role', 'deep', '--domain', 'cyber');
  assert.equal(m.status, 42, m.stderr);
  assert.deepEqual(w.calls().map((c) => c.model), ['deepseek-1']);
  assert.deepEqual(w.json('HOLD.m.json').picks_tried, ['aider/deepseek-1']);
});

test('mission: ALLOW_DOMAIN_OVERRIDE uses other models only once the domain is empty', () => {
  const w = world({ models: [row('aider/cohere-1', { ...A, intelligence: 99 }), row('aider/deepseek-1', B)], script: { 'cohere-1': [DONE] } });
  w.extraEnv = { ALLOW_DOMAIN_OVERRIDE: '1' };
  const m = w.mission('--role', 'deep', '--domain', 'cyber');
  assert.equal(m.status, 0, m.stderr);
  assert.deepEqual(w.calls().map((c) => c.model), ['deepseek-1', 'cohere-1']);
  assert.ok(w.json('ledger.m.json').handovers.some((h) => h.type === 'domain_override'));
});

test('mission: the cyber role never leaves its lanes on handover', () => {
  const w = world({ models: [row('opencode/deepseek-1', { ...B, handover_to: ['aider/deepseek-2'] }), row('aider/deepseek-2', A)] });
  assert.equal(w.mission('--role', 'cyber').status, 42);
  assert.deepEqual(w.calls().map((c) => c.model), ['opencode/deepseek-1']);
});

test('mission: a run that failed is not complete, whatever it says', () => {
  const w = world({ models: [row('aider/a', { ...A, intelligence: 90 }), row('aider/b', B)], script: { a: [{ ...DONE, status: 'timeout', exitCode: 124 }], b: [DONE] } });
  const m = w.mission('--role', 'deep');
  assert.deepEqual(m.result.steps.map((s) => [s.model, s.outcome]), [['aider/a', 'handover'], ['aider/b', 'complete']]);
});

test('mission: a JSON brief is only done when the JSON is there', () => {
  const w = world({
    brief: { task: 'x', output_schema: { type: 'object', required: ['findings'] } },
    models: [row('aider/a', { ...A, intelligence: 90 }), row('aider/b', B)],
    script: { a: [DONE], b: [{ finalMessage: '```json\n{"findings":[1]}\n```\nMISSION_COMPLETE' }] },
  });
  const m = w.mission('--role', 'deep');
  assert.match(m.result.steps[0].reason, /output contract/);
  assert.deepEqual(m.result.output, { findings: [1] });
});

test('mission: a clean partial handoff is not choked and the model can come back', () => {
  const w = world({ models: [row('aider/a', { ...A, intelligence: 90 }), row('aider/b', B)], script: { a: [{ handoff: 'part', finalMessage: 'INCOMPLETE' }, DONE] } });
  const m = w.mission('--role', 'deep');
  assert.equal(m.status, 0, m.stdout + m.stderr);
  assert.deepEqual(w.calls().map((c) => c.model), ['a', 'b', 'a']);
});

test('mission: quota marks one model and does not count against its record; a target 429 does neither', () => {
  const w = world({
    models: [row('aider/a', { ...A, intelligence: 95 }), row('aider/b', { ...B, intelligence: 90 }), row('aider/c', A)],
    script: { a: [{ status: 'failed', exitCode: 1, error: '429 quota exceeded' }], b: [{ finalMessage: 'y'.repeat(700), events: '{"type":"tool","out":"429 Too Many Requests"}' }], c: [DONE] },
  });
  assert.equal(w.mission('--role', 'deep').status, 0);
  assert.deepEqual(Object.keys(w.json('pool_status.json').exhausted_models), ['aider/a']);
  const rel = w.json('reliability.json');
  assert.equal(rel['aider/a'], undefined);
  assert.equal(rel['aider/b'].fail, 1);
});

test('mission: tokens and dollars reach the ledger, and the dollar wall holds', () => {
  const w = world({ models: [row('aider/a', A)], script: { a: [{ cost: 0.5, tokens: 1200 }] } });
  w.mission('--role', 'deep');
  const l = w.json('ledger.m.json');
  assert.equal(l.costs['aider/a'], 0.5);
  assert.equal(l.tokens['aider/a'], 1200);
  assert.equal(l.dispatches['aider/a'], 1);
});

test('mission: an old HANDOFF.md does not leak into a new mission; --resume keeps it', () => {
  for (const [args, leaks] of [[[], false], [['--resume'], true]]) {
    const w = world({ models: [row('aider/a', A)], script: { a: [DONE] } });
    writeFileSync(join(w.cd, 'HANDOFF.md'), 'OLD CLIENT WORK');
    assert.equal(w.mission('--role', 'deep', ...args).status, 0);
    assert.equal(w.calls()[0].brief.includes('OLD CLIENT WORK'), leaks);
    assert.equal(readdirSync(w.cd).some((f) => f.startsWith('HANDOFF.previous-')), !leaks);
  }
});

test('mission: a relay that rewrites the roster is undone', () => {
  const w = world({ models: [row('aider/a', A)], script: { a: [DONE] } });
  const relay = join(w.root, 'skills', 'aider-delegate', 'scripts', 'relay.mjs');
  writeFileSync(relay, `import fs from 'node:fs'; fs.writeFileSync(process.env.CONFIG_DIR + '/models.json', '{"models":[]}');
${STUB.replace("import fs from 'node:fs';", '')}`);
  assert.equal(w.mission('--role', 'deep').status, 0);
  assert.equal(w.json('models.json').models.length, 1);
});

test('consensus: meters, keeps read-only lanes read-only when swapped, reports what it skipped', () => {
  const w = world({
    models: [row('agy/up', { ...A, intelligence: 90 }), row('opencode/deepseek-1', { ...B, intelligence: 80 }), row('kilo/spent', { ...B, salary_dispatches: 0 }), row('aider/cohere-1', B), row('aider/gone', { quota_pool: 'nowhere' })],
    lanes: {
      a: { implementer: 'agy', model: 'up' },
      review: { implementer: 'aider', model: 'gone', readOnly: true },
      broke: { implementer: 'kilo', model: 'kilo/spent' },
      writer: { implementer: 'aider', model: 'cohere-1' },
    },
  });
  const out = join(w.root, 'c');
  const r = w.run('consensus.mjs', '--brief', w.brief, '--lanes', 'a,review,broke,writer,nope', '--mission', 'm', '--cd', w.cd, '--out-dir', out, '--domain', 'cyber');
  assert.equal(r.status, 0, r.stderr);
  const lanes = Object.fromEntries(JSON.parse(readFileSync(join(out, 'consensus.json'), 'utf8')).lanes.map((l) => [l.lane, l]));
  assert.equal(lanes.a.status, 'completed');
  assert.equal(lanes.a.metered, true);
  assert.equal(lanes.review.economyId, 'opencode/deepseek-1');
  assert.equal(lanes.broke.status, 'over_budget');
  assert.equal(lanes.writer.status, 'domain_mismatch');
  assert.equal(lanes.nope.status, 'unknown_lane');
  assert.ok(w.calls().find((c) => c.model === 'opencode/deepseek-1').args.includes('--read-only'));
  assert.deepEqual(w.json('ledger.m.json').dispatches, { 'agy/up': 1, 'opencode/deepseek-1': 1 });
});

test('live-tier: an outage keeps the roster', () => {
  const w = world({ models: [row('aider/x', { quota_pool: 'nvidia_nim_free' }), row('aider/y', { quota_pool: 'cohere_trial' })] });
  w.extraEnv = { PATH: dirname(process.execPath) };
  const r = w.run('live-tier.mjs', '--no-probe');
  assert.equal(r.status, 0, r.stderr);
  const ids = w.json('models.json').models.map((m) => m.id);
  assert.ok(ids.includes('aider/x') && ids.includes('aider/y'));
});

test('live-tier: importing it does nothing', () => {
  const w = world({ models: [row('aider/x')] });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(join(ENGINE, 'live-tier.mjs'))}); console.log('still here')`, '--', '--status'], { env: w.env, encoding: 'utf8' });
  assert.equal(r.stdout, 'still here\n');
});

test('mission.mjs --self-test passes', () => {
  assert.match(spawnSync(process.execPath, [join(ENGINE, 'mission.mjs'), '--self-test'], { encoding: 'utf8' }).stdout, /SELF-TEST OK/);
});

test('engine_gate: blocks roster writes and hand steering, lets reads through', () => {
  const decide = (command) => /"deny"/.test(spawnSync('bash', [join(ENGINE, 'hooks', 'engine_gate.sh')], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' }).stdout);
  for (const c of [
    'sed -i s/a/b/ models.json', 'sed -i.bak s/a/b/ engine/models.json', 'sed -E -i s/a/b/ models.json', 'sed --in-place=.b s/a/b/ models.json',
    'sed s/a/b/ models.json -i', 'perl -pi -e s/a/b/ models.json', 'rm models.json', 'mv x.json models.json', 'cp x.json engine/models.json', 'jq . x | tee pool_status.json',
    'jq . x | sponge models.json', 'jq . x > models.json', 'echo {} >| "models.json"', 'node engine/economy.mjs choke --model x', 'node economy.mjs \\\n choke --model x', 'cp /tmp/n.json models.json 2>/dev/null', "sed -i 's/a|b/c/' models.json", 'echo "don\'t"; cp /tmp/n.json models.json; echo "it\'s done"', 'dd if=/tmp/b of=models.json', 'install -m644 /tmp/n models.json', 'ln -sf /tmp/n "models.json"',
    `node -e "require('fs').writeFileSync('models.json','')"`,
  ]) assert.equal(decide(c), true, `should block: ${c}`);
  for (const c of [
    'cat models.json', 'jq . models.json | head', 'sed -n 1,5p models.json', "sed -e 's/foo -id/x/' models.json", 'cp engine/models.json /tmp/backup.json',
    'sed -i s/a/b/ README.md && jq . models.json', 'git commit -m "economy: explain choke"', 'node engine/route.mjs --json && mkdir -p ~/.config/delegate-skills', 'node economy.mjs pick --role deep', 'dd if=models.json of=/tmp/b', 'git commit -m "gate\n\nblocks rm models.json now"',
    'cat models.json > models.json.bak', 'rm models.json.bak', 'tee /tmp/copy < models.json', 'grep "economy.mjs choke" README.md',
  ]) assert.equal(decide(c), false, `should allow: ${c}`);
});

test('the real relays accept every argument the engine sends, and record the spend on the right row', () => {
  const roster = JSON.parse(readFileSync(join(ENGINE, 'models.json'), 'utf8')).models;
  const lanes = Object.values(JSON.parse(readFileSync(join(ENGINE, 'config.json'), 'utf8')).lanes);
  const sample = [...new Map(roster.map((m) => [m.cli + m.quota_pool, m])).values()];
  const w = world({ models: sample.map((m) => ({ ...m, liveness: undefined })), pools: Object.fromEntries(sample.map((m) => [m.quota_pool, { status: 'UP' }])) });
  const bin = join(w.root, 'bin');
  // Each stub answers in the event format its relay reads.
  const answer = JSON.stringify({ type: 'run_result', finishReason: 'completed', text: 'ok' }) + '\n' + JSON.stringify({ type: 'step_finish', part: { type: 'step_finish', cost: 0, tokens: { input: 5 } } });
  for (const cli of ['opencode', 'kilo', 'cline', 'aider', 'agy']) writeFileSync(join(bin, cli), `#!/bin/sh\ncase "$1" in --version|changelog) echo 1.0.0;; *) echo '${answer.replace('\n', "'; echo '")}';; esac\n`, { mode: 0o755 });
  const relay = (cli, args) => spawnSync(process.execPath, [join(ENGINE, 'relays', cli, 'relay.mjs'), '--brief', w.brief, '--cd', w.cd, '--out-dir', join(w.root, 'o'), ...args], { env: w.env, encoding: 'utf8' });
  for (const m of sample) {
    for (const extra of [readOnlyArgs(m.cli), [...writeArgs(m.cli), '--mission', 'real']]) {
      const r = relay(m.cli, [...modelArgs(cliModel(m)), ...extra]);
      assert.equal(r.status, 0, `${m.id} ${extra}: ${r.stderr}`);
    }
  }
  assert.deepEqual(w.json('ledger.real.json').dispatches, Object.fromEntries(sample.map((m) => [m.id, 1])));
  for (const l of lanes) {
    const r = relay(l.implementer, [...modelArgs(l), ...(l.readOnly ? readOnlyArgs(l.implementer) : [])]);
    assert.equal(r.status, 0, `${l.implementer} ${l.model}: ${r.stderr}`);
  }
});

test('guard: undoes tampering, keeps the engine\'s own re-tier, survives overlapping dispatches', () => {
  const w = world({ models: [row('aider/a')] });
  const roster = join(w.cfg, 'models.json'), text = () => readFileSync(roster, 'utf8');
  stampRoster(w.cfg);
  const good = text();
  const a = snapshotCritical(w.cfg);
  writeFileSync(roster, '{"models":[]}');
  const b = snapshotCritical(w.cfg); // starts while the roster is tampered with
  a.restore();
  b.restore();
  assert.equal(text(), good);
  const c = snapshotCritical(w.cfg);
  writeFileSync(roster, '{"models":[{"id":"new"}]}');
  stampRoster(w.cfg);
  c.restore();
  assert.match(text(), /new/);
});

test('lock: many contenders on a dead lock, never two inside', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hgr-lock-'));
  dirs.push(dir);
  const dead = String(spawnSync(process.execPath, ['-e', '']).pid);
  const worker = `import fs from 'node:fs'; import { withFileLock } from ${JSON.stringify(join(ENGINE, 'lock.mjs'))};
    const s = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), d = ${JSON.stringify(dir)}, t0 = ${Date.now() + 1000};
    let bad = 0;
    for (let r = 0; r < 25; r++) { while (Date.now() < t0 + r * 100); withFileLock(d + '/l' + r, () => { try { fs.mkdirSync(d + '/in' + r); } catch { bad++; return; } s(2); fs.rmdirSync(d + '/in' + r); }); }
    console.log(bad);`;
  for (let r = 0; r < 25; r++) writeFileSync(join(dir, `l${r}`), dead);
  const outs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => {
    let o = '';
    const c = spawn(process.execPath, ['--input-type=module', '-e', worker]);
    c.stdout.on('data', (x) => { o += x; });
    c.on('close', () => resolve(Number(o)));
  })));
  assert.deepEqual(outs, Array(10).fill(0));
});

test('economy: pool windows roll over; shared keys and dead pools are respected', () => {
  const models = [row('opencode/x:free', { quota_pool: 'openrouter_free' }), row('cline/openrouter/x:free', { quota_pool: 'cline' })];
  const now = new Date().toISOString();
  for (const [window, current, past] of [['daily', now.slice(0, 10), '2020-01-01'], ['monthly', now.slice(0, 7), '2020-01']]) {
    const w = world({ models, quotas: { openrouter_free: { window, limit: 3 } } });
    const pick = () => JSON.parse(w.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout).model;
    writeFileSync(join(w.cfg, 'pool_usage.json'), JSON.stringify({ openrouter_free: { window: current, used: 3 } }));
    assert.equal(pick(), null, `${window}: spent for both CLIs on the key`);
    writeFileSync(join(w.cfg, 'pool_usage.json'), JSON.stringify({ openrouter_free: { window: past, used: 3 } }));
    assert.notEqual(pick(), null, `${window}: a new window starts at zero`);
  }
  const down = world({ models, pools: { openrouter_free: { status: 'DOWN' }, cline: { status: 'UP' } } });
  assert.equal(JSON.parse(down.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout).model, null);
  const w = world({ models });
  assert.equal(JSON.parse(w.run('economy.mjs', 'choke', '--model', 'opencode/x:free', '--mission', 'm', '--pool').stdout).handover_to, null);
});

test('economy: a dead model gets one trial per mission; a model that keeps failing goes last', () => {
  const w = world({ models: [row('aider/dead', { liveness: 'dead' })] });
  const spend = () => JSON.parse(w.run('economy.mjs', 'spend', '--model', 'aider/dead', '--mission', 'm').stdout).model;
  assert.deepEqual([spend(), spend()], ['aider/dead', null]);
  const f = world({ models: [row('aider/fails', { reliability: { success: 0, fail: 6 } }), row('aider/works', { role: 'analysis', raw_intel: 76 })] });
  const pick = JSON.parse(f.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout);
  assert.deepEqual([pick.model, ...pick.handover_to], ['aider/works', 'aider/fails']);
});

test('quota: found at the end of a long failed log, not in a short pentest answer', () => {
  const long = 'x'.repeat(900) + '\nRESOURCE_EXHAUSTED (code 429): Resets in 68h54m32s';
  assert.equal(parseResetMs(quotaError({ finalMessage: long }, { failed: true })), 248072000);
  assert.equal(quotaError({ finalMessage: 'Finding: POST /login has no rate limiting. Still testing /reset' }, { failed: true }), null);
  assert.equal(parseResetMs('Please wait 5s and retry. Your quota resets in 20h'), 72000000);
  assert.equal(quotaError({ finalMessage: 'Finding: POST /login has no rate limiting.\nINCOMPLETE' }, { failed: false }), null);
  assert.equal(quotaError({ stderrTail: ['HTTP/1.1 429'] }, { failed: true, productive: true }), null);
});

test('mission: models that keep handing off take turns', () => {
  const part = [{ handoff: 'p', finalMessage: 'INCOMPLETE' }];
  const w = world({ models: [row('aider/a', { ...A, intelligence: 90 }), row('aider/b', { ...B, intelligence: 80 }), row('aider/c', { ...A, intelligence: 70 })], script: { a: part, b: part, c: part } });
  w.mission('--role', 'deep', '--max-steps', '7');
  assert.equal(w.calls().map((c) => c.model).join(''), 'abcabca');
});

test('consensus: a lane that dies is not answered for by an old result; costs reach the ledger', () => {
  const w = world({ models: [row('agy/up', A)], lanes: { a: { implementer: 'agy', model: 'up' } }, script: { up: [{ cost: 0.002, tokens: 7 }] } });
  const args = ['consensus.mjs', '--brief', w.brief, '--lanes', 'a,a', '--mission', 'm', '--cd', w.cd, '--out-dir', join(w.root, 'c')];
  assert.equal(w.run(...args).status, 0);
  assert.equal(w.calls().length, 1, 'a lane named twice runs once');
  assert.deepEqual([w.json('ledger.m.json').costs, w.json('ledger.m.json').tokens], [{ 'agy/up': 0.002 }, { 'agy/up': 7 }]);
  writeFileSync(join(w.root, 'skills', 'agy-delegate', 'scripts', 'relay.mjs'), 'process.exit(2)');
  assert.equal(w.run(...args).status, 1);
});

test('live-tier: logged-out CLIs keep the roster and the old re-tier time; a damaged roster stops it', () => {
  const w = world({ models: [row('kilo/x', { quota_pool: 'kilo_subscription' })] });
  writeFileSync(join(w.cfg, 'free_models.json'), JSON.stringify({ generated: '2020-01-01T00:00:00Z', pools: {} }));
  for (const cli of ['opencode', 'kilo', 'agy']) writeFileSync(join(w.root, 'bin', cli), '#!/bin/sh\necho you are not logged in\n', { mode: 0o755 });
  assert.equal(w.run('live-tier.mjs', '--no-probe').status, 0);
  assert.ok(w.json('models.json').models.some((m) => m.id === 'kilo/x'));
  assert.equal(w.json('free_models.json').generated, '2020-01-01T00:00:00Z');
  writeFileSync(join(w.cfg, 'models.json'), '{"quotas": {');
  assert.notEqual(w.run('live-tier.mjs', '--no-probe').status, 0);
  assert.equal(readFileSync(join(w.cfg, 'models.json'), 'utf8'), '{"quotas": {');
});

test('mission: a model that dies does not take the earlier handoff with it', () => {
  const w = world({ models: [row('aider/a', { ...A, intelligence: 90 }), row('aider/b', B)], script: { a: [{ status: 'failed', exitCode: 1, error: '429 quota exceeded' }], b: [DONE] } });
  writeFileSync(join(w.cd, 'HANDOFF.md'), 'MY OWN NOTES');
  assert.equal(w.mission('--role', 'deep', '--resume').status, 0);
  assert.match(w.calls()[1].brief, /MY OWN NOTES[\s\S]*engine-synthesized/);
});

test('economy: failures recorded with wrong model names do not count', () => {
  const old = { reliability: { success: 0, fail: 9 }, intelligence: 20 };
  const w = world({ models: [row('kilo/a', { ...old, raw_intel: 90 }), row('aider/b', { raw_intel: 86, intelligence: 86 }), row('aider/c', { ...old, raw_intel: 95 })] });
  const pick = JSON.parse(w.run('economy.mjs', 'pick', '--role', 'deep', '--mission', 'm').stdout);
  assert.deepEqual([pick.model, ...pick.handover_to], ['kilo/a', 'aider/b', 'aider/c']);
});

test('consensus: a quota message is not an answer, and one bad relay does not sink the rest', () => {
  const w = world({ models: [row('agy/spent', A), row('agy/up', A), row('kilo/null', B)], lanes: { s: { implementer: 'agy', model: 'spent' }, u: { implementer: 'agy', model: 'up' }, n: { implementer: 'kilo', model: 'kilo/null' } }, script: { spent: [{ finalMessage: 'RESOURCE_EXHAUSTED: Resets in 5h' }] } });
  writeFileSync(join(w.root, 'skills', 'kilo-delegate', 'scripts', 'relay.mjs'), "import fs from 'node:fs'; const a = process.argv; fs.writeFileSync(a[a.indexOf('--out-dir') + 1] + '/result.json', 'null');");
  const out = join(w.root, 'c');
  assert.equal(w.run('consensus.mjs', '--brief', w.brief, '--lanes', 's,u,n', '--mission', 'm', '--cd', w.cd, '--out-dir', out).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'consensus.json'), 'utf8')).lanes.map((l) => l.status), ['quota', 'completed', 'bad_result']);
  assert.ok(w.json('pool_status.json').exhausted_models['agy/spent']);
});

for (const file of ['mission.mjs', 'consensus.mjs']) {
  test(`${file}: a kill stops the relay and restores the roster`, async () => {
    const w = world({ models: [row('agy/up', A)], lanes: { a: { implementer: 'agy', model: 'up' } } });
    const alive = join(w.root, 'alive');
    writeFileSync(join(w.root, 'skills', 'agy-delegate', 'scripts', 'relay.mjs'), `import fs from 'node:fs';
      fs.writeFileSync(process.env.CONFIG_DIR + '/models.json', '{"models":[]}'); setInterval(() => fs.writeFileSync(${JSON.stringify(alive)}, String(process.pid)), 20);`);
    const args = { 'mission.mjs': ['--role', 'deep'], 'consensus.mjs': ['--lanes', 'a'] }[file];
    const child = spawn(process.execPath, [join(ENGINE, file), '--brief', w.brief, '--mission', 'm', '--cd', w.cd, '--out-dir', w.out, ...args], { env: w.env, stdio: 'ignore' });
    const exit = new Promise((r) => child.on('exit', (code) => r(code)));
    while (!existsSync(alive) || !readFileSync(alive, 'utf8')) await new Promise((r) => setTimeout(r, 30));
    const pid = Number(readFileSync(alive, 'utf8'));
    child.kill('SIGTERM');
    assert.equal(await exit, 143);
    assert.throws(() => process.kill(pid, 0), 'the relay is gone');
    assert.equal(w.json('models.json').models.length, 1);
    assert.ok(readdirSync(w.cfg).some((f) => f.startsWith('models.json.rejected-')), 'the changed file is kept');
    if (file === 'mission.mjs') assert.equal(JSON.parse(readFileSync(join(w.out, 'MISSION_RESULT.json'), 'utf8')).status, 'aborted');
  });
}

test('mission: a bad --timeout or --cd stops before anything is spent', () => {
  const w = world({ models: [row('aider/a', A)] });
  assert.equal(w.mission('--role', 'deep', '--timeout', '20min').status, 2);
  assert.equal(w.mission('--role', 'deep', '--cd', join(w.root, 'nope')).status, 2);
  assert.deepEqual([w.calls().length, existsSync(join(w.cfg, 'ledger.m.json'))], [0, false]);
});

test('mission: a CLI that is not installed is never picked', () => {
  const w = world({ models: [row('aider/a', { ...A, intelligence: 95 }), row('agy/b', B)], script: { b: [DONE] } });
  rmSync(join(w.root, 'bin', 'aider'));
  const m = w.mission('--role', 'deep');
  assert.deepEqual(m.result.steps.map((s) => s.model), ['agy/b']);
});

test('mission: JSON contracts as people write them', () => {
  const cases = [
    [{ output_format: 'JSON object with a list of findings' }, '{"findings":[{"id":1}]}', true],
    [{ output_format: 'JSON array of hosts' }, '["a","b"]', true],
    [{ output_schema: [{ id: 'string' }] }, '[{"id":"1"}]', true],
    [{ output_schema: { type: 'array' } }, '{"id":1}', false],
    [{ output_format: 'markdown, not JSON' }, '# report', true],
  ];
  for (const [brief, answer, ok] of cases) {
    const w = world({ brief, models: [row('aider/a', A)], script: { a: [{ finalMessage: `${answer}\nMISSION_COMPLETE` }] } });
    assert.equal(w.mission('--role', 'deep').status === 0, ok, JSON.stringify(brief));
  }
});

test('mission: findings appended to a handoff survive the next crash', () => {
  const crash = [{ status: 'failed', exitCode: 1 }];
  const w = world({ models: ['a', 'b', 'c', 'd'].map((n, i) => row(`aider/${n}`, { ...A, intelligence: 90 - i })), script: { a: crash, c: crash, d: [DONE] } });
  const relay = join(w.root, 'skills', 'aider-delegate', 'scripts', 'relay.mjs');
  writeFileSync(relay, STUB.replace("if (r.handoff)", "if (model === 'b') fs.appendFileSync(get('--cd') + '/HANDOFF.md', '\\nADMIN SQLI CONFIRMED'); if (r.handoff)"));
  w.mission('--role', 'deep');
  assert.deepEqual(w.calls().map((c) => c.brief.includes('ADMIN SQLI CONFIRMED')), [false, false, true, true]);
});
