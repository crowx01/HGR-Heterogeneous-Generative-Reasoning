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
- Engine-bypass mechanical gates (engine/hooks/): engine_gate.sh denies manual lane steering and roster writes; dispatch_log.sh audits each dispatch with a timestamped pool_status snapshot.

## 2026-12-24

Dispatch
- opencode, kilo and cline get the model name they accept (`invoke.mjs`). Before, gateway and OpenRouter models were sent without their provider, and the CLIs rejected them. Failures recorded for these CLIs before this date are ignored.
- One ranking for pick, route, mission and consensus. The task domain now steers the choice; before, a mission picked without it and then stopped on a mismatch.
- The cyber role stays on its lanes on handover too.
- A clean partial handoff no longer chokes the model.
- A run that failed or timed out is not complete, and JSON briefs are checked for their JSON.
- Stopping a mission or a consensus run stops its relays too, restores the guard and records `aborted`. `--timeout` defaults to 30m, and a bad `--timeout` or `--cd` stops before anything is spent.
- A CLI that is not installed is never picked.
- An error the CLI reports in its stream counts as a failure even when it exits 0.

Economy
- Daily and monthly pools are counted across missions. Tokens and cost from every run reach the ledger.
- The file lock takes over from dead processes and never runs unlocked. Writes are atomic.
- Quota marks always expire (7 days at most), and a scanned target's 429 no longer counts as one.

Roster
- The fleet now runs on opencode, kilo, cline and agy. The NVIDIA NIM, SambaNova and Cloudflare pools left the roster with the CLI that drove them. Provider keys are read from `~/.config/delegate-skills/providers.env`.
- An outage or a logged-out CLI no longer empties the roster. The 6h re-tier runs again (the status scan kept resetting its clock).
- The guard protects the config directory (it was watching the work directory) and leaves the engine's own re-tier alone. What it undoes is kept as `<file>.rejected-<time>`.

claude-fleet
- The proxy refuses requests from web pages and requires a token. Re-run `install.sh` to get one.
- One upstream error no longer stops the proxy.
- A timeout or a client that hangs up ends the CLI and everything it started. A failed CLI is an error, not half an answer, in the proxy and in the `-mem` wrappers.
- Images, tool errors and tool results reach the model in the right form. The OpenAI endpoint passes messages through unchanged and can stream.
- The subagent hijack also matches dated model ids. `fleet-code` falls back to the Anthropic profile when there is no Fleet one.
- A re-install keeps an active subagent hijack and your own picker settings.

Tests run from any checkout, with new end-to-end tests for mission, consensus, live-tier, the relays, the gate and the proxy.
