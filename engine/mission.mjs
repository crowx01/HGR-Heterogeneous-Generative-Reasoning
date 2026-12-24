// mission.mjs — SEQUENTIAL salary+handover mission driver for the delegation economy.
// Picks a starting model by role/intelligence/salary/pool-health, dispatches it via its relay with a
// per-task BUDGET + COMPLETION PROTOCOL brief, and on completion/failure/429/budget-exhaustion hands
// the work forward (HANDOFF.md accumulates) down the model's handover chain until done or stuck.
// Usage: node mission.mjs --brief <file> --role <deep|analysis|code|grind|cyber> --mission <name>
//        [--cd <dir>] [--out-dir <dir>] [--max-steps <n>] [--timeout <dur>]
import { execFileSync } from "node:child_process";
import {
  readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, statSync, copyFileSync, renameSync, rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshotCritical } from './guard.mjs';
import { modelExhausted, markModelExhausted, poolUp, quotaError } from './exhaust.mjs';
import { withFileLock, writeJsonAtomic } from './lock.mjs';
import { getDomains, rankForRole, taskFor, isEligible, isCyberModel, updateLedger, loadLedger } from './economy.mjs';
import { CONFIG_DIR as DIR, ENGINE_DIR, relayPath, cliInstalled, assertMissionName, assertDomain } from './paths.mjs';
import { runRelay, onAbort, assertRunArgs } from './run.mjs';
import { cliModel, modelArgs, writeArgs } from './invoke.mjs';


const HELP = `
mission.mjs — sequential salary+handover mission driver.

Usage:
  node mission.mjs --brief <file> --role <deep|analysis|code|grind|cyber> --mission <name> \\
       [--cd <dir>] [--out-dir <dir>] [--max-steps <n>] [--timeout <dur>]

  --brief <file>    REQUIRED. Task brief (plain text OR JSON object, JSON preferred when containing output_format/output_schema).
  --role <role>     REQUIRED. Starting role: deep | analysis | code | grind | cyber (cyber = pentest lanes opencode/kilo/cline/agy, no openrouter).
  --domain <d>      cyber | other | both. Default: the brief's domain field, then MISSION_SKILL, then both.
  --resume          Continue from a HANDOFF.md already in --cd. Without it, that file is set aside.
  --mission <name>  REQUIRED. Ledger/mission label (ledger.<name>.json).
  --cd <dir>        Working root passed to each relay (default: cwd). HANDOFF.md lives here.
  --out-dir <dir>   Where per-step dirs + MISSION_RESULT.json land (default: fresh tmp dir).
  --max-steps <n>   Max sequential dispatches (default: 8).
  --timeout <dur>   Limit per dispatch, e.g. 90s, 20m, 1h30m (default: 30m).
  -h, --help        Print this help, exit 0.

Exit codes: 0 complete · 2 bad args · 3 none/stuck/incomplete · 42 HOLD (no model fits the task domain).
`;

// -------- pure helpers --------

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    if (existsSync(path)) {
      console.error('ERROR: ' + path + ' is not valid JSON: ' + e.message);
      process.exit(2);
    }
    return fallback;
  }
}

// Persistent per-model reliability, used by live-tier.mjs to rank proven lanes
// first. field: "success" (emitted MISSION_COMPLETE) or "fail" (model-fault:
// relay failure, refusal, empty/no-signal). Atomic via file lock.
function recordReliability(dir, modelId, field) {
  if (!modelId || (field !== "success" && field !== "fail")) return;
  try {
    const p = join(dir, "reliability.json");
    withFileLock(join(dir, "reliability.json.lock"), () => {
      let rel = {};
      try { rel = JSON.parse(readFileSync(p, "utf8")); } catch {}
      // v2: counted after opencode, kilo and cline dispatches got correct model names. Older counts
      // for those CLIs blame the model for a bad command line, so start again.
      const old = rel[modelId];
      const r = old && (old.v === 2 || /^agy\//.test(modelId)) ? old : { success: 0, fail: 0 };
      r.v = 2;
      r[field] = (r[field] || 0) + 1;
      if (field === "success") r.lastSuccess = new Date().toISOString();
      rel[modelId] = r;
      writeJsonAtomic(p, rel);
    });
  } catch (e) { console.warn("WARN recordReliability failed:", e.message); }
}

function parseArgv(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "-h" || t === "--help") { a.help = true; continue; }
    if (t === "--resume") { a.resume = true; continue; }
    if (t === "--self-test") { a.selfTest = true; continue; }
    if (t.startsWith("--")) { a[t.slice(2)] = argv[i + 1]; i++; }
  }
  return a;
}

