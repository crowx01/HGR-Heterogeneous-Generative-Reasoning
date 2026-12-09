# claude-fleet

An Anthropic-native local proxy that lets the `/model` picker inside Claude Code switch between **real Claude (via your Pro OAuth through `clauth`)** and **free fleet models** served by `agy`, `opencode`, `cline`, and `kilo`. The `claude-*` slots go to Anthropic over Pro OAuth; everything else dispatches to the matching CLI as a one-shot and streams the response back as an OpenAI-compatible completion.

## Requirements

- Node.js **>= 20**
- [`clauth`](https://github.com/kagisearch/clauth) (Pro OAuth broker for Anthropic)
- At least one of `agy`, `opencode`, `cline`, `kilo` logged in (the picker shows whichever are ready)
- Optional: `mitmproxy` (only if you want to inspect TLS traffic)

## Install

```bash
git clone git@github.com:crowx01/HGR.git
cd HGR/claude-fleet
./install.sh
```

The installer:

- copies `fleet-proxy.mjs` and `fleet-code.sh` to `~/.claude-fleet/`
- symlinks `agy-mem`, `opencode-mem`, `cline-mem`, and `fleet-code` into `~/.local/bin/`
- symlinks `claude-fleet-system.sh` into `~/.local/lib/`
- installs and enables the `fleet-proxy.service` systemd **user** unit (`systemctl --user enable --now fleet-proxy.service`)
- writes a picker skeleton at `~/.claude-fleet/settings.json` with placeholder stubs for agy/kilo/opencode/cline (all `enabled:false` until you authenticate)

## Usage

```bash
clauth login Anthropic && clauth switch Anthropic
agy login
kilo login
opencode auth login
cline auth <provider>

./install.sh --refresh-picker     # populate the picker from the live proxy roster
fleet-code                        # launch Claude Code routed through the proxy
```

Inside Claude Code use `/model` to switch slots live. The `*-mem` wrappers (`agy-mem`, `opencode-mem`, `cline-mem`) run a one-shot against the chosen CLI with the active Claude memory prepended — handy for scripted dispatch outside the Claude Code session.

Override the clauth profile:

```bash
CLAUTH_PROFILE=MyProfile fleet-code
```

## Troubleshooting

- `clauth` returns 401 → `clauth login Anthropic` (and `clauth switch Anthropic`).
- `cline` says "model not found" → `cline auth <provider>` (openrouter, deepseek, etc.) then `./install.sh --refresh-picker`.
- `/v1/models` is empty → check each CLI is logged in, then `curl -sf -X POST http://127.0.0.1:8787/v1/models/refresh`.
- Proxy not reachable → `systemctl --user status fleet-proxy.service` and the log at `~/.claude-fleet/fleet-proxy.log`.

## Security

Never commit `~/.claude-fleet/settings.json` once it contains real tokens. `.gitignore` already covers `credentials.json`, `auth.json`, `.env`, and backup files. All CLI auth lives in each CLI's own config directory and stays per-user post-install.
---
## Subagent hijack: free models as native subagent cards

The proxy can hijack any `claude-*` model id and route its requests to a free fleet model instead, so a fleet model appears as a native Claude Code subagent card (model picker / Task tool model override). Claude Code still sends requests for that model id and renders the result as a subagent card, but the actual inference runs on the selected free model behind the proxy.

Enable it with `./install-subagent-hijack.sh`, which prompts for the target claude slot and free model id, defaulting to `kilo~nvidia/nemotron-3-ultra-550b-a55b:free` routed to `claude-haiku-5-5`. To use a different slot pass `--target claude-sonnet-4-5` or `--target claude-haiku-5-5`. To use a different free model pass `--model kilo~meta/muse-ember-1.1:free`, or any other id from `/v1/models` that is not `claude-*`/`anthropic`.

```bash
./install-subagent-hijack.sh
./install-subagent-hijack.sh --target claude-sonnet-4-5 --model kilo~meta/muse-ember-1.1:free
./install-subagent-hijack.sh --disable
```

Disable with `./install-subagent-hijack.sh --disable`, which comments both `Environment=` lines back out and restarts the service. Caveats: only the `kilo~` lane preserves `tool_use` blocks end-to-end; `opencode`/`cline`/`agy` lanes drop tool calls. The hijacked model may hallucinate its identity and claim to be Claude. The hijack is per-slot: pick an underused `claude-*` slot you do not need the real model for.

---
## Subagent hijack: free models as native subagent cards

The proxy can hijack any `claude-*` model id and route its requests to a free fleet model instead, so a fleet model appears as a native Claude Code subagent card (model picker / Task tool model override). Claude Code still sends requests for that model id and renders the result as a subagent card, but the actual inference runs on the selected free model behind the proxy.

Enable it with `./install-subagent-hijack.sh`, which prompts for the target claude slot and free model id, defaulting to `kilo~nvidia/nemotron-3-ultra-550b-a55b:free` routed to `claude-haiku-5-5`. To use a different slot pass `--target claude-sonnet-4-5` or `--target claude-haiku-5-5`. To use a different free model pass `--model kilo~meta/muse-ember-1.1:free`, or any other id from `/v1/models` that is not `claude-*`/`anthropic`.

```bash
./install-subagent-hijack.sh
./install-subagent-hijack.sh --target claude-sonnet-4-5 --model kilo~meta/muse-ember-1.1:free
./install-subagent-hijack.sh --disable
```

Disable with `./install-subagent-hijack.sh --disable`, which comments both `Environment=` lines back out and restarts the service. Caveats: only the `kilo~` lane preserves `tool_use` blocks end-to-end; `opencode`/`cline`/`agy` lanes drop tool calls. The hijacked model may hallucinate its identity and claim to be Claude. The hijack is per-slot: pick an underused `claude-*` slot you do not need the real model for.
