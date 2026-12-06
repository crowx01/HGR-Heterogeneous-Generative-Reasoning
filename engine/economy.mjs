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

import { readFileSync, writeFileSync, existsSync, openSync, closeSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelExhausted } from './exhaust.mjs';
import { withFileLock } from './lock.mjs';

const CONFIG_DIR = process.env.CONFIG_DIR || '/home/kali/.config/delegate-skills';
const MODELS_FILE = process.env.MODELS_FILE || join(CONFIG_DIR, 'models.json');
const TEMPLATE_FILE = process.env.TEMPLATE_FILE || join(CONFIG_DIR, 'ledger.template.json');

// --- Domain rules: loaded once at module init from config.json ---
let _domainRules = null;
function loadDomainRules() {
  if (_domainRules) return _domainRules;
  try {
    const cfg = JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8'));
    const dr = cfg.domain_rules || {};
    _domainRules = {
      default_domain: dr.default_domain || 'both',
      cyber_patterns: (dr.cyber_patterns || []).map(s => new RegExp(s, 'i')),
      other_patterns: (dr.other_patterns || []).map(s => new RegExp(s, 'i')),
      both_patterns: (dr.both_patterns || []).map(s => new RegExp(s, 'i')),
      cyber_skills: dr.cyber_skills || [],
      soft_gate_env: dr.soft_gate_env || 'ALLOW_DOMAIN_OVERRIDE'
    };
  } catch {
    _domainRules = { default_domain: 'both', cyber_patterns: [], other_patterns: [], both_patterns: [], cyber_skills: [], soft_gate_env: 'ALLOW_DOMAIN_OVERRIDE' };
  }
  return _domainRules;
}

export function getDomains(modelId, config) {
  const dr = config || loadDomainRules();
  if (dr.both_patterns.some(p => p.test(modelId))) return ['cyber', 'other'];
  if (dr.cyber_patterns.some(p => p.test(modelId))) return ['cyber'];
  if (dr.other_patterns.some(p => p.test(modelId))) return ['other'];
  // default_domain = 'both' -> ['cyber','other']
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
  return JSON.parse(readFileSync(TEMPLATE_FILE, 'utf8'));
}

function ledgerPath(mission) {
  return join(CONFIG_DIR, `ledger.${mission}.json`);
}