function salaryRemaining(model, ledger) {
  if (model.salary_dispatches === "inf") return "inf";
  const salary = typeof model.salary_dispatches === "number" ? model.salary_dispatches : Infinity;
  const used = ledger.dispatches?.[model.id] || 0;
  return Math.max(0, salary - used);
}

// -------- io helpers --------

// Render brief content - supports both plain text and JSON briefs
function renderBriefContent(briefPath) {
  const raw = readText(briefPath);
  if (!raw.trim()) return raw;
  try {
    const json = JSON.parse(raw);
    if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
      const lines = [];
      lines.push('BRIEF:');
      Object.keys(json).forEach(key => {
        const val = json[key];
        if (typeof val === 'object' && val !== null) {
          lines.push(`${key}:`);
          lines.push(JSON.stringify(val, null, 2).replace(/^/gm, '  '));
        } else {
          lines.push(`${key}: ${JSON.stringify(val)}`);
        }
      });
      if (json.output_format || json.output_schema) {
        lines.push('');
        lines.push('OUTPUT CONTRACT: your final message is ONLY one JSON value matching this schema, then the completion token on the line after it:');
        if (json.output_schema) {
          lines.push(JSON.stringify(json.output_schema, null, 2).replace(/^/gm, '  '));
        } else {
          lines.push('  { "content": "..." }');
        }
      }
      return lines.join('\n');
    }
  } catch (e) {
    // Not valid JSON or not an object - fall back to plain text
  }
  return raw;
}

// What a brief's output contract asks for, or null when the brief has no JSON contract.
function outputContract(briefPath) {
  try {
    const b = JSON.parse(readText(briefPath));
    if (!b || typeof b !== "object" || Array.isArray(b)) return null;
    const schema = b.output_schema, format = String(b.output_format || "");
    if (!schema && !/^\W*(an? |one |single )?json\b/i.test(format)) return null;
    // An array only when the brief clearly asks for one. A format line alone is loose wording
    // ("JSON object with a list of..."), so then either shape will do.
    const array = Array.isArray(schema) || schema?.type === "array" || (!schema?.type && Boolean(schema?.items))
      || (!schema && /^\W*(an? )?json (array|list|lines)\b/i.test(format));
    return {
      array, either: !schema && !array,
      required: Array.isArray(schema?.required) ? schema.required : [],
      known: Object.keys(schema?.properties || {}),
    };
  } catch { return null; }
}

function meetsContract(value, { array, either, required, known }) {
  if (array) return Array.isArray(value);
  if (either) return Boolean(value) && typeof value === "object";
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return required.every((k) => k in value) && (required.length > 0 || !known.length || known.some((k) => k in value));
}

// The last JSON value before the completion token that meets the contract, or undefined. CLIs wrap
// answers in fences and log lines, so if the whole text is not JSON, look at each balanced block.
// A block that does not parse is skipped whole, and one that never closes ends the search: a piece of a
// broken answer is not the answer.
function extractJson(message, contract) {
  const done = message.search(/(^|\n)\s*MISSION_COMPLETE\s*(\n|$)(?![\s\S]*\n\s*MISSION_COMPLETE\s*(\n|$))/);
  const whole = (done < 0 ? message : message.slice(0, done)).trim().replace(/^```\w*\n|\n```$/g, "");
  try { const v = JSON.parse(whole); return meetsContract(v, contract) ? v : undefined; } catch { /* mixed text */ }

  const text = whole.slice(-1_000_000);
  let found;
  let budget = 300_000_000; // characters to look at in all: unclosed braces make this scan quadratic
  for (let i = 0; i < text.length && budget > 0; i++) {
    if (text[i] !== "{" && text[i] !== "[") continue;
    let depth = 0, inString = false, closed = false;
    for (let j = i; j < text.length; j++, budget--) {
      const c = text[j];
      if (inString) {
        if (c === "\\") j++;
        else if (c === '"' || c === "\n") inString = false; // JSON strings never span lines
      } else if (c === '"') inString = true;
      else if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) {
        try {
          const v = JSON.parse(text.slice(i, j + 1));
          if (meetsContract(v, contract)) found = v;
        } catch { /* not JSON */ }
        i = j;
        closed = true;
        break;
      }
    }
    const next = text.slice(i + 1, i + 200).trimStart();
    if (!closed && (text[i] === "{" ? /^"/ : /^["{[]/).test(next)) return undefined;
  }
  return found;
}

