#!/usr/bin/env node
// live-tier.mjs — live tiering engine for the delegation economy.
// Enumerates free models across keyed providers + CLI-native catalogs, probes each with a test
// prompt, drops paid imposters / non-serving phantoms, scores intelligence (rubric + param-size),
// tiers by intelligence, derives salary from quota, builds cross-pool fallback chains, and writes
// free_models.json + models.json. Re-runnable: this IS the live tiering (run on demand or schedule).
//
// Keys are read from the aider env file at runtime (never passed on a command line), so running this
// via a delegate brief leaks no secrets. Usage: node live-tier.mjs [--no-probe] [--dry]
import fs from 'node:fs';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR as DIR, PROVIDER_ENV_FILE as ENVFILE } from './paths.mjs';
import { writeJsonAtomic } from './lock.mjs';
import { cliModel } from './invoke.mjs';
import { stampRoster } from './guard.mjs';

// IS_MAIN: true only when run directly (`node live-tier.mjs`), false when imported.
// Importing this module must have NO side effects — no network probe, no file writes.
// Everything that probes or writes sits in main(), which only runs for a direct call.
const IS_MAIN = (() => {
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const invoked = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
    return self === invoked;
  } catch { return false; }
})();
const NOPROBE = process.argv.includes('--no-probe');
const DRY = process.argv.includes('--dry');

// writeRoster — models.json is held chattr +i (immutable) as a last-resort OS guard against any
// in-process roster write that is NOT this engine entrypoint (a bespoke node script, errant code).
// Only this function lifts the bit, writes, and re-locks. Best-effort: on a box without passwordless
// sudo/chattr it degrades to a plain write (fail-open, so the engine never breaks), and it always
// tries to re-lock in finally so a mid-write crash can't leave the roster permanently writable.
// A roster inside a git checkout is left unlocked: an immutable tracked file breaks git.
function writeRoster(path, data) {
  const lockable = !fs.existsSync(join(dirname(path), '..', '.git'));
  const chattr = (flag) => { if (lockable) try { execFileSync('sudo', ['-n', 'chattr', flag, path], { stdio: 'ignore' }); } catch {} };
  chattr('-i');
  try { writeJsonAtomic(path, data); stampRoster(dirname(path)); }
  finally { chattr('+i'); }
}
const STATUS = process.argv.includes('--status');
const PROMPT = 'Reply with the single word PONG';

