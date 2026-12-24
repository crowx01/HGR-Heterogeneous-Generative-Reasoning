export const MIN_INTEL = { deep: 70, analysis: 55, code: 40, grind: 0 };

// --- cyber role: pentesting/security dispatch (mission.mjs/route.mjs/pick). Not a per-model
// `role` tag; a lane filter over opencode/kilo/cline/agy ONLY (never openrouter), priority-ordered
// for security work. No MIN_INTEL floor: the priority models are low-intel flash engines on purpose.
export const CYBER_LANES = ['opencode', 'kilo', 'cline', 'agy'];
export const CYBER_PRIORITY = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode/minimax-m3.1-flash-free',
  'opencode/glm-5.3-flash-free',
];
export function isCyberModel(m) {
  if (!m || !CYBER_LANES.includes(m.cli)) return false;
  if (m.quota_pool === 'openrouter_free') return false; // exclude openrouter entirely
  if (/openrouter/.test(m.id)) return false;
  return true;
}
// Priority rank: listed models first in listed order, everything else after (then the caller's
// score/intel tiebreak decides among the rest).
export function cyberPriorityIndex(m) {
  const i = CYBER_PRIORITY.indexOf(m.id);
  return i === -1 ? CYBER_PRIORITY.length : i;
}

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelExhausted, poolUp } from './exhaust.mjs';
import { withFileLock, writeJsonAtomic } from './lock.mjs';
import { rosterModelFor } from './invoke.mjs';
import { CONFIG_DIR, assertMissionName, assertDomain } from './paths.mjs';

const MODELS_FILE = process.env.MODELS_FILE || join(CONFIG_DIR, 'models.json');
const TEMPLATE_FILE = process.env.TEMPLATE_FILE || join(CONFIG_DIR, 'ledger.template.json');

// --- Domain rules: loaded once at module init from config.json ---
let _domainRules = null;
// One bad pattern must not switch the whole domain split off, so compile them one by one.
function compile(list, name) {
  return (list || []).flatMap((s) => {
    try { return [new RegExp(s, 'i')]; } catch (e) { console.error(`WARN config.json ${name}: skipping bad pattern ${JSON.stringify(s)}: ${e.message}`); return []; }
  });
}
function loadDomainRules() {
  if (_domainRules) return _domainRules;
  try {
    const cfg = JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8'));
    const dr = cfg.domain_rules || {};
    _domainRules = {
      notional: cfg.notional_cost_pools || [],
      default_domain: dr.default_domain || 'both',
      cyber_patterns: compile(dr.cyber_patterns, 'cyber_patterns'),
      other_patterns: compile(dr.other_patterns, 'other_patterns'),
      both_patterns: compile(dr.both_patterns, 'both_patterns'),
      cyber_skills: dr.cyber_skills || [],
      soft_gate_env: dr.soft_gate_env || 'ALLOW_DOMAIN_OVERRIDE'
    };
  } catch (e) {
    console.error(`WARN no domain rules (${e.message}): every model counts as fit for every domain`);
    _domainRules = { notional: [], default_domain: 'both', cyber_patterns: [], other_patterns: [], both_patterns: [], cyber_skills: [], soft_gate_env: 'ALLOW_DOMAIN_OVERRIDE' };
  }
  return _domainRules;
}

export function getDomains(modelId, config) {
  const dr = config || loadDomainRules();
  if (dr.both_patterns.some(p => p.test(modelId))) return ['cyber', 'other'];
  if (dr.cyber_patterns.some(p => p.test(modelId))) return ['cyber'];
  if (dr.other_patterns.some(p => p.test(modelId))) return ['other'];
  if (dr.default_domain === 'cyber' || dr.default_domain === 'other') return [dr.default_domain];
  return ['cyber', 'other'];
}

export function domainMatches(taskDomain, modelDomains) {
  if (taskDomain === 'both') return true;
  return modelDomains.includes(taskDomain);
}

function withLock(mission, fn) { return withFileLock(ledgerPath(mission) + '.lock', fn); }

function loadModels() {
  return JSON.parse(readFileSync(MODELS_FILE, 'utf8'));
}

function loadTemplate() {
  try { return JSON.parse(readFileSync(TEMPLATE_FILE, 'utf8')); } catch { return {}; }
}

function ledgerPath(mission) {
  return join(CONFIG_DIR, `ledger.${assertMissionName(mission)}.json`);
}

