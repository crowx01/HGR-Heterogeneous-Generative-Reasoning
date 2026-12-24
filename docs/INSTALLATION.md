# Installation

## Prerequisites
Install Node 18 or newer, git, and a shell. The implementer CLIs are optional and installed per lane you plan to use.

## Get the code
Clone the repository and navigate into it:

```
git clone https://github.com/crowx01/HGR-Heterogeneous-Generative-Reasoning
cd HGR-Heterogeneous-Generative-Reasoning
```

## Point the engine at a config directory
The engine looks for its data files in this order:

1. `CONFIG_DIR`, when it is set.
2. `~/.config/delegate-skills`, when it holds a `models.json`.
3. The repo's own `engine/` directory, so a fresh clone works as it is.

For daily use, copy the data files (`config.json`, `models.json`, `free_models.json`, `pool_status.json`, `ledger.template.json`) to `~/.config/delegate-skills`, so that runs do not change tracked files in your checkout. If you run some commands as root, set `CONFIG_DIR` so both users share one ledger.

If you already run a copy of the engine from `~/.config/delegate-skills`, update its scripts and keep your data:

```
cp engine/*.mjs ~/.config/delegate-skills/
```

| Variable | Default |
| --- | --- |
| `CONFIG_DIR` | see above |
| `SKILLS_DIR` | `~/.claude/skills` |
| `PROVIDER_ENV_FILE` | `~/.config/aider/providers.env` |

## Relays
Each CLI is driven by a `relay.mjs`. The repo ships one per CLI in `engine/relays/`. If you have the delegate skills from `amElnagdy/delegate-skills` installed, the relay in `~/.claude/skills/<cli>-delegate/scripts/` is used instead.

## Install the implementer CLIs
Install only the CLIs you plan to route to. Here are the commands for each CLI:

### opencode
```
npm i -g opencode-ai
opencode auth login
```

### aider
```
python -m pip install aider-chat
```
Provider key is set in the environment.

### cline
Install the Cline CLI, then:
```
cline auth
```

### agy (Google Antigravity CLI)
Follow the Antigravity CLI docs and complete first-launch auth, then verify with:
```
agy help
```

### kilo (Kilo Code CLI)
Install with `npm i -g @kilocode/cli`, then authenticate with `kilo auth login`. Kilo is a fork of opencode. It authenticates through its own login and does not use environment API keys (only aider uses environment keys). Use its free models (for example `kilo/kilo-auto/free`); the `kilo/~...-latest` hosted aliases need paid Kilo Gateway credits.

## Verify the install
Run the test suite. It uses stub CLIs, so nothing is spent:

```
node --test engine/*.test.mjs engine/relays/*/*.test.mjs claude-fleet/*.test.mjs
```

Then see what the engine would pick, also without spending anything:

```
node engine/route.mjs --json
node engine/economy.mjs pick --role deep --mission demo
```

`mission.mjs` is a real run: it dispatches your brief, and agy and aider run commands without asking.

## Troubleshooting
- A bare `opencode run` errors without a model. Pass `--model` or a lane.
- A `429` or spent pool triggers a choke and handover, which is expected.
- Exit 42 means no model fits the task's domain. `HOLD.<mission>.json` in the config directory says what was tried. Set `ALLOW_DOMAIN_OVERRIDE=1` to go on with other models.
- `could not get lock` means another run holds the ledger. A lock left by a crashed run clears itself.
- Snapshot files (`pool_status.json`, `free_models.json`) record a past moment, not live state.

For more details, refer to [docs/FILE_REFERENCE.md](docs/FILE_REFERENCE.md).
