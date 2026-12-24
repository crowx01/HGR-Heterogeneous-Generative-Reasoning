import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { inferPool, inferRole } from './infer.mjs';
import { snapshotCritical } from './guard.mjs';
import { markModelExhausted, modelExhausted, poolUp, quotaError } from './exhaust.mjs';
import { withFileLock, writeJsonAtomic } from './lock.mjs';
import { getDomains, domainMatches, loadLedger, rankForRole } from './economy.mjs';
import { CONFIG_DIR as DSK, ENGINE_DIR, SKILLS_DIR, relayPath, cliInstalled, assertMissionName, assertDomain } from './paths.mjs';
import { runRelay, onAbort, assertRunArgs } from './run.mjs';
import { cliModel, modelArgs, readOnlyArgs, writeArgs, rosterModelFor } from './invoke.mjs';

const HELP_TEXT = `
# consensus.mjs
# Fan-out engine for the delegate fleet.
# Given one brief, dispatches the same brief to N fleet lanes in parallel,
# collects every relay's result.json, and writes a single combined consensus.json.
#
# CLI:
#   node consensus.mjs --brief <file> --lanes <l1,l2,l3> [--cd <dir>] [--out-dir <dir>] [--timeout <dur>] [--mission <name>] [--domain <cyber|other|both>]
#   --brief <file>   REQUIRED. The brief text file. Error if missing/not found.
#   --lanes <csv>    REQUIRED. Comma-separated lane names (e.g. "patch,tests,fast"). Error if <1 lane.
#   --cd <dir>       working root passed to each relay (default: process.cwd()).
#   --out-dir <dir>  where to write consensus.json + per-lane subdirs (default: fresh dir under os.tmpdir()).
#   --timeout <dur>  limit per lane, e.g. 90s, 20m, 1h30m (default: 30m).
#   --mission <name> ledger to charge the dispatches to. Without it nothing is metered.
#   --domain <d>     drop lanes whose model does not fit this domain (default: both).
#   --full-access    let writing lanes run commands unattended (agy, aider), as mission.mjs does.
#                    Off by default: without it agy answers from the brief and cannot run tools.
#
# Every lane shares --cd. Lanes marked readOnly in config.json stay read-only; writing lanes in one
# fan-out can overwrite each other's files.
#   -h/--help        print this help, exit 0.
`;

const configPath = `${DSK}/config.json`;
const economyScript = join(ENGINE_DIR, "economy.mjs");
const modelsPath = `${DSK}/models.json`;

// Bad JSON in a config file is an error to report, not a reason to run unmetered.
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// Relay flags for one lane. delegate-setup, when installed, resolves --lane with all its dials.
// Without it --lane fails, so pass what config.json says.
function laneArgs(lane, fullAccess) {
  const write = fullAccess && !lane.readOnly ? writeArgs(lane.implementer) : [];
  if (!lane.substituted && existsSync(join(SKILLS_DIR, "delegate-setup", "scripts", "lane.mjs"))
      && lane.relayPath.startsWith(SKILLS_DIR)) return ["--lane", lane.lane, ...write];
  return [...modelArgs(lane), ...(lane.readOnly ? readOnlyArgs(lane.implementer) : []), ...write];
}

// Task 4: after a lane returns, reflect its outcome in pool_status.json. A quota/429 failure marks
// the POOL EXHAUSTED (+reset); any other failure (no_result, bad_result, CLI/preflight) marks the
// LANE degraded, leaving pool status to the scan. Fully synchronous -> atomic across parallel lanes.
// Best-effort: never throws into the lane promise.
function recordOutcome(lane, laneOutDir, result) {
  try {
    const statusStr = (result && result.status) || "";
    const failed = statusStr === "failed" || statusStr === "no_result" || statusStr === "bad_result"
      || (result && typeof result.exitCode === "number" && result.exitCode !== 0);
    let events = "";
    try { events = readFileSync(join(laneOutDir, "events.jsonl"), "utf8"); } catch {}
    const quota = quotaError({ ...result, _events: events }, { failed });
    if (!failed && quota === null) return;
    if (result && quota !== null) result.status = "quota"; // an error message is not an answer
    withFileLock(`${DSK}/pool_status.json.lock`, () => {
      const ps = readJson(`${DSK}/pool_status.json`);
      if (quota !== null && lane.economyId) {
        markModelExhausted(ps, lane.economyId, quota);
      } else {
        ps.degraded_lanes = ps.degraded_lanes || {};
        ps.degraded_lanes[lane.lane] = { reason: statusStr || "failed", implementer: lane.implementer, at: new Date().toISOString() };
      }
      writeJsonAtomic(`${DSK}/pool_status.json`, ps);
    });
  } catch { /* best-effort */ }
}

function parseArgv(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "-h" || t === "--help") { a.help = true; continue; }
    if (t === "--full-access") { a.fullAccess = true; continue; }
    if (t.startsWith("--")) { a[t.slice(2)] = argv[i + 1]; i++; }
  }
  return a;
}

