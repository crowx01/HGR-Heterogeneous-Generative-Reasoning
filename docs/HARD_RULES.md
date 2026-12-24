# Hard Rules

These rules bind the orchestrator. The engine and its hooks enforce what they can: routing, metering, the output contract and roster restore. The hooks match command text, so they stop slips and not a determined bypass.

## 1. Route through the engine, never bypass model selection

Every dispatch picks its model via the economy selector (`economy.mjs pick` / `route.mjs`) over the whole roster. Hand-picking a lane by reflex, or dismissing a lane as a flaky "pool", is a prohibited bypass. The fleet is one roster of models, not a set of pools. This is enforced mechanically by `engine_gate.sh` (no manual `economy ... choke`) and audited by `dispatch_log.sh`.

## 2. Pick from the fresh per-dispatch retier

Before each dispatch, run the engine's retier. `route.mjs` refreshes `pool_status`, re-tiers on a 6h TTL. `consensus.mjs` forces the refresh itself; a mission dispatch runs `route.mjs` first. Never reuse a cached pick.

## 3. Free models do the work; the orchestrator reviews

All building, coding, review, and stress-testing is delegated to the fleet by tier. The orchestrator acts only as reviewer, arbiter, and verifier. It is never the first-party implementer. Sole carve-out: writing a live secret into local config (cannot be sent to an external model).

## 4. Exhaust the free fleet before implementing inline

Never implement inline until every free model across all providers has been delegated to and failed.

## 5. Briefs are JSON with an explicit output contract

Every delegation brief is authored as JSON carrying the task plus `output_format` and `output_schema`, and instructs the model to return only that JSON object. The result is verified to parse before acceptance.

## 6. Delegated models use real tooling

Every brief tells the model it runs on a full Linux toolchain and must actually run the right CLI tools. Never hand-simulate or invent output.

## 7. Tiered verification

Mechanical checking of delegate output goes to a budget model. The orchestrator reviews substance only for findings, security, scope, user-facing or reputation-staking output.

## 8. Never trust a delegate's "done"

Always diff or second-check. Free models hallucinate completion and occasionally fabricate URLs, counts, or test output.

## 9. No roster corruption

The live roster (`models.json`) is rebuilt only by the engine (`live-tier.mjs`), never hand-edited. It is held immutable at the OS level and only `writeRoster` may change it.
