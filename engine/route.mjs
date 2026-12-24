// route.mjs — pre-dispatch brain for the delegation economy.
// Refreshes live pool status (cheap scan always; full re-tier only when the last one is >6h old), then emits the
// best UP model per role, or resolves a specific role/lane (auto-substituting a down lane's pool).
// Usage: node route.mjs [--role deep|analysis|code|grind|cyber] [--lane <laneName>] [--json] [--no-refresh] [--domain <cyber|other|both>]
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { inferPool, inferRole } from './infer.mjs';
import { modelExhausted, poolUp } from './exhaust.mjs';
import { getDomains, domainMatches, rankForRole } from './economy.mjs';
import { CONFIG_DIR as DIR, ENGINE_DIR, assertDomain, cliInstalled } from './paths.mjs';
import { rosterModelFor } from './invoke.mjs';

const REFRESH_THRESHOLD = 6 * 3600 * 1000; // 6h: full PONG re-tier only when the last re-tier is older than this

function parseArgs() {
  const a = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--role') a.role = argv[++i];
    else if (argv[i] === '--lane') a.lane = argv[++i];
    else if (argv[i] === '--json') a.json = true;
    else if (argv[i] === '--no-refresh') a.noRefresh = true;
    else if (argv[i] === '--domain') a.domain = argv[++i];
  }
  return a;
}

function refreshStatus() {
  // free_models.json is written by the full re-tier only. pool_status.json is also rewritten by the
  // cheap scan below, so its timestamp would always look fresh and the re-tier would never run.
  let stale = true;
  try {
    const gen = Date.parse(JSON.parse(fs.readFileSync(`${DIR}/free_models.json`, 'utf8')).generated);
    stale = !(Date.now() - gen <= REFRESH_THRESHOLD);
  } catch { /* missing or unreadable: re-tier */ }
  // The engine prints to stdout; send that to stderr so this command's own output stays parseable.
  const opts = { stdio: ['ignore', 2, 2], env: { ...process.env, CONFIG_DIR: DIR } };
  const liveTier = `${ENGINE_DIR}/live-tier.mjs`;
  if (stale) { try { execFileSync('node', [liveTier], opts); } catch (e) { console.error('WARN full re-tier failed, using the existing roster:', e.message); } }
  try { execFileSync('node', [liveTier, '--status'], opts); } catch (e) { console.error('WARN status scan failed, using stale pool_status:', e.message); }
}

const readJson = (p) => {
  try { return JSON.parse(fs.readFileSync(p,'utf8')); } catch (e) {
    console.error('ERROR: ' + p + ' is not valid JSON: ' + e.message);
    process.exit(1);
  }
};

function main() {
  const args = parseArgs();
  if (!args.noRefresh) refreshStatus();

  const models = (readJson(`${DIR}/models.json`).models) || [];
  const poolStatus = readJson(`${DIR}/pool_status.json`);
  const up = (pool) => poolUp(poolStatus, pool);
  const taskDomain = assertDomain(args.domain || 'both');

  // Same ranking as `economy.mjs pick`, with an empty ledger: no mission has spent anything here.
  const modelsData = { quotas: {}, ...readJson(`${DIR}/models.json`), models };
  const empty = { dispatches: {}, chokes: [] };
  const bestByRole = {};
  for (const role of ['deep', 'analysis', 'code', 'grind', 'cyber']) {
    const ranked = rankForRole(role, empty, modelsData, { domain: taskDomain }, { poolStatus }).filter((m) => cliInstalled(m.cli));
    bestByRole[role] = (role === 'cyber' ? ranked[0] : ranked.find((m) => m.role === role)) || null;
  }

  if (args.role) {
    if (!(args.role in bestByRole)) { console.error(`unknown role ${args.role}: use ${Object.keys(bestByRole).join('|')}`); process.exit(2); }
    if (!bestByRole[args.role]) { console.error(`ROUTE-NONE role=${args.role} no usable model`); process.exit(3); }
    console.log(bestByRole[args.role].id);
    return;
  }

  if (args.lane) {
    const config = readJson(`${DIR}/config.json`);
    const lc = config.lanes?.[args.lane];
    if (!lc) { console.error(`lane ${args.lane} not found in config.json`); process.exit(1); }
    const cur = rosterModelFor(lc, models);
    // cur may be null when config.json has drifted from a re-tiered models.json: infer pool + role.
    const pool = cur ? cur.quota_pool : inferPool(lc.implementer, lc.model);
    const role = cur ? cur.role : inferRole(args.lane);
    const isExhausted = cur ? modelExhausted(poolStatus, cur.id) : modelExhausted(poolStatus, `${lc.implementer}/${lc.model}`);
    const fits = domainMatches(taskDomain, getDomains(cur ? cur.id : `${lc.implementer}/${lc.model}`));
    if (pool && up(pool) && cliInstalled(lc.implementer) && !isExhausted && cur?.liveness !== 'dead' && fits) { console.log(cur ? cur.id : `${lc.implementer}/${lc.model}`); return; }
    const sub = bestByRole[role] || bestByRole.deep;
    if (!sub) { console.error(`ROUTE-NONE role=${role} all pools down`); process.exit(3); }
    console.error(`ROUTE-SWAP lane=${args.lane} pool=${pool || '?'} status=${pool ? poolStatus.pools?.[pool]?.status : 'unknown'}${cur ? '' : ' (inferred)'} -> ${sub.id} (role ${role})`);
    console.log(sub.id);
    return;
  }

  // default / --json: best UP model id per role
  const out = { deep: bestByRole.deep?.id || null, analysis: bestByRole.analysis?.id || null, code: bestByRole.code?.id || null, grind: bestByRole.grind?.id || null, cyber: bestByRole.cyber?.id || null };
  console.log(JSON.stringify(out, null, 2));
  if (!out.deep && !out.analysis && !out.code && !out.grind && !out.cyber) process.exit(3);
}

try { main(); } catch (e) { console.error('ERROR: ' + e.message); process.exit(1); }