function parseArgs(a) {
  const parsed = {
    brief: a.brief,
    lanes: [...new Set(a.lanes?.split(",").filter(Boolean))],
    fullAccess: Boolean(a.fullAccess),
    cd: a.cd || process.cwd(),
    outDir: a["out-dir"] || mkdtempSync(join(tmpdir(), "consensus-")),
    timeout: a.timeout ?? "30m", // opencode and kilo have no limit of their own
    mission: a.mission,
    domain: a.domain || 'both',
  };

  if (!parsed.brief) throw new Error("Missing required argument: --brief <file>");
  if (!existsSync(parsed.brief)) throw new Error(`brief file not found: ${parsed.brief}`);
  if (!parsed.lanes || parsed.lanes.length < 1) throw new Error("Missing required argument: --lanes <l1,l2,...>");

  if (parsed.mission) assertMissionName(parsed.mission);
  assertDomain(parsed.domain);
  assertRunArgs(parsed, (d) => existsSync(d) && statSync(d).isDirectory());

  return parsed;
}

async function main() {
  const raw = parseArgv(process.argv.slice(2));
  if (raw.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  const args = parseArgs(raw);

  const config = readJson(configPath);
  const modelsData = readJson(modelsPath);
  modelsData.models = modelsData.models || [];
  modelsData.quotas = modelsData.quotas || {};

  const lanes = args.lanes.map((lane) => {
    const laneConfig = config.lanes?.[lane];
    if (!laneConfig) {
      return { lane, status: "unknown_lane" };
    }

    const relay = relayPath(laneConfig.implementer);
    if (!relay) return { lane, implementer: laneConfig.implementer, status: "no_relay" };

    const row = rosterModelFor(laneConfig, modelsData.models);
    return {
      lane, implementer: laneConfig.implementer, relayPath: relay,
      provider: laneConfig.provider, model: laneConfig.model, readOnly: Boolean(laneConfig.readOnly),
      economyId: row?.id ?? null,
    };
  });

  // Lanes whose model does not fit the task domain are not dispatched, and the report says so.
  const taskDomain = args.domain;
  for (const lane of lanes) {
    if (lane.status) continue;
    if (!domainMatches(taskDomain, getDomains(lane.economyId || `${lane.implementer}/${lane.model}`))) lane.status = "domain_mismatch";
  }

  mkdirSync(args.outDir, { recursive: true });

  // Prepend the TOOLING directive so every fan-out lane runs real Kali tools, not simulated work.
  try {
    const TOOLING = "TOOLING: You are running on Kali Linux with full access to its installed command-line tools (nmap, ffuf, gobuster, curl, jq, sqlmap, nuclei, httpx, python3, node, git, and the rest) plus the project toolbelt. Actually RUN the appropriate real tools to accomplish the task. Do NOT hand-simulate, guess, or describe output you did not produce. Prefer a real tool invocation over manual reasoning whenever one fits the step.";
    const wrapped = join(args.outDir, "brief.tooling.txt");
    writeFileSync(wrapped, TOOLING + "\n\n" + readFileSync(args.brief, "utf8"));
    args.brief = wrapped;
  } catch { /* brief unreadable: leave args.brief as-is */ }

  // Pre-dispatch: refresh live pool status (route.mjs runs the cheap scan + a >6h re-tier) and
  // auto-substitute any lane whose pool is EXHAUSTED/DOWN with the best UP model of the same role,
  // switching relay + --model so we never dispatch into a dead pool. Best-effort; never blocks.
  try {
    execFileSync("node", [join(ENGINE_DIR, "route.mjs"), "--json"], { stdio: "inherit", env: { ...process.env, CONFIG_DIR: DSK } });
    const ps = readJson(`${DSK}/pool_status.json`);
    const fresh = readJson(modelsPath);
    modelsData.models = fresh.models || [];
    const ledger = args.mission ? loadLedger(args.mission) : { dispatches: {}, chokes: [] };
    // A substitute must not repeat a model that is already in the fan-out: two answers from one
    // model are not a second opinion.
    const taken = new Set(lanes.filter((l) => !l.status).map((l) => l.economyId).filter(Boolean));
    for (const lane of lanes) {
      if (lane.status) continue;
      const cur = rosterModelFor(lane, modelsData.models);
      lane.economyId = cur?.id ?? null;
      // cur null = config drifted from models.json: infer pool + role so we still avoid dead pools.
      const pool = cur ? cur.quota_pool : inferPool(lane.implementer, lane.model);
      const role = cur ? cur.role : inferRole(lane.lane);
      const exhausted = cur ? modelExhausted(ps, cur.id) : false;
      if (pool && poolUp(ps, pool) && cliInstalled(lane.implementer) && !exhausted && cur?.liveness !== "dead") continue;
      const sub = rankForRole(role, ledger, modelsData, { domain: taskDomain }, { poolStatus: ps, skip: taken })
        .find((m) => m.cli !== "claude" && relayPath(m.cli) && cliInstalled(m.cli));
      if (!sub) { console.warn(`ROUTE-NONE lane=${lane.lane} role=${role}: no usable substitute`); lane.status = "no_usable_model"; continue; }
      console.log(`ROUTE-SWAP lane=${lane.lane} pool=${pool || "?"} status=${pool ? ps.pools?.[pool]?.status : "unknown"}${cur ? "" : " (inferred)"} exhausted=${exhausted} -> ${sub.id} (role ${sub.role})`);
      taken.add(sub.id);
      const target = cliModel(sub);
      Object.assign(lane, { implementer: sub.cli, relayPath: relayPath(sub.cli), provider: target.provider, model: target.model, economyId: sub.id, substituted: true });
    }
  } catch (e) {
    console.warn("router refresh/substitute failed (continuing with configured lanes):", e.message);
  }

  // Before any child starts, so nothing it does can end up in the snapshot.
  const guard = snapshotCritical(DSK);
  onAbort(() => guard.restore());

  const lanePromises = lanes.map(async (lane) => {
    if (lane.status) return lane;
    const { economyId } = lane;

    const laneOutDir = join(args.outDir, lane.lane);
    mkdirSync(laneOutDir, { recursive: true });
    // A reused --out-dir must not answer for this run.
    for (const f of ["result.json", "events.jsonl"]) rmSync(join(laneOutDir, f), { force: true });

    const relayArgs = [
      lane.relayPath,
      "--brief", args.brief,
      "--cd", args.cd,
      "--out-dir", laneOutDir,
      ...laneArgs(lane, args.fullAccess),
    ];
    if (args.timeout) relayArgs.push("--timeout", args.timeout);

    // The ledger decides: a lane over its salary or pool limit is not dispatched. A model the
    // roster does not know, or a run without --mission, cannot be metered and is reported as such.
    let metered = false;
    const economy = (cmd, extra = []) => JSON.parse(execFileSync("node",
      [economyScript, cmd, "--model", economyId, "--mission", args.mission, ...extra],
      { encoding: "utf8", env: { ...process.env, CONFIG_DIR: DSK } }).trim().split("\n").pop());
    if (economyId && args.mission) {
      try {
        if (economy("spend").model === null) return { ...lane, status: "over_budget", metered: false };
        metered = true;
      } catch (e) { return { ...lane, status: "ledger_error", metered: false, error: e.message }; }
    }

    await runRelay(relayArgs);

    const resultPath = join(laneOutDir, "result.json");
    if (!existsSync(resultPath)) {
      recordOutcome(lane, laneOutDir, { status: "no_result" });
      return { ...lane, status: "no_result", metered, economyId };
    }

    let result;
    try {
      result = JSON.parse(readFileSync(resultPath, "utf8"));
      if (!result || typeof result !== "object") throw new Error("result.json holds no object");
    } catch (e) {
      recordOutcome(lane, laneOutDir, { status: "bad_result" });
      return { ...lane, status: "bad_result", metered, economyId, error: String(e.message || e) };
    }
    recordOutcome(lane, laneOutDir, result);
    const cost = Number(result.cost) || 0, tokens = Number(result.tokens) || 0;
    if (metered && (cost > 0 || tokens > 0)) {
      try { economy("record", ["--cost", String(cost), "--tokens", String(tokens)]); }
      catch (e) { console.warn(`WARN record failed for ${economyId}:`, e.message); }
    }
    return { ...result, ...lane, status: result.status, metered, economyId };
  });

  let laneResults;
  try { laneResults = await Promise.all(lanePromises); } finally { guard.restore(); }

  const consensus = {
    schema: "delegate-consensus.v1",
    mission: args.mission || null,
    brief_path: resolve(args.brief),
    cd: resolve(args.cd),
    generated: new Date().toISOString(),
    lanes: laneResults.map((lane) => ({
      lane: lane.lane,
      implementer: lane.implementer,
      model: lane.model,
      status: lane.status,
      exitCode: lane.exitCode ?? null,
      substituted: lane.substituted ?? false,
      metered: lane.metered ?? false,
      economyId: lane.economyId ?? null,
      finalMessage: lane.finalMessage ?? null,
      touchedFiles: lane.touchedFiles ?? null,
    })),
  };

  const consensusPath = join(args.outDir, "consensus.json");
  writeFileSync(consensusPath, JSON.stringify(consensus, null, 2));

  laneResults.forEach((lane) => {
    console.log(`${lane.lane} | ${lane.implementer}/${lane.model} | ${lane.status}`);
  });

  console.log(`Consensus written to ${consensusPath}`);

  const success = laneResults.some((lane) => lane.status === "completed");
  process.exit(success ? 0 : 1);
}

main().catch((err) => {
  console.error("ERROR", err.message);
  process.exit(1);
});