export function loadLedger(mission) {
  const path = ledgerPath(mission);
  if (!existsSync(path)) {
    const tpl = loadTemplate();
    const ledger = {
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
      status: 'active'
    };
    writeFileSync(path, JSON.stringify(ledger, null, 2));
    return ledger;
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
  writeFileSync(ledgerPath(mission), JSON.stringify(ledger, null, 2));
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
function parseLimit(limit) {
  if (typeof limit === 'number') return limit;
  if (typeof limit === 'string') {
    const m = limit.match(/(\d+)/);
    if (m) return parseInt(m[1], 10);
  }
  return Infinity;
}

export function isEligible(model, ledger, modelsData, task) {
  try {
    const poolStatus = JSON.parse(readFileSync(join(CONFIG_DIR, 'pool_status.json'), 'utf8'));
    if (modelExhausted(poolStatus, model.id)) return false;
  } catch {}

  if (model.tier === 'DEAD' || model.tier?.status === 'dead') return false;
  if (model.liveness === 'dead') {
    const alreadyRevived = Boolean(ledger?.revived_once && ledger.revived_once[model.id]);
    if (alreadyRevived) return false;
    const sameTier = (modelsData?.models || []).filter(m => {
      const mTier = typeof m.tier === 'object' ? m.tier?.name : m.tier;
      const modelTier = typeof model.tier === 'object' ? model.tier?.name : model.tier;
      return m.role === model.role && mTier === modelTier && m.id !== model.id;
    });
    const hasBetterOrEqualAlive = sameTier.some(m =>
      (m.intelligence || 0) >= (model.intelligence || 0) && m.liveness !== 'dead'
    );
    if (hasBetterOrEqualAlive) return false;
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

  const used = ledger.dispatches[model.id] || 0;
  const salary = model.salary_dispatches === 'inf' ? Infinity : (model.salary_dispatches || Infinity);
  if (used >= salary) return false;

  if (typeof model.cost_salary_usd === 'number') {
    const spent = ledger.costs[model.id] || 0;
    if (spent >= model.cost_salary_usd) return false;
  }

  if (typeof model.token_salary === 'number') {
    const spentTokens = ledger.tokens[model.id] || 0;
    if (spentTokens >= model.token_salary) return false;
  }

  const pool = model.quota_pool;
  if (pool && modelsData.quotas[pool]) {
    const poolUsed = ledger.pool_used[pool] || 0;
    const poolLimit = parseLimit(modelsData.quotas[pool].limit);
    if (poolLimit !== Infinity && poolUsed >= poolLimit) return false;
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
  const intelligence = (model && typeof model.intelligence === 'number') ? model.intelligence : 50;
  const priorMean = (model.intelligence || 50) / 100;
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

function roleChain(role) {
  const chain = ['deep', 'analysis', 'code', 'grind'];
  const idx = chain.indexOf(role);
  return idx >= 0 ? chain.slice(idx) : [role];
}

export function pickBest(role, ledger, modelsData, task) {
  const t = task || { domain: 'both' };
  const models = modelsData.models || [];
  const cmp = rankCmp(ledger, modelsData);

  if (role === 'cyber') {
    const candidates = models.filter(m => isCyberModel(m) && isEligible(m, ledger, modelsData, t));
    candidates.sort((a, b) => (cyberPriorityIndex(a) - cyberPriorityIndex(b)) || cmp(a, b));
    return candidates[0] || null;
  }

  const chain = roleChain(role);

  for (const r of chain) {
    const minIntel = MIN_INTEL[r] ?? 0;
    const candidates = models.filter(m => m.role === r && isEligible(m, ledger, modelsData, t) && (m.intelligence || 50) >= minIntel);
    if (candidates.length === 0) continue;

    candidates.sort(cmp);
    return candidates[0];
  }

  // Fallback to unfiltered behavior if no filtered candidate in any role
  for (const r of chain) {
    const candidates = models.filter(m => m.role === r && isEligible(m, ledger, modelsData, t));
    if (candidates.length === 0) continue;

    candidates.sort(cmp);
    return candidates[0];
  }

  return null;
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
  const t = task || { domain: 'both' };
  const models = modelsData.models || [];
  const cmp = rankCmp(ledger, modelsData);
  const chain = roleChain(role || primaryModel?.role);
  const seen = new Set(primaryModel ? [primaryModel.id] : []);
  const out = [];

  for (const r of chain) {
    const minIntel = MIN_INTEL[r] ?? 0;
    const tier = models
      .filter(m => m.role === r && !seen.has(m.id) && isEligible(m, ledger, modelsData, t) && (m.intelligence || 50) >= minIntel)
      .sort(cmp);
    for (const m of tier) {
      if (out.length >= limit) return out;
      out.push(m.id);
      seen.add(m.id);
    }
  }

  // Fallback: if floor filtering yielded nothing (or fewer than limit), fill remaining from sub-floor models
  if (out.length === 0) {
    for (const r of chain) {
      const tier = models
        .filter(m => m.role === r && !seen.has(m.id) && isEligible(m, ledger, modelsData, t))
        .sort(cmp);
      for (const m of tier) {
        if (out.length >= limit) return out;
        out.push(m.id);
        seen.add(m.id);
      }
    }
  }

  return out;
}

export function formatPick(model, ledger, modelsData, task) {
  if (!model) return { model: null, reason: 'no eligible model in role chain' };

  const salary = model.salary_dispatches === 'inf' ? Infinity : (model.salary_dispatches || 0);
  const used = ledger.dispatches[model.id] || 0;
  const salaryRemaining = salary === Infinity ? 'inf' : Math.max(0, salary - used);

  let poolRemaining = 'inf';
  if (model.quota_pool && modelsData.quotas[model.quota_pool]) {
    const poolUsed = ledger.pool_used[model.quota_pool] || 0;
    const poolLimit = parseLimit(modelsData.quotas[model.quota_pool].limit);
    poolRemaining = poolLimit === Infinity ? 'inf' : Math.max(0, poolLimit - poolUsed);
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
    handover_to: computeHandoverChain(model, model.role, ledger, modelsData, 8, task)
  };
}

async function cmdPick(args) {
  const role = args['--role'];
  const mission = args['--mission'];
  if (!role || !mission) {
    console.error('Usage: pick --role <role> --mission <id> [--domain <cyber|other|both>]');
    process.exit(1);
  }
  const domain = args['--domain'] || 'both';
  const task = { domain };
  const modelsData = loadModels();
  const ledger = loadLedger(mission);
  const model = pickBest(role, ledger, modelsData, task);
  console.log(JSON.stringify(formatPick(model, ledger, modelsData, task)));
}

async function cmdSpend(args) {
  const mission = args['--mission'];
  if (!mission) {
    console.error('Usage: spend --role <role> --mission <id>  OR  spend --model <id> --mission <id>');
    process.exit(1);
  }
  const domain = args['--domain'] || 'both';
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

  const model = modelsData.models.find(m => m.id === modelId);
  if (!model) {
    console.error(`Model not found: ${modelId}`);
    process.exit(1);
  }

  const result = withLock(mission, () => {
    const ledger2 = loadLedger(mission);
    if (!isEligible(model, ledger2, modelsData)) {
      return { rejected: true };
    }

    ledger2.dispatches[modelId] = (ledger2.dispatches[modelId] || 0) + 1;
    const cost = parseFloat(args['--cost']);
    if (!Number.isNaN(cost)) {
      ledger2.costs[modelId] = (ledger2.costs[modelId] || 0) + cost;
    }
    const tokens = parseInt(args['--tokens'], 10);
    if (!Number.isNaN(tokens)) {
      ledger2.tokens[modelId] = (ledger2.tokens[modelId] || 0) + tokens;
    }
    if (model.quota_pool) {
      ledger2.pool_used[model.quota_pool] = (ledger2.pool_used[model.quota_pool] || 0) + 1;
    }
    saveLedger(mission, ledger2);
    return { rejected: false, ledger2 };
  });
  if (result.rejected) {
    console.log(JSON.stringify({ model: null, reason: 'model not eligible' }));
    return;
  }
  console.log(JSON.stringify(formatPick(model, result.ledger2, modelsData)));
}

async function cmdChoke(args) {
  const modelId = args['--model'];
  const mission = args['--mission'];
  const why = args['--why'] || 'choked';
  const pool = process.argv.includes('--pool');
  if (!modelId || !mission) {
    console.error('Usage: choke --model <id> --mission <id> [--why <str>] [--pool]');
    process.exit(1);
  }
  const modelsData = loadModels();

  // Find the target model
  const targetModel = modelsData.models.find(m => m.id === modelId);
  const targetPool = targetModel?.quota_pool;

  let handoverToRes;
  withLock(mission, () => {
    const l2 = loadLedger(mission);
    // Add target model
    if (targetModel && !l2.chokes.some(e => chokedId(e) === targetModel.id)) {
      l2.chokes.push(targetModel.id);
    }
    // If --pool flag is present and target has a quota_pool, add all models from same pool
    if (pool && targetPool) {
      const poolModels = modelsData.models.filter(m => m.quota_pool === targetPool);
      for (const poolModel of poolModels) {
        if (!l2.chokes.some(e => chokedId(e) === poolModel.id)) {
          l2.chokes.push(poolModel.id);
        }
      }
    }
    // Find handover from the target model — dynamic: the best model eligible RIGHT NOW
    // (l2 already has the target, and any --pool siblings, in chokes, so they are excluded).
    const ht = computeHandoverChain(targetModel, targetModel?.role, l2, modelsData)[0] || null;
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
  const modelsData = loadModels();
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
    const model = modelsData.models.find(m => m.id === modelId);
    const score = effectiveScore(model || { id: modelId, intelligence: 50 }, ledger);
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
    const used = ledger.pool_used[pool] || 0;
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
    console.error('Usage: economy.mjs <pick|spend|choke|status|orchestrator> [args...]');
    process.exit(1);
  }
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  try {
    switch (cmd) {
      case 'pick': await cmdPick(args); break;
      case 'spend': await cmdSpend(args); break;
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