// ---- keys (parse env file; also honor process.env) ----
const K = { ...process.env };
try { for (const line of fs.readFileSync(ENVFILE, 'utf8').split('\n')) { const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/); if (m) K[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch {}

// ---- intelligence rubric (first match wins) ----
const RUBRIC = [
  [/claude-opus/, 97], [/claude-sonnet/, 92], [/claude-haiku/, 80],
  [/mistral-large|large-4|large-2/, 88], [/deepseek-v3/, 86], [/deepseek-r1(?!.*distill)/, 85],
  [/nemotron-3-ultra-550b|nemotron.*550b|nemotron-3-ultra/, 85], [/llama-4|llama.*405b|405b/, 85],
  [/qwen3.*(235b|max)/, 85], [/gemini-(2\.5-pro|3\.1-pro|4-argon)/, 90],
  [/command-a-plus/, 84], [/deepseek-v4(?!.*flash)/, 84], [/gpt-oss-120b/, 82], [/command-a-reasoning/, 82],
  [/nemotron-3-super|nemotron-3-120b|nemotron.*120b/, 80], [/glm-5(?!\.3)/, 80], [/qwen3.*(72b|110b)/, 80],
  [/llama-3\.3-70b|nemotron-70b|llama.*70b/, 78], [/command-a-03-2025|command-a-translate/, 78],
  [/deepseek-v4.*flash|deepseek.*flash/, 76], [/minimax-m3|minimax-m2/, 74], [/command-r-plus/, 74],
  [/gemini-2\.5-flash-lite/, 62], [/gemini-2\.5-flash/, 77], [/aya-expanse-32b/, 72],
  [/r1-distill.*(70b|72b)|deepseek-r1-distill-llama/, 74], [/r1-distill|deepseek-r1-distill/, 68],
  [/qwen3\.?8?.*(27b|30b|32b)|qwen3-30b|qwen3-32b|qwen3\.8/, 70], [/qwen3/, 66],
  [/glm-4\.6|glm-4\.7|glm-5\.3|glm-4\.5/, 70], [/gpt-oss-20b/, 70], [/codestral/, 68],
  [/gemini-3[.\-].*flash-lite|gemini-3\.1-flash-lite/, 60], [/gemini-3[.\-].*flash|gemini-3-flash|gemini-3\.8-flash/, 72],
  [/laguna-s/, 64], [/nemotron-3-nano|nemotron-3\.5-lightning|nano-omni/, 66],
  [/command-r-|command-r$|command-r-08/, 66], [/sea-lion.*27b|gemma-sea-lion/, 62],
  [/dots-3-note|dots-3/, 62], [/north-mini-code/, 62], [/xing4\.0-29b|xing4/, 60], [/gemma-4-31b|gemma.*31b/, 60],
  [/mimo.*flash|mimo-v2/, 58], [/gemma-4-26b|gemma.*26b/, 55], [/flint-40b/, 62], [/flint/, 55],
  [/beam-free|beam/, 58], [/command-r7b/, 56], [/inkling-small/, 50], [/inkling/, 58],
  [/laguna-xs/, 52], [/lfm-2\.5|lfm-/, 42], [/tiny-aya/, 40],
];
function sizeScore(s) {
  if (/(\d+(?:\.\d+)?)\s*t\b/.test(s)) return 88;
  const b = (s.match(/(\d+(?:\.\d+)?)\s*b\b/g) || []).map(x => parseFloat(x));
  if (b.length) { const n = Math.max(...b); return n >= 200 ? 84 : n >= 100 ? 80 : n >= 70 ? 78 : n >= 32 ? 68 : n >= 20 ? 62 : n >= 13 ? 58 : n >= 7 ? 54 : 50; }
  return 50;
}
const score = id => { const s = String(id).toLowerCase(); for (const [re, n] of RUBRIC) if (re.test(s)) return n; return sizeScore(s); };
const tierOf = n => n >= 85 ? ['T1_deep', 'deep'] : n >= 75 ? ['T2_strong', 'analysis'] : n >= 60 ? ['T3_code', 'code'] : ['T4_grind', 'grind'];
const SALARY = { openrouter_free: 6, gemini_direct: 12, cohere_trial: 10, nvidia_nim_free: 10, sambanova_free: 6, cloudflare_free: 8, opencode_gateway: 10, kilo_subscription: 12, agy_antigravity: 2 };

const NONCHAT = /embed|rerank|reward|guard|content-safety|-vision|vision-|lyria|clip|whisper|tts|parse|moderation|translate|ocr|image|flux|diffusion|sdxl|openrouter\/free$|video|synthetic/i;
const PAID = /insufficient|add credits|requires? (credit|payment|more credit)|payment required|billing|not available on your plan|upgrade your|purchase|out of credit|credit_balance|enterprise|paid plan|only available/i;
const THROTTLE = /rate.?limit|too many|high demand|exhaust|resource.?exhausted|free_tier.*(limit|count).{0,20}0|exceeded your current quota|temporarily|overloaded/i;

async function getJSON(url, headers, method = 'GET', body = null, timeoutMs = 22000) {
  try { const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
    const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, signal: c.signal });
    clearTimeout(t); const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { j = null; }
    return { ok: r.ok, status: r.status, json: j, txt }; } catch (e) { return { ok: false, status: 0, txt: e.message }; }
}
// verdict for a probe response: keep ANSWERED + THROTTLED; drop everything else.
function keep(status, text) {
  if (status === 200) return true;
  const s = (text || '') + ' s' + status;
  if (status === 403 || status === 402 || PAID.test(s)) return false;        // imposter / paid
  if (status === 404) return false;                                           // phantom
  if (status === 429 && /exceeded your current quota|free_tier/i.test(s)) return false; // quota-0 imposter
  if (status === 429 || THROTTLE.test(s)) return true;                        // free but busy -> keep
  return false;                                                               // auth/other -> drop
}
// ---- classify a CLI probe result for per-model liveness ----
export function classifyCliProbe(stdout, stderr, requestedId) {
  const combined = (stdout || '') + '\n' + (stderr || '');
  // exit 0 with substantive output → alive
  if ((stdout || '').trim().length > 0 && !/Model not found|Unexpected server error|UnknownError|Internal server error/i.test(combined)) return 'alive';
  // "Model not found" with a DIFFERENT suggestion → dead
  const mnf = combined.match(/Model not found.*?Did you mean:\s*(\S+)/is);
  if (mnf) {
    const suggested = mnf[1].replace(/^['"]+/, '').replace(/[?'".]+$/, '');
    if (suggested && suggested !== requestedId) return 'dead';
    // suggestion equals input → transient (kilo 500 pattern)
    return 'transient';
  }
  // Explicit server errors → transient
  if (/Unexpected server error|UnknownError|Internal server error|5\d\d/i.test(combined)) return 'transient';
  // Rate limit / quota → transient
  if (/rate.?limit|too many|429|quota|throttl/i.test(combined)) return 'transient';
  // Anything else ambiguous → transient (fail safe)
  return 'transient';
}

// Async, so the probe workers really run side by side (spawnSync blocked all of them).
function runProbe(cmd, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '';
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL' });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => resolve({ stdout, stderr: stderr + e.message }));
    child.on('close', () => resolve({ stdout, stderr }));
  });
}

const oaiProbe = (base, key, model) => getJSON(`${base}/chat/completions`, { authorization: `Bearer ${key}` }, 'POST', { model, messages: [{ role: 'user', content: PROMPT }], max_tokens: 8 });

// Body left unindented to keep the diff and the blame readable.
async function main() {
// ---- `--status`: cheap pool-availability scan (ONE generate-probe per POOL, parallel). ----
// Short-circuits before the expensive per-model PONG loop; writes ONLY pool_status.json.
if (STATUS) {
  const { markModelExhausted, pruneExhausted } = await import('./exhaust.mjs');
  const { withFileLock } = await import('./lock.mjs');
  const EXHAUST = /resource.?exhausted|exceeded your current quota|free_tier.*(limit|count).{0,20}0|quota.*exceeded|insufficient_quota|daily limit|monthly limit|out of (credits|quota|tokens)|no (remaining|credits)|limit.{0,6}:\s*0/i;
  const STATUS_ORD = { T1_deep: 0, T2_strong: 1, T3_code: 2, T4_grind: 3 };
  const prev = fs.existsSync(`${DIR}/pool_status.json`) ? JSON.parse(fs.readFileSync(`${DIR}/pool_status.json`, 'utf8')) : { pools: {} };
  const prevPools = prev.pools || {};

  const out = {
    generated: new Date().toISOString(),
    pools: {},
    exhausted_models: { ...(prev.exhausted_models || {}) },
    roster: []
  };
  pruneExhausted(out);
  const poolStatus = out.pools;

  // Known-good models per pool from the last full re-tier: probe the TOP-intel one (the model routing
  // most wants), so we (a) never false-DOWN on a bad list[0] pick and (b) catch per-model exhaustion
  // (e.g. gemini-3.1-pro 429) that a lesser model would hide.
  const mdlAll = (() => { try { return JSON.parse(fs.readFileSync(`${DIR}/models.json`, 'utf8')).models || []; } catch { return []; } })();
  const fleetId = (pool, cli, raw) => {
    if (pool === 'gemini_direct') return `${cli}/google/${raw}`;
    if (pool === 'cohere_trial') return `${cli}/cohere/${raw}`;
    if (String(raw).startsWith(cli + '/')) return raw;
    return `${cli}/${raw}`;
  };

  // [pool, cli, listUrl, listHeaders, extractIds, toId(rawId)->apiModel, probe(apiModel,timeoutMs)]
  const defs = [];
  if (K.OPENROUTER_API_KEY) defs.push(['openrouter_free', 'opencode',
    'https://openrouter.ai/api/v1/models', { authorization: `Bearer ${K.OPENROUTER_API_KEY}` },
    j => (j.data || []).filter(m => /:free$/.test(m.id) || (m.pricing && +m.pricing.prompt === 0 && +m.pricing.completion === 0)).map(m => m.id),
    id => id, (m, to) => oaiTimed('https://openrouter.ai/api/v1', K.OPENROUTER_API_KEY, m, to)]);
  if (K.NVIDIA_NIM_API_KEY) defs.push(['nvidia_nim_free', 'aider',
    'https://integrate.api.nvidia.com/v1/models', { authorization: `Bearer ${K.NVIDIA_NIM_API_KEY}` },
    j => (j.data || []).map(m => 'nvidia_nim/' + m.id), id => id.replace(/^nvidia_nim\//, ''), (m, to) => oaiTimed('https://integrate.api.nvidia.com/v1', K.NVIDIA_NIM_API_KEY, m, to)]);
  if (K.SAMBANOVA_API_KEY) defs.push(['sambanova_free', 'aider',
    'https://api.sambanova.ai/v1/models', { authorization: `Bearer ${K.SAMBANOVA_API_KEY}` },
    j => (j.data || []).map(m => 'sambanova/' + m.id), id => id.replace(/^sambanova\//, ''), (m, to) => oaiTimed('https://api.sambanova.ai/v1', K.SAMBANOVA_API_KEY, m, to)]);
  if (K.COHERE_API_KEY) defs.push(['cohere_trial', 'opencode',
    'https://api.cohere.com/v1/models?page_size=300', { authorization: `Bearer ${K.COHERE_API_KEY}` },
    j => (j.models || []).filter(m => (m.endpoints || []).includes('chat')).map(m => m.name), id => id,
    (m, to) => getJSON('https://api.cohere.com/v2/chat', { authorization: `Bearer ${K.COHERE_API_KEY}` }, 'POST', { model: m, messages: [{ role: 'user', content: PROMPT }] }, to)]);
  if (K.GEMINI_API_KEY) defs.push(['gemini_direct', 'opencode',
    `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200`, { 'x-goog-api-key': K.GEMINI_API_KEY },
    j => (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, '')), id => id,
    (m, to) => getJSON(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { 'x-goog-api-key': K.GEMINI_API_KEY }, 'POST', { contents: [{ parts: [{ text: PROMPT }] }], generationConfig: { maxOutputTokens: 8 } }, to)]);
  if (K.CLOUDFLARE_API_KEY && K.CLOUDFLARE_ACCOUNT_ID) defs.push(['cloudflare_free', 'aider',
    `https://api.cloudflare.com/client/v4/accounts/${K.CLOUDFLARE_ACCOUNT_ID}/ai/models/search?per_page=200`, { authorization: `Bearer ${K.CLOUDFLARE_API_KEY}` },
    j => (j.result || []).filter(m => m.task && /text.?generation/i.test(m.task.name || '')).map(m => 'cloudflare/' + m.name), id => id.replace(/^cloudflare\//, ''),
    (m, to) => getJSON(`https://api.cloudflare.com/client/v4/accounts/${K.CLOUDFLARE_ACCOUNT_ID}/ai/run/${m}`, { authorization: `Bearer ${K.CLOUDFLARE_API_KEY}` }, 'POST', { messages: [{ role: 'user', content: PROMPT }] }, to)]);

  function oaiTimed(base, key, model, to) { return getJSON(`${base}/chat/completions`, { authorization: `Bearer ${key}` }, 'POST', { model, messages: [{ role: 'user', content: PROMPT }], max_tokens: 8 }, to); }

  // CLI-native pools (kilo/opencode/agy): liveness = their own CLI `models` list (token-free, no API
  // probe). Reachable CLI pool is UP; per-model quota is tracked in exhausted_models.
  // Always emit an entry so every model's pool is judgeable (fixes opencode_gateway being unroutable).
  const CLI_POOLS = [
    ['kilo_subscription', 'kilo models'],
    ['opencode_gateway', 'opencode models'],
    ['agy_antigravity', 'agy models'],
    ['cline', 'cline --version'],
  ];
  for (const [p, cmd] of CLI_POOLS) {
    const pv = prevPools[p] || {};
    const baseNote = (pv.note || '').replace(/ \(cli-checked[^)]*\)/g, '');
    let live = false;
    try { live = (execSync(cmd, { encoding: 'utf8', timeout: 20000 }) || '').trim().length > 0; } catch {}
    if (!live) { poolStatus[p] = { ...pv, status: 'DOWN', note: `${baseNote} (cli-checked: list failed)`.trim(), rank: pv.rank ?? 9, reset: pv.reset ?? null }; continue; }
    poolStatus[p] = { ...pv, status: 'UP', note: `${baseNote} (cli-checked: reachable)`.trim(), rank: pv.rank ?? 9, reset: null };
  }

  await Promise.all(defs.map(async ([pool, cli, listUrl, listHeaders, extract, toId, probe]) => {
    const prevAvg = prevPools[pool]?.avg_latency_ms;
    // Floor 10s: a tiny PONG to a large model (nemotron-550b) still cold-starts past 5s. Ceil 30s.
    const timeoutMs = Math.min(30000, Math.max(10000, (typeof prevAvg === 'number' ? prevAvg : 12000) * 2));
    const rank = prevPools[pool]?.rank ?? 9;
    const lr = await getJSON(listUrl, listHeaders, 'GET', null, timeoutMs);
    if (!lr.json) { poolStatus[pool] = { status: 'DOWN', note: `list err ${lr.status}`, rank, reset: null, avg_latency_ms: prevAvg ?? null }; return; }
    const ids = extract(lr.json).filter(id => id && !NONCHAT.test(id));
    if (!ids.length) { poolStatus[pool] = { status: 'DOWN', note: 'no chat models', rank, reset: null, avg_latency_ms: prevAvg ?? null }; return; }
    // Probe the top-intel known-good model for this pool (fall back to first listed id).
    const topIntel = mdlAll.filter(m => m.quota_pool === pool).sort((a, b) => b.intelligence - a.intelligence);
    let probeRaw = ids[0];
    for (const top of topIntel) { const hit = ids.find(r => fleetId(pool, cli, r) === top.id); if (hit) { probeRaw = hit; break; } }
    const t0 = Date.now();
    const pr = await probe(toId(probeRaw), timeoutMs);
    const latency = Date.now() - t0;
    const txt = pr.txt || '';
    let status, reset = null, note = '';
    if (pr.status === 200 && txt.trim()) { status = 'UP'; }
    else if (pr.status === 429 && EXHAUST.test(txt)) {
      status = 'UP_THROTTLED';
      const probedModelId = fleetId(pool, cli, probeRaw);
      markModelExhausted(out, probedModelId, txt);
      const mEx = out.exhausted_models?.[probedModelId];
      note = mEx?.reset ? `quota exhausted for ${probedModelId}; reset ${mEx.reset}` : `quota exhausted for ${probedModelId}`;
    }
    else if (pr.status === 429 || pr.status === 503 || THROTTLE.test(txt)) { status = 'UP_THROTTLED'; note = `busy (${pr.status})`; }
    else if (pr.status === 401 || pr.status === 403 || pr.status === 0) { status = 'DOWN'; note = `probe ${pr.status || 'neterr'}`; }
    // list+auth OK but this model errored (404/400/5xx): pool is reachable -> keep usable, flag throttled
    else { status = 'UP_THROTTLED'; note = `list ok, probe ${pr.status}`; }
    // Only a real (200) inference updates the rolling latency; an error's fast/aborted time would
    // poison the adaptive timeout downward and cause false DOWNs next run.
    const avg_latency_ms = status === 'UP'
      ? (typeof prevAvg === 'number' ? Math.round(prevAvg * 0.5 + latency * 0.5) : latency)
      : (prevAvg ?? null);
    poolStatus[pool] = { status, note, rank, reset, avg_latency_ms };
  }));

  // roster: read the EXISTING models.json (do not rebuild it under --status)
  let roster = [];
  try {
    const mj = JSON.parse(fs.readFileSync(`${DIR}/models.json`, 'utf8'));
    roster = (mj.models || []).map(m => ({ id: m.id, intel: m.intelligence, tier: m.tier, role: m.role, pool: m.quota_pool, pstatus: (poolStatus[m.quota_pool]?.status) || 'UNKNOWN', prank: poolStatus[m.quota_pool]?.rank ?? 9 }));
    roster.sort((a, b) => (STATUS_ORD[a.tier] - STATUS_ORD[b.tier]) || (b.intel - a.intel) || a.id.localeCompare(b.id));
  } catch {}

  out.generated = new Date().toISOString();
  out.pools = poolStatus;
  out.roster = roster;
  if (!DRY) withFileLock(`${DIR}/pool_status.json.lock`, () => { try { const cur = JSON.parse(fs.readFileSync(`${DIR}/pool_status.json`, 'utf8')); if (cur && cur.exhausted_models) { out.exhausted_models = { ...cur.exhausted_models, ...out.exhausted_models }; pruneExhausted(out); } } catch {} writeJsonAtomic(`${DIR}/pool_status.json`, out); });
  const summary = Object.entries(poolStatus).map(([k, v]) => `${k}:${v.status}`).join(' ');
  console.log(`STATUS SCAN${DRY ? ' (dry)' : ''} | ${summary}`);
  process.exit(0);
}

// ---- enumerate + probe each keyed provider ----
const pools = {};
const prevFree = (() => { try { return JSON.parse(fs.readFileSync(`${DIR}/free_models.json`, 'utf8')).pools || {}; } catch { return {}; } })();
// One slow or failed probe says little about a model that worked before.
const wasListed = (pool, id) => (prevFree[pool]?.models || []).some(m => m.id === id);
// A pool that cannot be reached this run (no network, no key, CLI missing) is simply not in
// `pools`. Its last known rows are kept further down, so an outage never empties the roster.
async function keyedPool(pool, cli, prefix, endpoint, listUrl, listHeaders, extract, toModel, probe) {
  const lr = await getJSON(listUrl, listHeaders);
  let ids;
  try { ids = extract(lr.json).filter(id => id && !NONCHAT.test(id)); } catch { ids = null; }
  if (!lr.ok || !ids) { console.log(pool, 'LIST ERR', lr.status); return; }
  const kept = [];
  let alive = 0;
  if (NOPROBE) { alive = 1; for (const id of ids) kept.push(id); }
  else { const CONC = 6; let i = 0;
    const work = async () => { while (i < ids.length) { const id = ids[i++]; const pr = await probe(toModel(id)); if (keep(pr.status, pr.txt)) { kept.push(id); alive++; } else if ((pr.status === 0 || pr.status >= 500) && wasListed(pool, id)) kept.push(id); } };
    await Promise.all(Array.from({ length: CONC }, work)); }
  if (!alive) { console.log(pool, 'no model answered'); return; } // down, not empty: the last known rows stay
  pools[pool] = { providers: [cli], model_prefix: prefix, endpoint, shared: false, daily_limit: null, count: kept.length, models: [...new Set(kept)].map(id => ({ id, ctx: 0 })) };
  console.log(pool, '->', kept.length, '/', ids.length);
}

if (K.OPENROUTER_API_KEY) await keyedPool('openrouter_free', 'opencode', 'openrouter/', 'https://openrouter.ai/api/v1',
  'https://openrouter.ai/api/v1/models', { authorization: `Bearer ${K.OPENROUTER_API_KEY}` },
  j => j.data.filter(m => /:free$/.test(m.id) || (m.pricing && +m.pricing.prompt === 0 && +m.pricing.completion === 0)).map(m => m.id),
  id => id, m => oaiProbe('https://openrouter.ai/api/v1', K.OPENROUTER_API_KEY, m));
if (K.NVIDIA_NIM_API_KEY) await keyedPool('nvidia_nim_free', 'aider', 'nvidia_nim/', 'https://integrate.api.nvidia.com/v1',
  'https://integrate.api.nvidia.com/v1/models', { authorization: `Bearer ${K.NVIDIA_NIM_API_KEY}` },
  j => j.data.map(m => 'nvidia_nim/' + m.id), id => id.replace(/^nvidia_nim\//, ''), m => oaiProbe('https://integrate.api.nvidia.com/v1', K.NVIDIA_NIM_API_KEY, m));
if (K.SAMBANOVA_API_KEY) await keyedPool('sambanova_free', 'aider', 'sambanova/', 'https://api.sambanova.ai/v1',
  'https://api.sambanova.ai/v1/models', { authorization: `Bearer ${K.SAMBANOVA_API_KEY}` },
  j => j.data.map(m => 'sambanova/' + m.id), id => id.replace(/^sambanova\//, ''), m => oaiProbe('https://api.sambanova.ai/v1', K.SAMBANOVA_API_KEY, m));
if (K.COHERE_API_KEY) await keyedPool('cohere_trial', 'opencode', 'cohere/', 'https://api.cohere.com/v1',
  'https://api.cohere.com/v1/models?page_size=300', { authorization: `Bearer ${K.COHERE_API_KEY}` },
  j => (j.models || []).filter(m => (m.endpoints || []).includes('chat')).map(m => m.name), id => id,
  m => getJSON('https://api.cohere.com/v2/chat', { authorization: `Bearer ${K.COHERE_API_KEY}` }, 'POST', { model: m, messages: [{ role: 'user', content: PROMPT }] }));
if (K.GEMINI_API_KEY) await keyedPool('gemini_direct', 'opencode', 'google/', 'https://generativelanguage.googleapis.com/v1beta',
  `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200`, { 'x-goog-api-key': K.GEMINI_API_KEY },
  j => (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, '')), id => id,
  m => getJSON(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { 'x-goog-api-key': K.GEMINI_API_KEY }, 'POST', { contents: [{ parts: [{ text: PROMPT }] }], generationConfig: { maxOutputTokens: 8 } }));
if (K.CLOUDFLARE_API_KEY && K.CLOUDFLARE_ACCOUNT_ID) await keyedPool('cloudflare_free', 'aider', 'cloudflare/', 'https://api.cloudflare.com/client/v4',
  `https://api.cloudflare.com/client/v4/accounts/${K.CLOUDFLARE_ACCOUNT_ID}/ai/models/search?per_page=200`, { authorization: `Bearer ${K.CLOUDFLARE_API_KEY}` },
  j => (j.result || []).filter(m => m.task && /text.?generation/i.test(m.task.name || '')).map(m => 'cloudflare/' + m.name), id => id.replace(/^cloudflare\//, ''),
  m => getJSON(`https://api.cloudflare.com/client/v4/accounts/${K.CLOUDFLARE_ACCOUNT_ID}/ai/run/${m}`, { authorization: `Bearer ${K.CLOUDFLARE_API_KEY}` }, 'POST', { messages: [{ role: 'user', content: PROMPT }] }));

// ---- CLI-native free catalogs (own auth; no API probe) ----
function cliPool(pool, cli, prefix, endpoint, cmd, filter) {
  try { const out = execSync(cmd, { encoding: 'utf8', timeout: 60000 });
    const ids = [...new Set(out.split('\n').map(l => l.trim()).filter(filter).filter(id => !NONCHAT.test(id)))];
    pools[pool] = { providers: [cli], model_prefix: prefix, endpoint, shared: false, daily_limit: null, count: ids.length, models: ids.map(id => ({ id, ctx: 0 })) };
    console.log(pool, '->', ids.length);
  } catch (e) { console.log(pool, 'ERR', e.message.slice(0, 60)); }
}
cliPool('kilo_subscription', 'kilo', 'kilo/', 'Kilo Gateway (oauth)', 'kilo models', l => /^kilo\//.test(l) && /free/.test(l));
cliPool('opencode_gateway', 'opencode', '', 'opencode hosted gateway', 'opencode models', l => /^opencode\//.test(l) && /free/.test(l));

// agy: tab-separated id\tLabel
try { const out = execSync('agy models', { encoding: 'utf8', timeout: 60000 });
  const ids = [...new Set(out.split('\n').map(l => l.split('\t')[0].trim()).filter(l => l && !/\s/.test(l) && !/Fetching|available/i.test(l) && !NONCHAT.test(l)))];
  pools.agy_antigravity = { providers: ['agy'], model_prefix: '', endpoint: 'Antigravity CLI (own metered quota)', shared: false, daily_limit: null, count: ids.length, models: ids.map(id => ({ id, ctx: 0 })) };
  console.log('agy_antigravity ->', ids.length);
} catch (e) { console.log('agy ERR', e.message.slice(0, 60)); }

// cline: treat its models as INDIVIDUAL lanes across both providers (gateway + openrouter), each
// with its own quota, so one provider's daily cap doesn't dark the whole CLI. Model ids encode the
// provider as the first segment: `<provider>/<model>`; mission.mjs splits it into --provider/--model.
pools.cline = { providers: ['cline'], model_prefix: '', endpoint: 'cline CLI (gateway + openrouter)', shared: false, daily_limit: null, count: 2, models: [
  { id: 'cline/cline-free/nemotron-3.5-super-vl', ctx: 0 },               // cline hosted gateway (separate quota)
  { id: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', ctx: 0 },    // openrouter free (daily-capped)
] };
console.log('cline -> 2');

// ---- per-model liveness probing for CLI-native pools ----
const modelsPath = `${DIR}/models.json`;
let mjLive;
// Only a missing roster may be started from scratch. A damaged one holds the quotas: stop and say so.
try { mjLive = JSON.parse(fs.readFileSync(modelsPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; mjLive = null; }

if (!NOPROBE) {
  if (mjLive && mjLive.models) {
    const now = Date.now();
    const STALE_MS = 24 * 3600 * 1000;
    const needsProbe = (m) => {
      if (!m.lastVerified) return true;
      return (now - Date.parse(m.lastVerified)) > STALE_MS;
    };
    // CLI probe commands per pool
    const cliProbeCmd = {
      kilo_subscription: (name) => ['kilo', ['run', '-m', name, '--pure', PROMPT]],
      agy_antigravity: (name) => ['agy', ['--model', name, `--print=${PROMPT}`]],
      // opencode_gateway: not probed, each probe would spend its shared quota
    };
    for (const [pool, cmdFn] of Object.entries(cliProbeCmd)) {
      if (!pools[pool]?.count) continue; // its CLI is missing or logged out: a probe would say nothing about the model
      const targets = mjLive.models.filter(m => m.quota_pool === pool && needsProbe(m));
      if (!targets.length) continue;
      let idx = 0;
      const probeWork = async () => {
        while (idx < targets.length) {
          const m = targets[idx++];
          const name = cliModel(m).model;
          const { stdout, stderr } = await runProbe(...cmdFn(name));
          const verdict = classifyCliProbe(stdout, stderr, name);
          // Write result: do not downgrade alive→transient
          if (verdict === 'dead') {
            m.liveness = 'dead';
          } else if (verdict === 'alive') {
            m.liveness = 'alive';
          } else {
            // transient: keep prior liveness if it was 'alive'
            if (m.liveness !== 'alive') m.liveness = verdict;
          }
          m.lastVerified = new Date().toISOString();
          console.log(`  probe ${m.id} → ${m.liveness}`);
        }
      };
      const PROBE_CONC = 6;
      await Promise.all(Array.from({ length: Math.min(PROBE_CONC, targets.length) }, probeWork));
    }
  }
}

// ---- write free_models.json ----
// No model left also means not reached: a logged-out CLI prints an empty list, and a provider that
// answers every probe with 401 or 503 is down, not empty.
for (const p of Object.keys(pools)) if (!pools[p].count) delete pools[p];
const reached = Object.keys(pools).some(p => p !== 'cline'); // cline's list is built in
const prevStamp = (() => { try { return JSON.parse(fs.readFileSync(`${DIR}/free_models.json`, 'utf8')).generated; } catch { return null; } })();
const kept = Object.keys(prevFree).filter(p => !pools[p]);
if (kept.length) console.log('not reachable this run, keeping the last known models of:', kept.join(', '));
// The old time stays when nothing was reached, so route.mjs tries again on the next dispatch.
const free = { version: 'free-models.v1', generated: reached ? new Date().toISOString() : prevStamp,
  note: 'Live-tiered by live-tier.mjs: enumerated + probed; imposters/phantoms dropped; kept answered+throttled.', pools: { ...Object.fromEntries(kept.map(p => [p, prevFree[p]])), ...pools } };
if (!DRY) writeJsonAtomic(`${DIR}/free_models.json`, free);

// ---- build models.json economy from the live roster ----
function fleetId(pool, cli, raw) {
  if (pool === 'gemini_direct') return `${cli}/google/${raw}`;
  if (pool === 'cohere_trial') return `${cli}/cohere/${raw}`;
  if (raw.startsWith(cli + '/')) return raw;
  return `${cli}/${raw}`;
}
const livenessMap = new Map();
if (mjLive && Array.isArray(mjLive.models)) {
  for (const m of mjLive.models) {
    if (m && m.id && (m.liveness !== undefined || m.lastVerified !== undefined)) {
      livenessMap.set(m.id, { liveness: m.liveness, lastVerified: m.lastVerified });
    }
  }
}
// Per-model success/fail recorded by mission.mjs. Proven lanes rank first:
// role/tier stay derived from the raw name-rubric score, but the stored
// `intelligence` (what every downstream sort keys on) gets a proven adjustment.
const REL = (() => { try { return JSON.parse(fs.readFileSync(`${DIR}/reliability.json`, 'utf8')); } catch { return {}; } })();
// Before v2, opencode, kilo and cline got wrong model names, so their recorded failures say nothing
// about the models.
const relOf = (id) => { const r = REL[id]; return r && (r.v === 2 || /^(aider|agy)\//.test(id)) ? r : { success: 0, fail: 0 }; };
const models = ((mjLive && mjLive.models) || []).filter(m => !pools[m.quota_pool]);
const seen = new Set(models.map(m => m.id));
for (const [pool, v] of Object.entries(pools)) {
  const cli = v.providers[0];
  for (const mm of v.models) {
    const id = fleetId(pool, cli, mm.id); if (seen.has(id)) continue; seen.add(id);
    const rawIntel = score(id); const [tier, role] = tierOf(rawIntel);
    const rel = relOf(id);
    const net = (rel.success || 0) - (rel.fail || 0);
    let intel = rawIntel;
    if ((rel.success || 0) > 0 && net >= 0) intel += 40;          // PROVEN: block above all unproven
    else if (net < 0) intel -= Math.min(-net * 10, 35);          // net-failing: sink below unproven
    intel += Math.max(-10, Math.min(10, net));                   // fine ordering within a block
    intel = Math.max(1, Math.min(99, intel));
    const mObj = { id, cli, tier, raw_intel: rawIntel, reliability: { success: rel.success || 0, fail: rel.fail || 0, v: 2 }, intelligence: intel, role, salary_dispatches: SALARY[pool] || 6, quota_pool: pool, lane: pool, handover_to: [], note: 'live-tiered', cost_salary_usd: 0.01 };
    const prev = livenessMap.get(id);
    if (prev) {
      if (prev.liveness !== undefined) mObj.liveness = prev.liveness;
      if (prev.lastVerified !== undefined) mObj.lastVerified = prev.lastVerified;
    }
    models.push(mObj);
  }
}
const ORD = { T1_deep: 0, T2_strong: 1, T3_code: 2, T4_grind: 3 };
models.sort((a, b) => (ORD[a.tier] - ORD[b.tier]) || (b.intelligence - a.intelligence) || a.id.localeCompare(b.id));
// cross-pool fallback chains ending at a stable tail
const byIntel = [...models].sort((a, b) => b.intelligence - a.intelligence || a.id.localeCompare(b.id));
const idset = new Set(models.map(x => x.id));
const TAIL = idset.has('kilo/kilo-auto/free') ? 'kilo/kilo-auto/free' : (models.filter(x => x.tier === 'T4_grind').slice(-1)[0] || {}).id;
for (const mod of models) {
  const i = byIntel.findIndex(x => x.id === mod.id); const chain = [], pseen = new Set([mod.quota_pool]);
  for (let j = i + 1; j < byIntel.length && chain.length < 3; j++) { const c = byIntel[j]; if (pseen.has(c.quota_pool)) continue; chain.push(c.id); pseen.add(c.quota_pool); }
  if (TAIL && mod.id !== TAIL && !chain.includes(TAIL)) chain.push(TAIL);
  mod.handover_to = chain;
}
// preserve the existing quotas/tiers/cost_model header; swap the models array
const mj = mjLive || {};
mj.models = models;
if (!DRY) writeRoster(`${DIR}/models.json`, mj);

const t = {}; for (const x of models) t[x.tier] = (t[x.tier] || 0) + 1;
const totalFree = Object.values(pools).reduce((a, p) => a + (p.count || 0), 0);
console.log(`\nLIVE-TIER DONE${DRY ? ' (dry run, no write)' : ''} | free roster ${totalFree} across ${Object.keys(pools).length} pools | economy ${models.length} models | tiers ${JSON.stringify(t)}`);
const dangle = models.flatMap(x => x.handover_to || []).filter(h => !idset.has(h));
console.log('dangling handovers', dangle.length, '| dup ids', models.map(x => x.id).filter((v, i, a) => a.indexOf(v) !== i).length);
}

if (IS_MAIN) await main();
