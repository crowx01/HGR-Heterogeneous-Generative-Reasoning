# Changes

## 2026-10-30

- Added route/mission/guard/infer modules.
- Economy ledger file-lock and ineligibility handover.
- Live-tier --status reset handling and EXHAUST widening.
- CONFIG_DIR support in route/consensus/mission.
- Tooling directive for dispatched models.
- Removed crush from provider pools.
- Updated documentation and flowchart.

## 2026-11-05

- Per-model liveness: economy.mjs excludes dead models; live-tier.mjs probes each model's CLI and writes liveness/lastVerified per id into models.json. Conservative classifier preserves alive models.
- Import main-guard: IS_MAIN gate in live-tier.mjs forces NOPROBE and DRY when the module is imported rather than run directly.
- OS-level roster immutability: models.json held chattr +i; writeRoster lifts, writes, re-locks in finally. Degrades gracefully.
- Aider shell access: --allow-shell flag (default off) on the aider relay. mission.mjs passes it on every aider dispatch.
- Engine-bypass mechanical gates (engine/hooks/): engine_gate.sh denies manual lane steering and roster writes; dispatch_log.sh audits each dispatch with a timestamped pool_status snapshot.
