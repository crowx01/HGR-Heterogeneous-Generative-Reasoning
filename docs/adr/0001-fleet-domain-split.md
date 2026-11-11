# ADR-0001: Fleet Domain Split — Routing Tasks by Security Domain

## Status

**Accepted** (2026-11-11)

## Context

The delegation engine routes every task through a single model roster regardless of the task's nature. This creates a risk: a CV-writing or chat task might be dispatched to a security-focused model that lacks soft-skill capabilities, and conversely, a penetration testing mission could land on a chat/writing model that has no exploit-chain reasoning ability.

We need to split the fleet into security-domain categories:

- **Cyber-capable models** (pentesting, vuln analysis, exploit chains): deepseek, glm, nemotron-ultra, mistral-large, gpt-oss, flash family, opus-thinking, flint, iceman, beam, longcat, minimax, mimo, inkling.
- **Other models** (CV writing, docs, chat, codegen): cohere, aya, muse, gemma, liquid, dots, north-mini, poolside, xingchen, bolt, lightning.
- **Deep frontier models** serve both domains: nemotron-ultra-550b, mistral-large-4, gpt-oss-120b, opus-4-6-thinking, sonnet-4-6.

A pre-tool hook blocks shell writes to `models.json`, `pool_status.json`, `free_models.json`, and `live-tier.mjs`. This means domain classification cannot be stored per-model in the roster files.

## Decision

1. **Pattern-based auto-tagging via `config.json`**: A new `domain_rules` object in `config.json` stores regex pattern strings for `cyber_patterns`, `other_patterns`, and `both_patterns`. The patterns are compiled to `RegExp` at module-load time in `economy.mjs`. The function `getDomains(modelId, config)` classifies any model ID into `['cyber']`, `['other']`, or `['cyber', 'other']` by matching against patterns (both first, then cyber, then other, else default both).

2. **`domains:[]` is NOT persisted in roster rows** — classification is computed at read-time. This sidesteps the hook that blocks writes to `models.json`.

3. **Domain filtering in `isEligible`**: When a `task` object with a `domain` field is passed, models whose domains do not satisfy `domainMatches(task.domain, modelDomains)` are rejected.

4. **Soft-gate tripwire via `ALLOW_DOMAIN_OVERRIDE`**: Before dispatching to a delegate CLI, `mission.mjs` checks that the picked model's domains satisfy the task domain. On mismatch:
   - If `ALLOW_DOMAIN_OVERRIDE=1`, log a warning and record a `domain_override` entry in the ledger's handovers array. Continue dispatch.
   - Otherwise, write a `HOLD.${mission_id}.json` file and exit with code 42.

5. **HOLD file + exit 42 on cyber-pool exhaustion**: When `pickBest` returns null and the task domain is `cyber`, the engine writes a HOLD file with `reason: 'cyber_pool_empty'` and exits 42.

6. **`default_domain = 'both'` for zero-breakage backward-compat**: Any model ID that matches no pattern defaults to both domains. Any task without a domain field defaults to `domain: 'both'`, which matches all models.

7. **CLI flags**: `route.mjs` and `consensus.mjs` accept `--domain <cyber|other|both>` to pass through to economy's pick/route/filter calls. `mission.mjs` infers domain from the brief's `domain` field, or from `MISSION_SKILL` env against `cyber_skills`, or defaults to `both`.

## Alternatives Considered

1. **Per-model tag in `models.json`**: Rejected. The pre-tool hook blocks all writes to `models.json`. We would need to modify the hook, introducing coupling and risk.

2. **Two separate allowlist files in `config.json`**: Rejected. Duplicating model IDs in both a roster file and an allowlist creates maintenance burden and drift risk.

3. **Hardcoded regex in `economy.mjs`**: Rejected. Invisible to future readers and operators. Storing patterns in `config.json` makes them inspectable, diffable, and editable without code changes.

## Consequences

- **Positive**: Security tasks stay on cyber-capable models. Writing/chat tasks stay on soft-skill models. Deep frontier models serve both. Zero breakage for existing callers (default domain = both).
- **Positive**: The HOLD file + exit 42 pattern gives operators a clear signal when the cyber pool is exhausted, rather than silently falling back to an incapable model.
- **Negative**: Adding a new model requires adding its pattern to `config.json` if it doesn't match an existing pattern. However, this is a one-line config change, not a code change.
- **Negative**: The `both_patterns` list must be checked first (before `cyber_patterns`) because some models match both a cyber pattern and a both pattern (e.g., `nemotron-ultra-550b` matches `nemotron-ultra`).