const EMPTY_ORCHESTRATOR = { model: '', token_salary: null, dispatch_salary: null, tokens_used: 0, dispatches_made: 0, status: 'active' };

export function loadLedger(mission) {
  const path = ledgerPath(mission);
  if (!existsSync(path)) {
    const tpl = loadTemplate();
    // Not written here: pick and status only read, and an unlocked write could wipe a ledger that
    // a parallel spend has just created.
    return {
      ...tpl,
      mission_id: mission,
      started: new Date().toISOString().split('T')[0],
      objective: '',
      dispatches: {},
      pool_used: {},
      costs: {},
      tokens: {},
      chokes: [],
      handovers: [],
      outcomes: {},
      orchestrator: tpl.orchestrator || { ...EMPTY_ORCHESTRATOR },
      status: 'active'
    };
  }
  const ledger = JSON.parse(readFileSync(path, 'utf8'));
  ledger.dispatches = ledger.dispatches || {};
  ledger.pool_used = ledger.pool_used || {};
  ledger.costs = ledger.costs || {};
  ledger.tokens = ledger.tokens || {};
  ledger.chokes = ledger.chokes || [];
  ledger.handovers = ledger.handovers || [];
  ledger.outcomes = ledger.outcomes || {};
  if (!ledger.orchestrator) {
    ledger.orchestrator = { model: '', token_salary: null, dispatch_salary: null, tokens_used: 0, dispatches_made: 0, status: 'active' };
  }
  return ledger;
}

export function saveLedger(mission, ledger) {
  writeJsonAtomic(ledgerPath(mission), ledger);
}

// Read, change and save a ledger under its lock.
export function updateLedger(mission, change) {
  return withLock(mission, () => {
    const ledger = loadLedger(mission);
    const out = change(ledger);
    saveLedger(mission, ledger);
    return out;
  });
}

// --- Shared pool usage. A provider's quota is shared by every mission, so a per-mission count
// alone would hand each new mission a full pool. Counted per quota window, in one file. ---
const usagePath = () => join(CONFIG_DIR, 'pool_usage.json');

function windowKey(quota) {
  const now = new Date().toISOString();
  if (quota?.window === 'daily') return now.slice(0, 10);
  if (quota?.window === 'monthly') return now.slice(0, 7);
  return null; // unknown window: only the per-mission count applies
}

// cline can drive OpenRouter on the same key as opencode and aider, so it draws on that pool.
function meterPool(model) {
  return /^cline\/openrouter\//.test(model.id) ? 'openrouter_free' : model.quota_pool;
}