function readText(path) {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

function handoffMtime(cd) {
  try { return statSync(join(cd, "HANDOFF.md")).mtimeMs; } catch { return 0; }
}

// Synthesize a HANDOFF.md from the current worktree when a model left none (e.g. a crash),
// so the next lane continues from real on-disk state instead of restarting blind.
function synthesizeHandoff(cd, modelId, reason, result) {
  const git = (args) => {
    try {
      return execFileSync("git", ["-C", cd, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch { return ""; }
  };
  const cap = (s, n) => (s.length > n ? s.slice(0, n) + "\n…(truncated)" : s);
  const statusShort = git(["status", "--short"]);
  const diffStat = git(["diff", "--stat"]);
  const files = statusShort
    ? statusShort.split("\n").map((l) => l.slice(3).trim()).filter(Boolean)
    : [];
  let tailSrc = (result && (result.finalMessage || result.stderrTail)) || "";
  if (Array.isArray(tailSrc)) tailSrc = tailSrc.join("\n");
  tailSrc = String(tailSrc);
  const tail = tailSrc.split("\n").slice(-40).join("\n").trim();
  const md = [
    `# HANDOFF (engine-synthesized)`,
    `Previous model \`${modelId}\` ended without writing a handoff (${reason}). ` +
      `Reconstructed from the git worktree so you continue, not restart.`,
    `## Done`,
    diffStat ? "Uncommitted changes so far:\n```\n" + cap(diffStat, 2000) + "\n```"
             : "No tracked worktree changes detected yet.",
    `## Remaining`,
    `Continue from the CURRENT worktree state toward the original task below. ` +
      `Do not redo work already present in these files.`,
    `## Artifacts`,
    files.length ? files.map((f) => `- ${f}`).join("\n") : "- (none detected)",
    `## Next steps`,
    tail ? "Last output from the previous model:\n```\n" + cap(tail, 2000) + "\n```"
         : "Resume the original task.",
  ].join("\n\n");
  // Everything outside the engine's own note is somebody's work: an earlier model's, or the user's.
  // Keep all of it and replace only the note.
  const start = "# HANDOFF (engine-synthesized)", end = "<!-- end of engine note -->";
  let kept = readText(join(cd, "HANDOFF.md"));
  const from = kept.indexOf(start), to = kept.indexOf(end);
  if (from !== -1 && to > from) kept = kept.slice(0, from) + kept.slice(to + end.length);
  kept = kept.replace(/^(\s*---\s*)+|(\s*---\s*)+$/g, "").trim();
  writeFileSync(join(cd, "HANDOFF.md"), (kept ? `${kept}\n\n---\n\n` : "") + md + `\n\n${end}\n`);
}

function writeResult(outDir, obj) {
  try { writeFileSync(join(outDir, "MISSION_RESULT.json"), JSON.stringify(obj, null, 2) + "\n"); }
  catch (e) { console.warn("WARN could not write MISSION_RESULT.json:", e.message); }
}

// -------- model selection --------

// Prohibited: the `claude` CLI lane (spends Claude Code tokens). Claude models reached via OTHER
// CLIs (agy/antigravity, kilo gateway) are allowed fleet lanes.
const isBanned = (m) => m.cli === "claude" || /^claude\//.test(m.id);

const runnable = (cli) => Boolean(relayPath(cli)) && cliInstalled(cli);
function usable(model, sel) {
  if (!model || isBanned(model) || sel.skip?.has(model.id)) return false;
  if (!(sel.runnable ?? runnable)(model.cli)) return false; // checked before spend, so no quota goes to a CLI that cannot run
  if (sel.role === "cyber" && !isCyberModel(model)) return false;
  return poolUp(sel.poolStatus, model.quota_pool)
    && isEligible(model, sel.ledger, sel.modelsData, taskFor(sel.role, sel.task), { poolStatus: sel.poolStatus });
}

// Best model for the role by the economy's own ranking, else any usable model. The role cyber is
// strict: it never falls back to a lane outside opencode/kilo/cline/agy.
function select(sel) {
  const { role, ledger, modelsData, task, poolStatus, skip } = sel;
  const ranked = rankForRole(role, ledger, modelsData, task, { poolStatus, skip }).filter((m) => usable(m, sel));
  if (ranked.length || role === "cyber") return ranked[0] || null;
  return modelsData.models.filter((m) => usable(m, sel))
    .sort((a, b) => (b.intelligence - a.intelligence) || a.id.localeCompare(b.id))[0] || null;
}

// The choke's own answer when it still holds, else the best model by the live ranking.
function nextModel(chokeHandoverId, sel) {
  const m = sel.modelsData.models.find((x) => x.id === chokeHandoverId);
  return usable(m, sel) ? m : select(sel);
}

// -------- dispatch --------

function buildBrief(outDir, step, model, role, remaining, cd, briefPath) {
  const parts = [];
  parts.push(
    `BUDGET: you are model ${model.id} (role ${role}). You have ${remaining} dispatch(es) of salary ` +
    `for this mission. Spend them efficiently.`
  );
  parts.push(
    "COMPLETION PROTOCOL: When the mission is fully done, end your final message with the exact token " +
    "MISSION_COMPLETE on its own line. If you CANNOT finish within your budget, write a file HANDOFF.md " +
    "in the working directory containing sections: ## Done, ## Remaining, ## Artifacts (paths), " +
    "## Next steps; then end your message with the exact token INCOMPLETE on its own line. Never " +
    "fabricate completion."
  );
  parts.push("TOOLING: You are running on Kali Linux with full access to its installed command-line tools (nmap, ffuf, gobuster, curl, jq, sqlmap, nuclei, httpx, python3, node, git, and the rest) plus the project toolbelt. Actually RUN the appropriate real tools to accomplish the task. Do NOT hand-simulate, guess, or describe output you did not produce. Prefer a real tool invocation over manual reasoning whenever one fits the step.");
  const prior = readText(join(cd, "HANDOFF.md"));
  if (prior.trim()) {
    parts.push("PRIOR HANDOFF (continue this work, do not restart):\n" + prior);
  }
  parts.push(renderBriefContent(briefPath));
  const file = join(outDir, `attempt-step-${step}.txt`);
  writeFileSync(file, parts.join("\n\n"));
  return file;
}

async function dispatch(model, attemptBrief, cd, stepDir, timeout) {
  const relay = relayPath(model.cli);
  if (!relay) return { status: "no_relay" };
  mkdirSync(stepDir, { recursive: true });
  rmSync(join(stepDir, "result.json"), { force: true }); // a reused --out-dir must not answer for this run
  const args = [relay, "--brief", attemptBrief, "--cd", cd, "--out-dir", stepDir, ...modelArgs(cliModel(model))];
  if (timeout) args.push("--timeout", timeout);
  args.push(...writeArgs(model.cli));
  // codex defaults to workspace-write sandbox, which jails shell out of sudo/docker/apt.
  // Bring it to agy-level full shell for mission ops parity.
  if (model.cli === "codex") args.push("--sandbox", "danger-full-access", "--network-access");

  await runRelay(args);

  const resultPath = join(stepDir, "result.json");
  if (!existsSync(resultPath)) return { status: "no_result" };
  let result;
  try { result = JSON.parse(readFileSync(resultPath, "utf8")); } catch { return { status: "bad_result" }; }
  if (!result || typeof result !== "object") return { status: "bad_result" };
  result._events = readText(join(stepDir, "events.jsonl"));
  return result;
}

function economy(args) {
  const out = execFileSync("node", [join(ENGINE_DIR, "economy.mjs"), ...args], { encoding: "utf8", env: { ...process.env, CONFIG_DIR: DIR } });
  return JSON.parse(out.trim().split("\n").pop());
}

function spend(model, mission) {
  try { return economy(["spend", "--model", model.id, "--mission", mission]).model !== null; }
  catch (e) { console.warn(`WARN spend failed for ${model.id}:`, e.message); return false; }
}

// Tokens and dollars come back with the relay's result, after the dispatch was counted.
function recordUsage(model, mission, result) {
  const cost = Number(result.cost ?? result.usage?.totalCost) || 0;
  const tokens = Number(result.tokens) || 0;
  if (!(cost > 0 || tokens > 0)) return;
  try { economy(["record", "--model", model.id, "--mission", mission, "--cost", String(cost), "--tokens", String(Math.round(tokens))]); }
  catch (e) { console.warn(`WARN record failed for ${model.id}:`, e.message); }
}

function choke(model, mission, why, role, domain) {
  try {
    return economy(["choke", "--model", model.id, "--mission", mission, "--why", why, "--role", role, "--domain", domain]).handover_to || null;
  } catch (e) {
    console.warn(`WARN choke failed for ${model.id}:`, e.message);
    return null;
  }
}

function hold(mission, reason, taskDomain, picked, tried) {
  writeJsonAtomic(join(DIR, `HOLD.${mission}.json`), {
    mission_id: mission,
    reason,
    picked_model: picked?.id ?? null,
    task_domain: taskDomain,
    model_domains: picked ? getDomains(picked.id) : [],
    picks_tried: tried,
  });
  console.error(`HOLD: ${reason} task_domain=${taskDomain}`);
  process.exit(42);
}

const isInDomain = (model, domain) => domain === "both" || getDomains(model.id).includes(domain);

// -------- main --------

async function main() {
  const a = parseArgv(process.argv.slice(2));
  if (a.help) { console.log(HELP); process.exit(0); }
  if (a.selfTest) { return selfTest(); }

  const briefPath = a.brief;
  const role = a.role;
  const mission = a.mission;
  const missing = [];
  if (!briefPath) missing.push("--brief");
  if (!role) missing.push("--role");
  if (!mission) missing.push("--mission");
  if (missing.length) { console.error(`ERROR missing required: ${missing.join(", ")}\n${HELP}`); process.exit(2); }
  if (!existsSync(briefPath)) { console.error(`ERROR brief file not found: ${briefPath}`); process.exit(2); }
  if (!["deep", "analysis", "code", "grind", "cyber"].includes(role)) {
    console.error(`ERROR --role must be one of deep|analysis|code|grind|cyber (got "${role}")`); process.exit(2);
  }
  try { assertMissionName(mission); } catch (e) { console.error(`ERROR ${e.message}`); process.exit(2); }

  // --- Domain inference ---
  // Explicit --domain flag takes precedence; else infer from MISSION_SKILL env against cyber_skills list; else 'both'.
  let taskDomain = a.domain || 'both';
  if (!a.domain) {
    const missionSkill = process.env.MISSION_SKILL || '';
    if (missionSkill) {
      try {
        const cfg = loadJson(join(DIR, 'config.json'), {});
        const cyberSkills = (cfg.domain_rules && cfg.domain_rules.cyber_skills) || [];
        if (cyberSkills.includes(missionSkill)) taskDomain = 'cyber';
      } catch {}
    }
    // Also check the brief content for a domain field
    try {
      const briefRaw = readFileSync(briefPath, 'utf8');
      const briefJson = JSON.parse(briefRaw);
      if (briefJson && briefJson.domain) taskDomain = briefJson.domain;
    } catch {}
  }
  try { assertDomain(taskDomain); } catch (e) { console.error(`ERROR ${e.message}`); process.exit(2); }
  // The role cyber implies the cyber domain unless something more specific was given.
  taskDomain = taskFor(role, { domain: taskDomain }).domain;
  let task = { domain: taskDomain };
  const contract = outputContract(briefPath);

  const cd = a.cd || process.cwd();
  const outDir = a["out-dir"] || mkdtempSync(join(tmpdir(), "mission-"));
  const maxSteps = Number.parseInt(a["max-steps"], 10) > 0 ? Number.parseInt(a["max-steps"], 10) : 8;
  const timeout = a.timeout ?? "30m"; // opencode and kilo have no limit of their own
  try { assertRunArgs({ timeout, cd }, (d) => existsSync(d) && statSync(d).isDirectory()); } catch (e) { console.error(`ERROR ${e.message}`); process.exit(2); }
  mkdirSync(outDir, { recursive: true });

  try { execFileSync("node", [join(ENGINE_DIR, "route.mjs"), "--json"], { stdio: "inherit", env: { ...process.env, CONFIG_DIR: DIR } }); }
  catch (e) { console.warn("WARN route.mjs refresh failed (using stale pool_status):", e.message); }

  const modelsData = loadJson(join(DIR, "models.json"), { models: [], quotas: {} });
  modelsData.models = modelsData.models || [];
  modelsData.quotas = modelsData.quotas || {};
  const poolStatus = loadJson(join(DIR, "pool_status.json"), { pools: {} });
  let ledger = loadLedger(mission);

  const visited = new Set();
  const sel = (skip) => ({ role, ledger, modelsData, task, poolStatus, skip });
  // ALLOW_DOMAIN_OVERRIDE=1 lets the mission go on with a model outside the task domain, but only
  // once no model inside it is left.
  const overrideDomain = () => {
    if (taskDomain === "both" || process.env.ALLOW_DOMAIN_OVERRIDE !== "1" || task.domain === "both") return false;
    console.error(`WARN: domain-override allowed, no ${taskDomain} model left`);
    task = { domain: taskDomain === "cyber" ? "other" : "cyber" };
    return true;
  };

  let current = select(sel());
  if (!current && overrideDomain()) current = select(sel());
  if (!current) {
    if (taskDomain !== "both") {
      writeResult(outDir, { mission, status: "hold", role, steps: [] });
      hold(mission, `${taskDomain}_pool_empty`, taskDomain, null, []);
    }
    console.error("MISSION-NONE all pools down");
    writeResult(outDir, { mission, status: "none", role, steps: [] });
    process.exit(3);
  }

  // A HANDOFF.md left by earlier work would be fed to the first model as "continue this work".
  const handoffPath = join(cd, "HANDOFF.md");
  if (!a.resume && existsSync(handoffPath)) {
    const aside = join(cd, `HANDOFF.previous-${Date.now()}.md`);
    renameSync(handoffPath, aside);
    console.log(`set aside an older HANDOFF.md as ${aside} (use --resume to continue from it)`);
  }

  const steps = [];
  let lastHandoff = null;
  const productive = new Set(); // clean handoffs, least recent first

  let guard = null;
  onAbort((sig) => {
    guard?.restore();
    writeResult(outDir, { mission, status: "aborted", signal: sig, steps, lastHandoff });
  });

  for (let k = 1; k <= maxSteps; k++) {
    ledger = loadLedger(mission);
    visited.add(current.id);
    const remaining = salaryRemaining(current, ledger);
    console.log(`\n=== step ${k}: ${current.id} (role ${current.role}, salary ${remaining}) ===`);

    const attemptBrief = buildBrief(outDir, k, current, role, remaining, cd, briefPath);
    const hBefore = handoffMtime(cd);

    const ineligible = !spend(current, mission);
    if (!ineligible && !isInDomain(current, taskDomain)) {
      updateLedger(mission, (l) => l.handovers.push({ type: "domain_override", ts: new Date().toISOString(), model: current.id, domain: taskDomain }));
    }
    const stepDir = join(outDir, `step-${k}-${current.cli}`);
    let result;
    if (ineligible) {
      result = { status: "ineligible", finalMessage: "" };
    } else {
      guard = snapshotCritical(DIR);
      try { result = await dispatch(current, attemptBrief, cd, stepDir, timeout); }
      finally { guard.restore(); }
      recordUsage(current, mission, result);
    }
    ledger = loadLedger(mission);

    const finalMessage = result.finalMessage || "";
    const status = result.status || "";
    const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
    const hAfter = handoffMtime(cd);
    const freshHandoff = hAfter > 0 && hAfter !== hBefore;

    const failed = status === "failed" || status === "no_result" || status === "bad_result"
      || status === "no_relay" || (exitCode !== null && exitCode !== 0);
    const quotaText = quotaError(result, { failed, productive: freshHandoff });
    const quota = quotaText !== null;
    const remAfter = current.salary_dispatches === "inf" ? Infinity
      : (typeof current.salary_dispatches === "number" ? current.salary_dispatches : Infinity)
        - (ledger.dispatches?.[current.id] || 0);
    const budgetDone = remAfter <= 0;
    const incomplete = /(^|\n)\s*INCOMPLETE\s*(\n|$)/.test(finalMessage) || freshHandoff;
    const exhausted = modelExhausted(poolStatus, current.id);
    // A policy refusal or empty no-op "completes" with exit 0 but does no work.
    // Treat it as a handover trigger so the next CLI is tried instead of
    // re-dispatching the same refusing lane until its salary drains.
    // A fresh handoff is work done, even when its text says that something "cannot run".
    const refused = !freshHandoff && (/\b(can('|no)?t|cannot|can ?not|unable to|won'?t|will not|not able to)\s+(fulfill|assist|help|comply|execute|run|perform|do that|provide|continue with|process)\b/i.test(finalMessage)
      || /blocked by [^.\n]{0,30}(filter|policy|policies)|against (my|our|the)[^.\n]{0,30}(policy|policies|guidelines)|I'?m sorry,? (but )?I|as an ai\b/i.test(finalMessage));
    const claimsDone = /(^|\n)\s*MISSION_COMPLETE\s*(\n|$)/.test(finalMessage);
    const output = claimsDone && contract ? extractJson(finalMessage, contract) : undefined;
    // A JSON brief is done when the JSON is there, not when the model says so.
    const brokenContract = claimsDone && Boolean(contract) && output === undefined;
    const emptyNoop = !claimsDone && finalMessage.trim().length === 0;
    // Anything short of an accepted MISSION_COMPLETE hands over to the next lane.

    const stepRec = { step: k, model: current.id, cli: current.cli, status, exitCode };
    // A run that failed or was killed did not finish, whatever its last message says.
    if (claimsDone && !failed && !brokenContract) {
      stepRec.outcome = "complete";
      steps.push(stepRec);
      recordReliability(DIR, current.id, "success");
      console.log(`MISSION_COMPLETE at step ${k} by ${current.id}`);
      writeResult(outDir, { mission, status: "complete", steps, finalModel: current.id, ...(output !== undefined ? { output } : {}) });
      process.exit(0);
    }

    const reason = ineligible ? "economy ineligible (budget/pool/cost cap)"
      : brokenContract ? "output contract not met (no valid JSON of the shape asked for)"
      : (quota || exhausted) ? "quota/429"
      : failed ? (status || `exit ${exitCode}`)
      : budgetDone ? "salary exhausted"
      : refused ? "policy refusal"
      : emptyNoop ? "empty no-op"
      : incomplete ? "incomplete"
      : "no completion signal";
    stepRec.outcome = "handover";
    stepRec.reason = reason;
    steps.push(stepRec);
    // Count as a model-fault failure only when the lane itself produced nothing
    // useful. Economy/quota reasons (429, salary, ineligible) are not the model's
    // fault and must not penalise its reliability.
    // A lane that wrote a FRESH HANDOFF.md (and did not refuse or no-op) advanced the
    // mission and handed the baton cleanly — the designed INCOMPLETE behavior, NOT a
    // fault, even though its relay exits nonzero for not fully completing. Reward it so
    // productive partial-work lanes rank UP across re-tiers; only genuine non-producers
    // (refusal, empty, no progress signal, or a crash with no handoff) are penalised.
    const notItsFault = ineligible || quota || exhausted || status === "no_relay" || exitCode === 127;
    if (freshHandoff && !refused) recordReliability(DIR, current.id, "success");
    else if (!notItsFault) recordReliability(DIR, current.id, "fail");
    console.log(`handover from ${current.id}: ${reason}`);

    // If the model left no fresh HANDOFF.md (e.g. a crash/hard-fail), synthesize one from the
    // current worktree so the next lane continues instead of restarting blind. Never clobber a
    // real fresh handoff the model just wrote. The archive below then captures it as step-<k>.
    if (!freshHandoff) {
      try { synthesizeHandoff(cd, current.id, reason, result); }
      catch (e) { console.warn("WARN handoff synth failed:", e.message); }
    }

    if (existsSync(join(cd, "HANDOFF.md"))) {
      try {
        const archive = join(cd, `HANDOFF.step-${k}.md`);
        copyFileSync(join(cd, "HANDOFF.md"), archive);
      } catch (e) { console.warn("WARN HANDOFF.md archive failed:", e.message); }
    }

    if (quota) {
      try {
        const psPath = join(DIR, "pool_status.json");
        withFileLock(join(DIR, 'pool_status.json.lock'), () => {
          const ps = loadJson(psPath, { pools: {} });
          markModelExhausted(ps, current.id, quotaText);
          writeJsonAtomic(psPath, ps);
        });
        markModelExhausted(poolStatus, current.id, quotaText);
      } catch (e) { console.warn("WARN failed to update pool_status on quota:", e.message); }
    }

    // A clean partial handoff passes the baton without a choke, so the model can come back with
    // the salary it has left once every other lane has had its turn.
    const clean = freshHandoff && !quota && !refused && !ineligible && !exhausted && !brokenContract;
    let chokeHandover = null;
    if (clean) {
      productive.delete(current.id);
      productive.add(current.id);
      updateLedger(mission, (l) => l.handovers.push({ from: current.id, to: null, why: reason, choked: false }));
    } else {
      chokeHandover = choke(current, mission, reason, role, task.domain);
    }
    ledger = loadLedger(mission);
    let next = nextModel(chokeHandover, sel(visited))
      || [...productive].map((id) => modelsData.models.find((m) => m.id === id)).find((m) => usable(m, sel()));
    if (!next && overrideDomain()) next = select(sel(visited));
    lastHandoff = { from: current.id, chokeHandover, to: next ? next.id : null, reason };

    if (!next) {
      writeResult(outDir, { mission, status: taskDomain === "both" ? "stuck" : "hold", steps, lastHandoff });
      if (taskDomain !== "both") hold(mission, `${taskDomain}_pool_empty`, taskDomain, null, [...visited]);
      console.error("MISSION-STUCK: all usable lanes exhausted");
      process.exit(3);
    }
    current = next;
  }

  console.error("MISSION-INCOMPLETE: max steps");
  writeResult(outDir, { mission, status: "incomplete", steps, lastHandoff });
  process.exit(3);
}

// -------- self-test --------

function selfTest() {
  const assert = (c, m) => { if (!c) { console.error("SELF-TEST FAIL:", m); process.exit(1); } };
  const led = { dispatches: { a: 1 }, chokes: [] };
  assert(salaryRemaining({ id: "a", salary_dispatches: 3 }, led) === 2, "salaryRemaining number");
  assert(salaryRemaining({ id: "x", salary_dispatches: "inf" }, led) === "inf", "salaryRemaining inf");
  const models = [
    { id: "d1", role: "deep", intelligence: 90, quota_pool: "P_UP", salary_dispatches: 2, cli: "other", handover_to: ["d2", "c1"] },
    { id: "d2", role: "deep", intelligence: 95, quota_pool: "P_DOWN", salary_dispatches: 2, cli: "other", handover_to: [] },
    { id: "c1", role: "code", intelligence: 70, quota_pool: "P_UP", salary_dispatches: 2, cli: "kilo", handover_to: [] },
  ];
  const modelsData = { models, quotas: {} };
  const poolStatus = { pools: { P_UP: { status: "UP" }, P_DOWN: { status: "DOWN" } } };
  const sel = (role, extra = {}) => ({ role, modelsData, poolStatus, runnable: () => true, task: { domain: "both" }, ledger: { dispatches: {}, chokes: [] }, ...extra });
  assert(select(sel("deep")).id === "d1", "select skips down pool for lower-intel up");
  assert(select(sel("grind")).id === "d1", "select falls back cross-role to best up by intel");
  assert(nextModel("d2", sel("deep", { ledger: { dispatches: {}, chokes: ["d1"] } })).id === "c1", "nextModel walks past down");
  assert(select(sel("cyber", { modelsData: { models: [models[0]], quotas: {} } })) === null, "cyber never leaves its lanes");
  const psEx = { pools: { P_UP: { status: "UP" } }, exhausted_models: { d1: { reset: new Date(Date.now() + 3600000).toISOString(), reason: "quota" } } };
  assert(select(sel("deep", { poolStatus: psEx })).id === "c1", "select skips exhausted d1 and falls back cross-role to c1");
  const obj = (required, known = []) => ({ array: false, required, known }), arr = { array: true, required: [], known: [] };
  const got = (text, c) => JSON.stringify(extractJson(text + "\nMISSION_COMPLETE", c));
  assert(got('noise {x} [INFO] ```json\n{"a":{"b":"}"}}\n```', obj(["a"])) === '{"a":{"b":"}"}}', "extractJson finds a fenced object");
  assert(got('{"b":1}', obj(["a"])) === undefined, "extractJson enforces required keys");
  assert(got('Here: [{"id":1},{"id":2}]', arr) === '[{"id":1},{"id":2}]', "extractJson returns the whole array");
  assert(got("[]", arr) === "[]", "extractJson accepts an empty array");
  assert(got('ok {"findings":[{"id":1},{"id":2},],}', obj([], ["findings"])) === undefined, "extractJson takes no piece of a broken answer");
  assert(got(JSON.stringify({ a: "x".repeat(2_000_000) }), obj(["a"])).length > 2_000_000, "extractJson takes a large answer");
  assert(got('{"title":"SQLi","evidence":{"url":"/x"}', obj([])) === undefined, "extractJson takes no piece of an unclosed answer");
  assert(got('[["a"],["b"]', arr) === undefined, "extractJson takes no piece of an unclosed array");
  assert(got("{\n".repeat(300) + '{"a":1}', obj(["a"])) === '{"a":1}', "extractJson gets past stray braces");
  assert(got("{\n".repeat(200_000), obj([])) === undefined, "extractJson survives unclosed braces");

  // Test JSON brief rendering
  const tmpDir = mkdtempSync(join(tmpdir(), "mission-selftest-"));
  const plainPath = join(tmpDir, 'plain.txt');
  writeFileSync(plainPath, 'Plain text content');
  assert(renderBriefContent(plainPath) === 'Plain text content', 'renderBriefContent plain text unchanged');

  const jsonPath = join(tmpDir, 'json.txt');
  const jsonContent = '{"mission":"test","output_format":"json","output_schema":{"type":"object"}}';
  writeFileSync(jsonPath, jsonContent);
  const rendered = renderBriefContent(jsonPath);
  assert(rendered.includes('OUTPUT CONTRACT'), 'JSON brief renders OUTPUT CONTRACT');
  assert(rendered.includes('output_schema'), 'JSON brief shows schema fields');

  console.log("SELF-TEST OK");
  process.exit(0);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });