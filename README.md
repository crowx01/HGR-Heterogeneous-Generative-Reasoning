<p align="center">
  <img src="assets/hgr-logo.svg" width="560" alt="HGR - Heterogeneous Generative Reasoning">
</p>

<p align="center"><em>When Persephone rises, the dead ground turns green again.</em></p>

In the myth, Demeter's grief for her daughter freezes the world while Persephone is held in the underworld, and her return each spring brings it back to life. HGR is built around that turn from dormancy to life. Models go cold when a quota is spent, a provider goes dark when it rate-limits, and the work would stall there. The orchestrator is the return: it wakes another model, reroutes the task, and keeps the season turning.

HGR (Heterogeneous Generative Reasoning) is an orchestration layer. One high-capability orchestrator model (the "Harmony Master") takes a goal, splits it into subtasks, and routes each subtask to the cheapest model that can do it. It spreads work across several different coding-agent CLIs and model providers. A small economy meters spend against real provider quotas so a run cannot silently drain a shared pool. Independent subtasks can be fanned out in parallel, and critical judgments can be sent to several models to debate. The orchestrator verifies, arbitrates between answers by evidence, and synthesizes the result. The orchestrator routes and judges. It does not do the grind work itself.

The current flow: pre-dispatch auto-routing (route.mjs refreshes pool_status with a 6h retier TTL), per-model liveness probing (live-tier.mjs writes liveness and lastVerified per model id into models.json), the salary+handover mission driver (mission.mjs), OS-level roster immutability (models.json is held chattr +i, lifted only by the engine's writeRoster), the critical-file guard (guard.mjs), aider shell access (--allow-shell flag, default off), and the engine-bypass mechanical gates (engine_gate.sh denies manual lane steering and roster writes; dispatch_log.sh audits each dispatch with a timestamped pool_status snapshot).

## What it is

A framework for decomposing a task into subtasks, routing each subtask to a generative model across many CLIs and providers, metering the spend, and arbitrating the results. The name reads as heterogeneous (many different models and CLIs), generative (they generate the work), reasoning (the orchestrator reasons about decomposition, routing, and arbitration).

## Why heterogeneous

Different models have different costs, capabilities, and quotas. Like the seasons, no single provider is in season all year. A heterogeneous fleet does more work, cheaper, than a single model, and keeps running when any one provider is rate-limited. When a pool is exhausted the economy hands the subtask to the next model in a fallback chain instead of stalling.

## Persephone's return

HGR takes its name and its mark from the myth. Persephone spends part of the year in the underworld, where nothing grows, and part above, where everything does. The system lives the same cycle. A model pool falls dormant when its quota is spent or a provider rate-limits it, which is the husk in the logo and Persephone's descent. The orchestrator is the return: it reroutes a choked model to the next in its chain, wakes a different provider, and keeps the task moving so nothing that looked dead stays dead. The bloom rising from the husk is a subtask that had stalled and is now running again on another model.

The mark carries one idea above all: something that once felt lifeless can become meaningful again. Each part of the system maps to a part of the myth:

| Myth | System |
| --- | --- |
| Descent into the underworld | A pool is choked by a 429 or a spent quota |
| The return, spring over winter | Handover to the next model in the chain |
| The turning seasons | The economy tracking which pools are dormant and which are in season |
| Many voices at the gate | Consensus fanning one brief out to many models in parallel |
| Judgment among the shades | Debate, where several models argue and the orchestrator judges |
| What truly came back | Verification confirming the result is real and not a hollow claim |

## The cycle (architecture)

<p align="center">
  <img src="docs/flowchart.svg" width="860" alt="HGR orchestration flow">
</p>

1. The orchestrator takes a goal and decomposes it into subtasks, each with its own input/output contract and a cold, self-contained prompt.
2. The economy gate meters each subtask against a salary ledger and shared quota pools.
3. The router assigns each subtask to the cheapest model that can do it, defaulting down the tier chain.
4. The dispatcher sends the subtasks to the implementer CLIs, running independent ones in parallel.
5. The verifier (a cheap budget subagent) checks that each subtask produced its contracted output.
6. The orchestrator arbitrates between answers by evidence, not vote count, and synthesizes the result.

### How one subtask finds its model

`mission.mjs`, `route.mjs`, `economy.mjs pick` and the substitutions in `consensus.mjs` all use the same ranking, so they agree on what is usable.

```mermaid
flowchart TD
    B["Subtask brief<br/>role + domain"] --> F{"Last re-tier<br/>over 6h ago?"}
    F -- yes --> T["live-tier.mjs<br/>rebuild roster and tiers"]
    F -- no --> S["live-tier.mjs --status<br/>quick pool check"]
    T --> S
    S --> G{"Eligibility gate,<br/>per model"}
    G -- "pool down, dead model,<br/>quota mark, choked,<br/>salary, token or dollar cap,<br/>wrong domain" --> X["Skipped"]
    G -- passes --> R["Rank: capability and track record,<br/>then free first"]

    subgraph TIERS["Role chain, walked downwards"]
        direction LR
        D["T1 deep"] --> A["T2 analysis"] --> C["T3 code"] --> N["T4 grind"]
    end

    R --> TIERS
    TIERS --> P["spend<br/>counted under a lock"]
    P --> I["invoke.mjs<br/>model name each CLI accepts"]
    I --> O["opencode"] & K["kilo"] & L["cline"] & E["aider"] & Y["agy"]
```

### What happens when a model stops

```mermaid
flowchart TD
    RUN["Model runs the brief"] --> Q{"How did it end?"}
    Q -- "MISSION_COMPLETE, exit 0,<br/>JSON contract met" --> OK["Done"]
    Q -- "not done, but left a<br/>fresh HANDOFF.md" --> BATON["Baton passed<br/>not choked, may return later"]
    Q -- "quota error" --> MARK["Only this model marked spent<br/>until its reset, 6h if unknown"]
    Q -- "crash, refusal or timeout<br/>with nothing to show" --> FAULT["Counts against<br/>its track record"]
    MARK --> CHOKE["Choked for this mission"]
    FAULT --> CHOKE
    BATON --> H["HANDOFF.md<br/>written by the model, or rebuilt from git"]
    CHOKE --> H
    H --> NEXT{"Next usable model<br/>for role and domain?"}
    NEXT -- yes --> RUN
    NEXT -- "no, domain was set" --> HOLD["HOLD file, exit 42<br/>a person decides"]
    NEXT -- "no, or out of steps" --> STUCK["Stuck, exit 3"]
```

### Fan-out and debate

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant C as consensus.mjs
    participant E as economy.mjs
    participant M as Lanes (different models)
    O->>C: one brief, N lanes
    C->>C: swap dead lanes for unused models
    par each lane
        C->>E: spend
        alt over salary or pool limit
            E-->>C: refused, lane is not dispatched
        else within budget
            C->>M: dispatch
            M-->>C: result.json
            C->>E: record tokens and cost
        end
    end
    C-->>O: consensus.json, with the reason for every skipped lane
    O->>O: judge the evidence, not the votes
```

On a quota error the model is choked and the subtask hands over to the next model by the live ranking, re-priced at the economy gate. This is the descent and the return in one step: the cold model is left below, and the work comes back up on a living one. Reputation-staking judgments (severity calls, multi-step chains, anything that ships) are sent to two or three models that argue and steelman each other, and the orchestrator judges the argument quality.

## Per-model liveness

`economy.mjs` `isEligible` excludes dead models by id. `live-tier.mjs` probes each model's CLI (`classifyCliProbe`) and writes `liveness` and `lastVerified` per model id into `models.json`. The classifier is conservative: a transient 500 where the error suggests the same model is marked transient; a suggestion of a different model is marked dead; ambiguous results default to transient. A transient error never downgrades a model already marked alive. On roster rebuild, `liveness` and `lastVerified` are carried forward by id, not wiped on retier.

## Import main-guard

Everything in `live-tier.mjs` that probes or writes runs in `main()`, which is only called when the file is run directly. Importing it has no side effects.

A pool that cannot be reached during a re-tier (no network, logged-out CLI, provider down) keeps its last known models. It stays unrouted while it is down, and an outage does not empty the roster.

## Roster immutability

`models.json` is held immutable via `chattr +i` as a last-resort guard against accidental or malicious writes. `writeRoster` lifts the immutable bit, writes the file, and re-locks it in a `finally` block. On systems where passwordless `sudo`/`chattr` is unavailable, this degrades to a plain write. A roster inside a git checkout is never locked, because git could not update it. Only `models.json` is locked; `pool_status.json` has multiple legitimate writers and is not locked.

## Aider shell access

The aider relay accepts a `--allow-shell` flag, default off. With the flag off, the relay passes `--no-suggest-shell-commands` to aider. With the flag on, aider can execute shell commands (for example, the `tb` toolbelt). `mission.mjs` passes `--allow-shell` on every aider dispatch and `--dangerously-skip-permissions` on every agy dispatch, because nobody is there to answer a prompt. `consensus.mjs` does so only with `--full-access`. The guardrail is the brief, so point a mission only at a folder and a machine you are willing to let it change.

## Engine-bypass gates

Located in `engine/hooks/`. Two shell hooks keep a cooperating model on the engine's path. They match command text, so they are a guardrail and not a sandbox. They need `jq`:

- **engine_gate.sh** (PreToolUse): denies manual lane steering (`economy ... choke`), shell writes to roster files, and in-process Node writes to the roster. Reads and the engine's own writes pass through.
- **dispatch_log.sh** (PreToolUse, non-blocking): appends one audit line per dispatch recording timestamp, driver, mission, role, lanes, and the live `pool_status` snapshot with its generated-time, so a stale roster is visible after the fact.

## Quickstart

For a step-by-step setup, see [docs/INSTALLATION.md](docs/INSTALLATION.md).

Install Node 18+, then the CLIs you want in the fleet (opencode, aider, cline, agy, kilo). The engine reads its data from `CONFIG_DIR`. By default that is `~/.config/delegate-skills` when it holds a `models.json`, else the repo's own `engine/`. Then:

```
node engine/route.mjs --json                                            # best model per role
node engine/economy.mjs pick   --role deep --mission demo              # one pick, nothing is spent
node engine/mission.mjs --brief brief.json --role deep --mission demo   # a real run
node engine/consensus.mjs --brief brief.txt --lanes patch,tests,fast --mission demo
```

## Install the CLIs

Install only the ones you plan to route to. Each is an independent implementer.

### opencode
`npm i -g opencode-ai` then `opencode auth login`. Needs Node 18+.

### aider
`python -m pip install aider-chat` (or pipx). It authenticates with a provider key in the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `COHERE_API_KEY`, and so on). It can also drive a local OpenAI-compatible endpoint with `--api-base` plus a non-empty `OPENAI_API_KEY`. Several provider keys in the aider env file drive zero-dollar free lanes: OpenRouter free models, the NVIDIA NIM free dev tier (lanes aider-nim and aider-nim-code), and the SambaNova free tier (lanes aider-sn and aider-sn-code, rate limited).

### cline
Install the Cline CLI (npm package or bundled binary), then `cline auth`. Needs Node 18+.

### agy (Google Antigravity CLI)
Install from the Antigravity CLI docs and complete first-launch auth, then verify with `agy help`. It has its own metered quota.

### kilo (Kilo Code CLI)
Install with `npm i -g @kilocode/cli`, then `kilo auth login`. Needs Node 18+. Kilo is a fork of opencode and shares its command set. It authenticates through its own login and does not use environment API keys (only aider uses environment keys). Use its free models (for example `kilo/kilo-auto/free`); the `kilo/~...-latest` hosted aliases need paid Kilo Gateway credits.

## Wire them to the orchestrator

Each lane in `engine/config.json` binds a lane name to one implementer CLI and one model:

```json
"deep-free": { "implementer": "opencode", "model": "google/gemini-3.1-pro-preview" }
```

Each CLI is driven by a `relay.mjs`. An installed `~/.claude/skills/<cli>-delegate/scripts/relay.mjs` is used first (set `SKILLS_DIR` to look elsewhere), else the copy in `engine/relays/`. The economy reads `engine/models.json` for salaries and pool limits. To add a CLI to the fleet, add a lane for it in `config.json` and an entry in `models.json` with its intelligence, salary and quota pool. If the CLI wants its model name in a form of its own, add that to `invoke.mjs`.

## The economy (the seasons)

The economy is the calendar of the fleet. It knows which pools are in season and which are below ground, and it never sends work to a field that cannot grow it. Models are grouped into four tiers: T1 deep, T2 strong, T3 code, T4 grind, each mapped to a role. Every model has a salary (the number of dispatches it gets before handover) and a quota pool (the real provider limit it shares with other CLIs on the same key). The economy gate meters spend against both. Salary counts per mission. A pool with a daily or monthly quota is counted across all missions, in `pool_usage.json`, because the provider does the same. `pick` returns the best eligible model for a role (highest intelligence, free first, smallest pool, as a tie-break), `spend` counts a dispatch, `record` adds its tokens and cost afterwards, `choke` marks a model (or a whole pool) spent and names its handover, and `status` prints what is left. A quota error or a spent salary triggers a choke, which hands the work to the best model that is usable at that moment.

## Consensus and debate (the chorus)

No single voice is trusted with a judgment that matters. `engine/consensus.mjs` fans one brief out to N lanes in parallel, collects each lane's `result.json`, and writes one combined `consensus.json`. With `--mission`, each dispatch is metered against the ledger so a fan-out cannot drain a shared pool unseen, and `consensus.json` marks every lane that could not be metered. For a reputation-staking judgment, send the same evidence to several lanes, have each argue a position and steelman the other, and judge the argument quality rather than counting votes.

## File reference

Flags and details are in [docs/FILE_REFERENCE.md](docs/FILE_REFERENCE.md).

| File | What it is |
| --- | --- |
| [engine/config.json](engine/config.json) | The lane map (lane name to CLI and model) and the domain rules. |
| [engine/economy.mjs](engine/economy.mjs) | The salary and quota ledger, and the one model ranking everything else uses. |
| [engine/route.mjs](engine/route.mjs) | Refreshes pool status, prints the best model per role, swaps a dead lane. |
| [engine/mission.mjs](engine/mission.mjs) | Runs one brief through models in turn until it is done. |
| [engine/consensus.mjs](engine/consensus.mjs) | Sends one brief to several lanes at once. |
| [engine/live-tier.mjs](engine/live-tier.mjs) | Lists and probes models, rebuilds the roster. |
| [engine/invoke.mjs](engine/invoke.mjs) | Turns a roster model into the arguments its CLI accepts. |
| [engine/run.mjs](engine/run.mjs) | Starts the relays and stops them when the engine is stopped. |
| [engine/exhaust.mjs](engine/exhaust.mjs) | Decides what is a quota error and how long it lasts. |
| [engine/guard.mjs](engine/guard.mjs) | Restores `models.json` and `config.json` if a dispatch changed them. |
| [engine/lock.mjs](engine/lock.mjs) | File lock and atomic JSON writes. |
| [engine/paths.mjs](engine/paths.mjs) | Where data, relays and keys are found. |
| [engine/infer.mjs](engine/infer.mjs) | Pool and role for a lane that is missing from the roster. |
| [engine/models.json](engine/models.json) | Model scores, salaries, pools and tiers. |
| [engine/free_models.json](engine/free_models.json) | Wider roster of free models by pool. |
| [engine/pool_status.json](engine/pool_status.json) | Snapshot of each pool's status. |
| [engine/RULES-token-thrift.md](engine/RULES-token-thrift.md) | Output contract every delegated implementer follows. |
| [engine/hooks/engine_gate.sh](engine/hooks/engine_gate.sh) | Hook: denies manual lane steering and roster writes. |
| [engine/hooks/dispatch_log.sh](engine/hooks/dispatch_log.sh) | Hook: one audit line per dispatch. |
| [claude-fleet/](claude-fleet/README.md) | Optional local proxy that puts fleet models in Claude Code's `/model` picker. |

Tests: `node --test engine/*.test.mjs engine/relays/*/*.test.mjs claude-fleet/*.test.mjs`. They use stub CLIs, so nothing is spent.

## Usage examples

```
node engine/economy.mjs pick   --role deep --mission demo
node engine/economy.mjs spend  --role code --mission demo
node engine/economy.mjs choke  --model agy/gemini-4-hydrogen-high --mission demo --why 429 --pool
node engine/economy.mjs status --mission demo
node engine/consensus.mjs --brief brief.txt --lanes patch,tests,fast --mission demo
```

## Limitations

- **Client data:** every brief goes to a third-party provider, and free tiers may train on what they receive. Strip client names, hosts and credentials, or use a provider your contract allows.
- **Dollar wall:** `cost_salary_usd` stops a model for the rest of the mission after $0.01 of reported cost. If a CLI reports list price on a tier that is free for you, add that pool to `notional_cost_pools` in `config.json`.
- **Domain rules** match on model names. A model that matches no pattern counts as fit for both domains.
- `pool_status.json` and `free_models.json` are snapshots. They record what was true when written, not live state. Re-check a provider before trusting its listed status.
- Salaries and pool limits in `models.json` are calibrated from observed quota. They need re-calibration per account and over time.

## Acknowledgements

The delegate and debate skills that HGR is built on come from nagdy ([amElnagdy](https://github.com/amElnagdy)):

- Delegate skills: [amElnagdy/delegate-skills](https://github.com/amElnagdy/delegate-skills)
- Debate review: [amElnagdy/review-skills](https://github.com/amElnagdy/review-skills)

## License

MIT. See [LICENSE](LICENSE).