function loadUsage() {
  try { return JSON.parse(readFileSync(usagePath(), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

function poolUsed(pool, ledger, modelsData, usage) {
  const key = windowKey(modelsData.quotas?.[pool]);
  if (!key) return ledger.pool_used?.[pool] || 0;
  const u = (usage || loadUsage())[pool];
  return u && u.window === key ? u.used : 0;
}

// Checks and counts under one lock, so parallel missions cannot both take the last request.
function takeFromPool(pool, modelsData) {
  const quota = modelsData.quotas?.[pool];
  const key = windowKey(quota);
  if (!key) return true;
  return withFileLock(usagePath() + '.lock', () => {
    const usage = loadUsage();
    const cur = usage[pool]?.window === key ? usage[pool].used : 0;
    if (cur >= parseLimit(quota.limit)) return false;
    usage[pool] = { window: key, used: cur + 1 };
    writeJsonAtomic(usagePath(), usage);
    return true;
  });
}

export function chokedId(entry) {
  return typeof entry === 'string' ? entry : (entry && entry.id);
}

export function isProbationActive(entry, nowMs) {
  if (typeof entry === 'string') return true;
  if (!entry || typeof entry !== 'object') return true;
  if (entry.probationary !== true) return true;
  if (typeof entry.retry_after_ts !== 'number') return true;
  return nowMs < entry.retry_after_ts;
}
// A missing salary means no cap. Zero means zero.
function salaryOf(model) {
  return typeof model.salary_dispatches === 'number' ? model.salary_dispatches : Infinity;
}
function parseLimit(limit) {
  if (typeof limit === 'number') return limit;
  if (typeof limit === 'string') {
    const m = limit.match(/\d[\d,]*/);
    if (m) return parseInt(m[0].replace(/,/g, ''), 10);
  }
  return Infinity;
}

function readPoolStatus() {
  try { return JSON.parse(readFileSync(join(CONFIG_DIR, 'pool_status.json'), 'utf8')); } catch { return null; }
}

// Reads the live state once, so ranking a whole roster does not re-read the files per model.
export function eligibility(ledger, modelsData, task, poolStatus = readPoolStatus()) {
  const live = { poolStatus, usage: loadUsage() };
  return (model) => isEligible(model, ledger, modelsData, task, live);
}

export function isEligible(model, ledger, modelsData, task, live) {
  const poolStatus = live ? live.poolStatus : readPoolStatus();
  if (poolStatus) {
    if (modelExhausted(poolStatus, model.id)) return false;
    if (poolStatus.pools && Object.keys(poolStatus.pools).length && model.quota_pool && !poolUp(poolStatus, model.quota_pool)) return false;
    const shared = meterPool(model);
    if (poolStatus.pools?.[shared] && !poolUp(poolStatus, shared)) return false;
  }

  if (model.tier === 'DEAD' || model.tier?.status === 'dead') return false;
  if (model.liveness === 'dead') {
    const alreadyRevived = Boolean(ledger?.revived_once && ledger.revived_once[model.id]);
    if (alreadyRevived) return false;
    const sameTier = (modelsData?.models || []).filter(m => {
      const mTier = typeof m.tier === 'object' ? m.tier?.name : m.tier;
      const modelTier = typeof model.tier === 'object' ? model.tier?.name : model.tier;
      return m.role === model.role && mTier === modelTier && m.id !== model.id;
    });
    // Last resort only: one trial per mission, and only when nothing in its tier is alive.
    if (sameTier.some(m => m.liveness !== 'dead')) return false;
  }
  const chokeEntry = (ledger.chokes || []).find(e => chokedId(e) === model.id);
  if (chokeEntry) {
    if (typeof chokeEntry === 'string') return false;
    if (chokeEntry.probationary === true && !isProbationActive(chokeEntry, Date.now())) {
      // allow one trial
    } else {
      return false;
    }
  }

  const used = ledger.dispatches?.[model.id] || 0;
  const salary = salaryOf(model);
  if (used >= salary) return false;

  // Some CLIs report list price even on a free tier. Pools named in config.json notional_cost_pools
  // keep those numbers in the ledger without tripping the dollar wall.
  if (typeof model.cost_salary_usd === 'number' && !loadDomainRules().notional.includes(model.quota_pool)) {
    const spent = ledger.costs?.[model.id] || 0;
    if (spent >= model.cost_salary_usd) return false;
  }

  if (typeof model.token_salary === 'number') {
    const spentTokens = ledger.tokens?.[model.id] || 0;
    if (spentTokens >= model.token_salary) return false;
  }

  const pool = meterPool(model);
  if (pool && modelsData.quotas?.[pool]) {
    const poolLimit = parseLimit(modelsData.quotas[pool].limit);
    if (poolLimit !== Infinity && poolUsed(pool, ledger, modelsData, live?.usage) >= poolLimit) return false;
  }

  // Domain filtering: when task.domain is set, reject models whose domains don't match
  if (task && task.domain && task.domain !== 'both') {
    const modelDomains = getDomains(model.id);
    if (!domainMatches(task.domain, modelDomains)) return false;
  }

  return true;
}

export function orchestratorEligible(ledger) {
  const o = ledger?.orchestrator || {};
  if (typeof o.token_salary === 'number' && (o.tokens_used || 0) >= o.token_salary) return false;
  if (typeof o.dispatch_salary === 'number' && (o.dispatches_made || 0) >= o.dispatch_salary) return false;
  return true;
}

export function orchestratorRemaining(ledger) {
  const o = ledger?.orchestrator || {};
  const tokens_remaining = typeof o.token_salary === 'number' ? Math.max(0, o.token_salary - (o.tokens_used || 0)) : 'inf';
  const dispatches_remaining = typeof o.dispatch_salary === 'number' ? Math.max(0, o.dispatch_salary - (o.dispatches_made || 0)) : 'inf';
  return { tokens_remaining, dispatches_remaining };
}

export function effectiveScore(model, ledger) {
  const PRIOR_STRENGTH = 4;
  const z = 1.28;
  const priorMean = ((staleRecord(model) ? model.raw_intel : model.intelligence) || 50) / 100;
  const alpha0 = priorMean * PRIOR_STRENGTH;
  const beta0 = (1 - priorMean) * PRIOR_STRENGTH;
  const outcomes = (ledger && ledger.outcomes && ledger.outcomes[model.id]) || {};
  const accepts = outcomes.accepts || 0;
  const redos = outcomes.redos || 0;
  const rejects = outcomes.rejects || 0;
  const successMass = accepts * 1 + redos * 0.2;
  const failMass = rejects * 1 + redos * 0.8;
  const alpha = alpha0 + successMass;
  const beta = beta0 + failMass;
  const mean = alpha / (alpha + beta);
  const std = Math.sqrt((alpha * beta) / (((alpha + beta) ** 2) * (alpha + beta + 1)));
  let score = 100 * (mean - z * std);
  if (score < 0) score = 0;
  if (score > 100) score = 100;
  return score;
}

// Two reasons to try a model last: it is not capable of the role, or it keeps failing. They are
// separate checks. The adjusted `intelligence` mixes both, and using it as the floor let two or
// three failed runs push every deep model below code models.
// Until record v2, opencode, kilo and cline were called with wrong model names, so an older record
// (and the score derived from it) says nothing about the model.
const staleRecord = (m) => Boolean(m.reliability) && m.reliability.v !== 2 && !/^(aider|agy)\//.test(m.id);
const MAX_NET_FAILS = 5;
function meetsFloor(m, role) {
  const net = staleRecord(m) ? 0 : (m.reliability?.fail || 0) - (m.reliability?.success || 0);
  if (net >= MAX_NET_FAILS) return false;
  return (m.raw_intel ?? m.intelligence ?? 50) >= (MIN_INTEL[role] ?? 0);
}

function roleChain(role) {
  const chain = ['deep', 'analysis', 'code', 'grind'];
  const idx = chain.indexOf(role);
  return idx >= 0 ? chain.slice(idx) : [role];
}

export function pickBest(role, ledger, modelsData, task, poolStatus) {
  return rankForRole(role, ledger, modelsData, task, { poolStatus })[0] || null;
}

// The role cyber is pentest work, so it only takes models that fit the cyber domain.
export function taskFor(role, task) {
  const t = task || { domain: 'both' };
  return role === 'cyber' && (!t.domain || t.domain === 'both') ? { ...t, domain: 'cyber' } : t;
}

// Every usable model for a role, best first: the one ordering behind pick, choke and the mission
// driver. Walks down the role chain; models that miss the floor come last.
export function rankForRole(role, ledger, modelsData, task, { poolStatus, skip } = {}) {
  const ok = eligibility(ledger, modelsData, taskFor(role, task), poolStatus);
  const usable = (modelsData.models || []).filter(m => !skip?.has(m.id) && ok(m));
  const cmp = rankCmp(ledger, modelsData);

  if (role === 'cyber') {
    return usable.filter(isCyberModel)
      .sort((a, b) => (cyberPriorityIndex(a) - cyberPriorityIndex(b)) || cmp(a, b));
  }
  const tiers = roleChain(role).map(r => usable.filter(m => m.role === r).sort(cmp));
  const fit = tiers.flatMap(t => t.filter(m => meetsFloor(m, m.role)));
  return [...fit, ...tiers.flatMap(t => t.filter(m => !meetsFloor(m, m.role)))];
}

// Shared ranking comparator (same tiebreak order pickBest uses): effectiveScore desc,
// then free-first, then smaller pool-limit first, then id.
function rankCmp(ledger, modelsData) {
  return (a, b) => {
    const sb = effectiveScore(b, ledger), sa = effectiveScore(a, ledger);
    if (sb !== sa) return sb - sa;
    const aFree = a.salary_dispatches === 'inf' || (a.quota_pool && modelsData.quotas[a.quota_pool]?.limit === '~1000/mo, 20 RPM (trial key)');
    const bFree = b.salary_dispatches === 'inf' || (b.quota_pool && modelsData.quotas[b.quota_pool]?.limit === '~1000/mo, 20 RPM (trial key)');
    if (aFree !== bFree) return aFree ? -1 : 1;
    const aPool = a.quota_pool ? parseLimit(modelsData.quotas[a.quota_pool]?.limit) : Infinity;
    const bPool = b.quota_pool ? parseLimit(modelsData.quotas[b.quota_pool]?.limit) : Infinity;
    if (aPool !== bPool) return aPool - bPool;
    return a.id.localeCompare(b.id);
  };
}

// Dynamic handover chain: the best currently-eligible models to hand to, ranked like pickBest,
// walking the role chain (code -> grind, deep -> analysis -> code -> grind), excluding the
// primary pick and any ineligible (exhausted/choked/dead/salary-spent) model. Per-MODEL only:
// no lane grouping or lane gating; a model is never skipped because a lane-sibling failed.
export function computeHandoverChain(primaryModel, role, ledger, modelsData, limit = 8, task) {
  const skip = new Set(primaryModel ? [primaryModel.id] : []);
  return rankForRole(role || primaryModel?.role, ledger, modelsData, task, { skip }).slice(0, limit).map(m => m.id);
}

export function formatPick(model, ledger, modelsData, task, role) {
  if (!model) return { model: null, reason: 'no eligible model in role chain' };

  const salary = salaryOf(model);
  const used = ledger.dispatches[model.id] || 0;
  const salaryRemaining = salary === Infinity ? 'inf' : Math.max(0, salary - used);

  let poolRemaining = 'inf';
  const pool = meterPool(model);
  if (pool && modelsData.quotas?.[pool]) {
    const poolLimit = parseLimit(modelsData.quotas[pool].limit);
    poolRemaining = poolLimit === Infinity ? 'inf' : Math.max(0, poolLimit - poolUsed(pool, ledger, modelsData));
  }

  return {
    model: model.id,
    cli: model.cli,
    lane: model.lane,
    quota_pool: model.quota_pool,
    salary_remaining: salaryRemaining,
    pool_remaining: poolRemaining,
    cost_spent: ledger.costs[model.id] || 0,
    cost_salary_usd: typeof model.cost_salary_usd === 'number' ? model.cost_salary_usd : null,
    tokens_spent: ledger.tokens[model.id] || 0,
    token_salary: typeof model.token_salary === 'number' ? model.token_salary : null,
    handover_to: computeHandoverChain(model, role || model.role, ledger, modelsData, 8, task)
  };
}

async function cmdPick(args) {
  const role = args['--role'];
  const mission = args['--mission'];
  if (!role || !mission) {
    console.error('Usage: pick --role <role> --mission <id> [--domain <cyber|other|both>]');
    process.exit(1);
  }
  const domain = assertDomain(args['--domain'] || 'both');
  const task = { domain };
  const modelsData = loadModels();
  const ledger = loadLedger(mission);
  const model = pickBest(role, ledger, modelsData, task);
  console.log(JSON.stringify(formatPick(model, ledger, modelsData, task, role)));
}

async function cmdSpend(args) {
  const mission = args['--mission'];
  if (!mission) {
    console.error('Usage: spend --role <role> --mission <id>  OR  spend --model <id> --mission <id>');
    process.exit(1);
  }
  const domain = assertDomain(args['--domain'] || 'both');
  const task = { domain };
  const modelsData = loadModels();
  const ledger = loadLedger(mission);

  let modelId = args['--model'];
  if (!modelId) {
    const role = args['--role'];
    if (!role) {
      console.error('Usage: spend --role <role> --mission <id>  OR  spend --model <id> --mission <id>');
      process.exit(1);
    }
    const model = pickBest(role, ledger, modelsData, task);
    if (!model) {
      console.log(JSON.stringify({ model: null, reason: 'no eligible model in role chain' }));
      return;
    }
    modelId = model.id;
  }

  // Relays know a model by what they passed to their CLI, which is not always its roster id.
  if (args['--cli']) {
    const row = rosterModelFor({ implementer: args['--cli'], model: modelId, provider: args['--provider'] }, modelsData.models);
    if (!row) throw new Error(`Model not found: ${args['--cli']} ${modelId}`);
    modelId = row.id;
  }
  const model = requireModel(modelsData, modelId);

  const result = withLock(mission, () => {
    const ledger2 = loadLedger(mission);
    if (!isEligible(model, ledger2, modelsData)) {
      return { rejected: true };
    }

    const pool = meterPool(model);
    if (pool && !takeFromPool(pool, modelsData)) return { rejected: true };

    if (model.liveness === 'dead') {
      // isEligible gives a dead model one trial when nothing in its tier is alive. This is that trial.
      ledger2.revived_once = { ...ledger2.revived_once, [modelId]: true };
    }
    ledger2.dispatches[modelId] = (ledger2.dispatches[modelId] || 0) + 1;
    addUsage(ledger2, modelId, args);
    if (pool) ledger2.pool_used[pool] = (ledger2.pool_used[pool] || 0) + 1;
    saveLedger(mission, ledger2);
    return { rejected: false, ledger2 };
  });
  if (result.rejected) {
    console.log(JSON.stringify({ model: null, reason: 'model not eligible' }));
    return;
  }
  console.log(JSON.stringify(formatPick(model, result.ledger2, modelsData)));
}

function addUsage(ledger, modelId, args) {
  const cost = parseFloat(args['--cost']);
  if (cost > 0) ledger.costs[modelId] = (ledger.costs[modelId] || 0) + cost;
  const tokens = parseInt(args['--tokens'], 10);
  if (tokens > 0) ledger.tokens[modelId] = (ledger.tokens[modelId] || 0) + tokens;
}

function requireModel(modelsData, modelId) {
  const model = modelsData.models.find(m => m.id === modelId);
  if (!model) throw new Error(`Model not found: ${modelId}`);
  return model;
}

// Tokens and dollars are only known after a run. record adds them to a dispatch that spend has
// already counted, so the token and dollar walls see real numbers.
async function cmdRecord(args) {
  const mission = args['--mission'];
  const modelId = args['--model'];
  if (!mission || !modelId) {
    console.error('Usage: record --model <id> --mission <id> [--cost <usd>] [--tokens <n>]');
    process.exit(1);
  }
  requireModel(loadModels(), modelId);
  const out = updateLedger(mission, (l) => {
    addUsage(l, modelId, args);
    return { model: modelId, cost_spent: l.costs[modelId] || 0, tokens_spent: l.tokens[modelId] || 0 };
  });
  console.log(JSON.stringify(out));
}

async function cmdChoke(args) {
  const modelId = args['--model'];
  const mission = args['--mission'];
  const why = args['--why'] || 'choked';
  const pool = process.argv.includes('--pool');
  if (!modelId || !mission) {
    console.error('Usage: choke --model <id> --mission <id> [--why <str>] [--pool] [--role <role>] [--domain <d>]');
    process.exit(1);
  }
  const modelsData = loadModels();

  // Find the target model
  const targetModel = requireModel(modelsData, modelId);
  const role = args['--role'] || targetModel.role;
  const task = { domain: assertDomain(args['--domain'] || 'both') };
  const targetPool = meterPool(targetModel);

  let handoverToRes;
  withLock(mission, () => {
    const l2 = loadLedger(mission);
    // Add target model
    if (targetModel && !l2.chokes.some(e => chokedId(e) === targetModel.id)) {
      l2.chokes.push(targetModel.id);
    }
    // If --pool flag is present and target has a quota_pool, add all models from same pool
    if (pool && targetPool) {
      const poolModels = modelsData.models.filter(m => m.quota_pool === targetPool || meterPool(m) === targetPool);
      for (const poolModel of poolModels) {
        if (!l2.chokes.some(e => chokedId(e) === poolModel.id)) {
          l2.chokes.push(poolModel.id);
        }
      }
    }
    // Find handover from the target model — dynamic: the best model eligible RIGHT NOW
    // (l2 already has the target, and any --pool siblings, in chokes, so they are excluded).
    const ht = computeHandoverChain(targetModel, role, l2, modelsData, 1, task)[0] || null;
    l2.handovers.push({ from: modelId, to: ht, why });
    saveLedger(mission, l2);
    handoverToRes = ht;
  });
  console.log(JSON.stringify({ handover_to: handoverToRes }));
}

async function cmdOrchestrator(action, args) {
  if (action === 'set') {
    const mission = args['--mission'];
    if (!mission) {
      console.error('Usage: orchestrator set --mission <id> [--model <m>] [--token-salary <n>] [--dispatch-salary <n>]');
      process.exit(1);
    }
    const model = args['--model'] || '';
    const tokenSalary = args['--token-salary'] === undefined ? null : parseInt(args['--token-salary'], 10);
    const dispatchSalary = args['--dispatch-salary'] === undefined ? null : parseInt(args['--dispatch-salary'], 10);
    withLock(mission, () => {
      const ledger = loadLedger(mission);
      ledger.orchestrator = {
        model,
        token_salary: Number.isNaN(tokenSalary) ? null : tokenSalary,
        dispatch_salary: Number.isNaN(dispatchSalary) ? null : dispatchSalary,
        tokens_used: ledger.orchestrator?.tokens_used || 0,
        dispatches_made: ledger.orchestrator?.dispatches_made || 0,
        status: ledger.orchestrator?.status || 'active'
      };
      saveLedger(mission, ledger);
    });
    const ledger2 = loadLedger(mission);
    console.log(JSON.stringify(ledger2.orchestrator));
    return;
  }

  if (action === 'spend') {
    const mission = args['--mission'];
    if (!mission) {
      console.error('Usage: orchestrator spend --mission <id> [--tokens <n>] [--dispatches <n>]');
      process.exit(1);
    }
    const t = parseInt(args['--tokens'], 10);
    const tokens = Number.isNaN(t) ? 0 : t;
    let dispatches = 1;
    if (args['--dispatches'] !== undefined) {
      const d = parseInt(args['--dispatches'], 10);
      dispatches = Number.isNaN(d) ? 1 : d;
    }
    let updated;
    withLock(mission, () => {
      const ledger2 = loadLedger(mission);
      if (!ledger2.orchestrator) {
        ledger2.orchestrator = { model: '', token_salary: null, dispatch_salary: null, tokens_used: 0, dispatches_made: 0, status: 'active' };
      }
      ledger2.orchestrator.tokens_used = (ledger2.orchestrator.tokens_used || 0) + tokens;
      ledger2.orchestrator.dispatches_made = (ledger2.orchestrator.dispatches_made || 0) + dispatches;
      saveLedger(mission, ledger2);
      updated = ledger2;
    });
    const rem = orchestratorRemaining(updated);
    console.log(JSON.stringify({ tokens_remaining: rem.tokens_remaining, dispatches_remaining: rem.dispatches_remaining, eligible: orchestratorEligible(updated) }));
    return;
  }

  if (action === 'status') {
    const mission = args['--mission'];
    if (!mission) {
      console.error('Usage: orchestrator status --mission <id>');
      process.exit(1);
    }
    const ledger = loadLedger(mission);
    const rem = orchestratorRemaining(ledger);
    console.log(JSON.stringify({ orchestrator: ledger.orchestrator, tokens_remaining: rem.tokens_remaining, dispatches_remaining: rem.dispatches_remaining, eligible: orchestratorEligible(ledger) }));
    return;
  }

  console.error('Usage: orchestrator <set|spend|status> [args...]');
  process.exit(1);
}

async function cmdFeedback(args) {
  const mission = args['--mission'];
  const modelId = args['--model'];
  const verdict = args['--verdict'];
  if (!mission || !modelId || !verdict) {
    console.error('Usage: feedback --mission <id> --model <id> --verdict <accept|redo|reject>');
    process.exit(1);
  }
  if (!['accept', 'redo', 'reject'].includes(verdict)) throw new Error(`invalid verdict ${JSON.stringify(verdict)}: use accept|redo|reject`);
  const modelsData = loadModels();
  const model = modelsData.models.find(m => m.id === modelId) || { id: modelId, intelligence: 50 };
  const result = withLock(mission, () => {
    const ledger = loadLedger(mission);
    ledger.outcomes = ledger.outcomes || {};
    if (!ledger.outcomes[modelId]) ledger.outcomes[modelId] = { accepts: 0, rejects: 0, redos: 0 };
    const o = ledger.outcomes[modelId];
    if (!o._streak) o._streak = 0;
    if (verdict === 'accept') { o.accepts = (o.accepts || 0) + 1; o._streak = 0; }
    else if (verdict === 'redo') { o.redos = (o.redos || 0) + 1; o._streak = 0; }
    else if (verdict === 'reject') { o.rejects = (o.rejects || 0) + 1; o._streak = (o._streak || 0) + 1; }
    // probation recovery/escalation
    const chokeEntry = (ledger.chokes || []).find(e => chokedId(e) === modelId);
    if (chokeEntry && typeof chokeEntry === 'object' && chokeEntry.probationary === true) {
      if (verdict === 'accept') {
        ledger.chokes = ledger.chokes.filter(e => chokedId(e) !== modelId);
      } else {
        // escalate
        const strikes = (chokeEntry.strikes || 0) + 1;
        const retry = Date.now() + Math.min(3600000, 30000 * (2 ** strikes));
        const idx = ledger.chokes.findIndex(e => chokedId(e) === modelId);
        ledger.chokes[idx] = { id: modelId, reason: chokeEntry.reason || 'rate_or_transient', strikes, retry_after_ts: retry, probationary: true };
      }
    }
    // auto-choke on 3 consecutive rejects
    if (verdict === 'reject' && o._streak >= 3) {
      if (!(ledger.chokes || []).some(e => chokedId(e) === modelId)) {
        ledger.chokes = ledger.chokes || [];
        ledger.chokes.push(modelId);
      }
      ledger.handovers = ledger.handovers || [];
      ledger.handovers.push({ from: modelId, to: null, why: 'auto_choke: 3 consecutive rejects' });
    }
    saveLedger(mission, ledger);
    const score = effectiveScore(model, ledger);
    return { outcomes: { accepts: o.accepts, redos: o.redos, rejects: o.rejects }, effectiveScore: score, streak: o._streak, chokes: ledger.chokes };
  });
  console.log(JSON.stringify({ model: modelId, ...result.outcomes, effectiveScore: result.effectiveScore, consecutive_rejects: result.streak }));
}

async function cmdProbate(args) {
  const mission = args['--mission'];
  const modelId = args['--model'];
  if (!mission || !modelId) {
    console.error('Usage: probate --model <id> --mission <id> [--strikes <n>]');
    process.exit(1);
  }
  const strikesArg = args['--strikes'];
  const result = withLock(mission, () => {
    const ledger = loadLedger(mission);
    ledger.chokes = ledger.chokes || [];
    const existing = ledger.chokes.find(e => chokedId(e) === modelId);
    const existingStrikes = existing && typeof existing === 'object' ? (existing.strikes || 0) : 0;
    const provided = strikesArg === undefined ? null : parseInt(strikesArg, 10);
    const strikes = Number.isNaN(provided) || provided === null ? existingStrikes + 1 : provided;
    const retry = Date.now() + Math.min(3600000, 30000 * (2 ** strikes));
    const entry = { id: modelId, reason: 'rate_or_transient', strikes, retry_after_ts: retry, probationary: true };
    const idx = ledger.chokes.findIndex(e => chokedId(e) === modelId);
    if (idx >= 0) ledger.chokes[idx] = entry; else ledger.chokes.push(entry);
    saveLedger(mission, ledger);
    return entry;
  });
  console.log(JSON.stringify(result));
}
async function cmdStatus(args) {
  const mission = args['--mission'];
  if (!mission) {
    console.error('Usage: status --mission <id>');
    process.exit(1);
  }
  const modelsData = loadModels();
  const ledger = loadLedger(mission);

  const lanes = [];
  for (const [pool, quota] of Object.entries(modelsData.quotas || {})) {
    if (quota.status === 'dead') continue;
    const used = poolUsed(pool, ledger, modelsData);
    const limit = parseLimit(quota.limit);
    lanes.push({
      pool,
      used,
      limit: limit === Infinity ? 'inf' : limit,
      remaining: limit === Infinity ? 'inf' : Math.max(0, limit - used)
    });
  }

  console.log(JSON.stringify({
    mission: ledger.mission_id,
    objective: ledger.objective,
    lanes,
    spent: ledger.dispatches,
    costs: ledger.costs,
    tokens: ledger.tokens,
    chokes: ledger.chokes
  }));
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      args[argv[i]] = argv[i + 1]?.startsWith('--') ? true : argv[i + 1];
      if (args[argv[i]] !== true) i++;
    }
  }
  return args;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error('Usage: economy.mjs <pick|spend|record|choke|feedback|probate|status|orchestrator> [args...]');
    process.exit(1);
  }
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  try {
    switch (cmd) {
      case 'pick': await cmdPick(args); break;
      case 'spend': await cmdSpend(args); break;
      case 'record': await cmdRecord(args); break;
      case 'choke': await cmdChoke(args); break;
      case 'feedback': await cmdFeedback(args); break;
      case 'probate': await cmdProbate(args); break;
      case 'status': await cmdStatus(args); break;
      case 'orchestrator': {
        const action = argv[1];
        const a = parseArgs(argv.slice(2));
        await cmdOrchestrator(action, a); break;
      }
      default:
        console.error(`Unknown command: ${cmd}`);
        process.exit(1);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

}
const IS_MAIN = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (IS_MAIN) {
  main();
}

// Reset cached domain rules (for testing)
export function _resetDomainRules() { _domainRules = null; }