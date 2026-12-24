# File Reference

Every script finds its data through `engine/paths.mjs`. See [INSTALLATION.md](INSTALLATION.md) for `CONFIG_DIR`, `SKILLS_DIR` and `PROVIDER_ENV_FILE`.

## engine/economy.mjs
The ledger and the ranking. Commands: `pick`, `spend`, `record`, `choke`, `feedback`, `probate`, `status`, `orchestrator set|spend|status`.
- `pick --role <r> --mission <m> [--domain <d>]` prints the best usable model. Reads only.
- `spend --model <id> --mission <m>` counts one dispatch, or answers `"model": null` when a limit is reached. With `--cli <cli>`, `--model` is the name that CLI uses.
- `record --model <id> --mission <m> [--cost <usd>] [--tokens <n>]` adds usage to a dispatch already counted.
- `choke --model <id> --mission <m> [--pool] [--role <r>] [--domain <d>]` takes a model, or its whole pool, out of the mission and names the next one.

## engine/route.mjs
Refreshes pool status, re-tiers when the last re-tier is over 6 hours old, prints the best model per role. Flags: `--role`, `--lane`, `--domain`, `--json`, `--no-refresh`. Exit 3 when nothing is usable.

## engine/mission.mjs
Runs one brief through models in turn. Flags: `--brief`, `--role`, `--mission`, `--domain`, `--cd`, `--out-dir`, `--max-steps`, `--timeout`, `--resume`, `--self-test`. An existing `HANDOFF.md` in `--cd` is set aside unless `--resume` is given. A brief with an `output_schema` for an object is only complete when the answer holds that JSON; it lands in `MISSION_RESULT.json` as `output`. `--timeout` is per dispatch, 30m by default. Exit codes: 0 complete, 2 bad arguments, 3 none, stuck or out of steps, 42 HOLD, 130 or 143 when it was stopped (status `aborted`).

## engine/consensus.mjs
Sends one brief to several lanes at once. Flags: `--brief`, `--lanes`, `--mission`, `--domain`, `--cd`, `--out-dir`, `--timeout`, `--full-access`. `consensus.json` lists every lane. Lanes that did not run say why: `unknown_lane`, `no_relay`, `domain_mismatch`, `no_usable_model`, `over_budget`, `ledger_error`.

## engine/live-tier.mjs
Lists and probes models and rebuilds `models.json` and `free_models.json`. `--status` only refreshes `pool_status.json`. `--no-probe` skips the test prompts, `--dry` writes nothing.

## engine/invoke.mjs
Model names and permission flags per CLI. `opencode` and `kilo` need `provider/model`, `cline` takes the provider in its own flag, `aider` and `agy` take the rest of the roster id as it is.

## engine/run.mjs, exhaust.mjs, guard.mjs, lock.mjs, infer.mjs
Relay processes: start them, and stop them with the engine. Quota errors and their reset times. Snapshot and restore of the critical files. File lock and atomic writes. Pool and role guesses for lanes that are not in the roster.

## Runtime files (not committed)
`ledger.<mission>.json`, `pool_usage.json`, `reliability.json`, `HOLD.<mission>.json`, `models.json.sha256`, `<file>.rejected-<time>`.
