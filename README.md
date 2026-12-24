<p align="center">
  <img src="assets/hgr-logo.svg" width="760" alt="HGR - Heterogeneous Generative Reasoning. Persephone in profile, crowned with narcissus, an opened pomegranate beside her.">
</p>

<p align="center"><em>When Persephone rises, the dead ground turns green again.</em></p>

In the myth, Demeter's grief for her daughter freezes the world while Persephone is held in the underworld, and her return each spring brings it back to life. HGR is built around that turn from dormancy to life. Models go cold when a quota is spent, a provider goes dark when it rate-limits, and the work would stall there. The orchestrator is the return: it wakes another model, reroutes the task, and keeps the season turning.

HGR (Heterogeneous Generative Reasoning) is an orchestration layer. One high-capability orchestrator model (the "Harmony Master") takes a goal, splits it into subtasks, and routes each subtask to the cheapest model that can do it. It spreads work across several different coding-agent CLIs and model providers. A small economy meters spend against real provider quotas so a run cannot silently drain a shared pool. Independent subtasks can be fanned out in parallel, and critical judgments can be sent to several models to debate. The orchestrator verifies, arbitrates between answers by evidence, and synthesizes the result. The orchestrator routes and judges. It does not do the grind work itself.

The current flow: pre-dispatch auto-routing (route.mjs refreshes pool_status with a 6h retier TTL), per-model liveness probing (live-tier.mjs writes liveness and lastVerified per model id into models.json), the salary+handover mission driver (mission.mjs), OS-level roster immutability (models.json is held chattr +i, lifted only by the engine's writeRoster), the critical-file guard (guard.mjs), and the engine-bypass mechanical gates (engine_gate.sh denies manual lane steering and roster writes; dispatch_log.sh audits each dispatch with a timestamped pool_status snapshot).

## What it is

A framework for decomposing a task into subtasks, routing each subtask to a generative model across many CLIs and providers, metering the spend, and arbitrating the results. The name reads as heterogeneous (many different models and CLIs), generative (they generate the work), reasoning (the orchestrator reasons about decomposition, routing, and arbitration).

## Why heterogeneous

Different models have different costs, capabilities, and quotas. Like the seasons, no single provider is in season all year. A heterogeneous fleet does more work, cheaper, than a single model, and keeps running when any one provider is rate-limited. When a pool is exhausted the economy hands the subtask to the next model in a fallback chain instead of stalling.

## Persephone's return

HGR takes its name and its mark from the myth. Persephone spends part of the year in the underworld, where nothing grows, and part above, where everything does. The system lives the same cycle. A model pool falls dormant when its quota is spent or a provider rate-limits it, which is Persephone's descent. The orchestrator is the return: it reroutes a choked model to the next in its chain, wakes a different provider, and keeps the task moving so nothing that looked dead stays dead.

In the mark she stands between the two worlds. The front of her crown is in flower: narcissus, the bloom she was reaching for when the ground opened, and the red blossom of the pomegranate. The back of it has already withered, and its leaves are falling behind her. Beside her lies the opened pomegranate, whose seeds bind her to go back.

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

The colors match the picture above: dark green for work, gold outline for the economy, blue for liveness, red for a stop, and light green for a finished result.

### One subtask, from brief to result

How a subtask finds its model, and what happens when that model stops. `mission.mjs`, `route.mjs`, `economy.mjs pick` and the substitutions in `consensus.mjs` all use the same ranking, so they agree on what is usable.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 340, "rankSpacing": 30, "nodeSpacing": 30, "subGraphTitleMargin": {"top": 4, "bottom": 14}}}}%%
flowchart TD
    BRIEF(["Subtask brief: role + domain"]):::goal --> TTL{{"Last re-tier over 6h ago?"}}:::live

    subgraph ROSTER["1. Who is alive&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        TTL -- yes --> RETIER["live-tier.mjs<br/>probe models, rebuild roster and tiers"]:::live
        TTL -- no --> STATUS["live-tier.mjs --status<br/>quick pool check"]:::live
        RETIER --> STATUS
    end

    subgraph ECON["2. Who may work&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        STATUS --> GATE{{"Eligible?"}}:::gate
        GATE -- "pool down, model dead or spent,<br/>over its salary, wrong domain" --> SKIP["Skipped"]:::stop
        GATE -- yes --> RANK["Rank by capability and track record,<br/>free first"]:::gate
        RANK --> CHAIN["Role chain, walked down<br/>T1 deep, T2 analysis, T3 code, T4 grind"]:::gate
        CHAIN --> SPEND["Spend, counted under a lock"]:::gate
    end

    subgraph RUN["3. The work&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        SPEND --> INVOKE["invoke.mjs<br/>the model name each CLI accepts"]:::work
        INVOKE --> OC["opencode"]:::cli & KI["kilo"]:::cli & CL["cline"]:::cli & AG["agy"]:::cli
        OC & KI & CL & AG --> END{{"How did it end?"}}:::work
    end

    END -- "MISSION_COMPLETE, exit 0,<br/>JSON contract met" --> DONE(["Done"]):::done

    subgraph RETURN["4. The descent and the return&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        END -- "quota error" --> SPENT["Marked spent until its reset"]:::stop
        END -- "crash, refusal, timeout" --> FAULT["Counts against its track record"]:::stop
        END -- "not done, left a handoff" --> BATON["HANDOFF.md<br/>by the model, or rebuilt from git"]:::work
        SPENT & FAULT --> CHOKE["Choked for this mission"]:::stop
        CHOKE --> BATON
        BATON --> NEXT{{"Next usable model?"}}:::gate
        NEXT -- "none fits the domain" --> HOLD(["HOLD, exit 42: a person decides"]):::stop
        NEXT -- "none, or out of steps" --> STUCK(["Stuck, exit 3"]):::stop
    end

    NEXT -- "yes, it takes the baton" --> SPEND

    classDef goal fill:#063524,stroke:#C9A24B,stroke-width:3px,color:#ffffff
    classDef work fill:#0B5D3B,stroke:#063524,stroke-width:2px,color:#ffffff
    classDef cli fill:#1A8757,stroke:#063524,stroke-width:2px,color:#ffffff
    classDef gate fill:#0A4A31,stroke:#C9A24B,stroke-width:2px,color:#F0DCA0
    classDef live fill:#0A3B52,stroke:#6DAEDB,stroke-width:2px,color:#ffffff
    classDef stop fill:#5A1A1A,stroke:#B04040,stroke-width:2px,color:#ffffff
    classDef done fill:#D4ECDE,stroke:#0B5D3B,stroke-width:3px,color:#063D27
    style ROSTER fill:#6DAEDB1A,stroke:#6DAEDB
    style ECON fill:#C9A24B1A,stroke:#C9A24B
    style RUN fill:#1A87571A,stroke:#1A8757
    style RETURN fill:#B040401A,stroke:#B04040
```

### One goal, many models: fan-out and debate

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 340, "rankSpacing": 30, "nodeSpacing": 30, "subGraphTitleMargin": {"top": 4, "bottom": 14}}}}%%
flowchart TD
    GOAL(["Goal"]):::goal --> ORCH["Orchestrator<br/>splits it into subtasks"]:::goal
    ORCH -- "ordinary subtask" --> SOLO["mission.mjs<br/>one model at a time, as above"]:::work
    ORCH -- "the answer must be right" --> CONS["consensus.mjs<br/>one brief, N lanes"]:::work

    subgraph FAN["Lanes in parallel, each on a different model&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        CONS --> ALIVE{{"Lane alive?"}}:::live
        ALIVE -- no --> SWAP["Swap in a model<br/>no other lane uses"]:::live
        ALIVE -- yes --> PAY{{"Within salary<br/>and pool limit?"}}:::gate
        SWAP --> PAY
        PAY -- no --> OUT["Not dispatched,<br/>reason written down"]:::stop
        PAY -- yes --> M1["Model A"]:::cli & M2["Model B"]:::cli & M3["Model C"]:::cli
    end

    M1 & M2 & M3 --> JSON["consensus.json<br/>every answer, every skipped lane"]:::work
    M1 & M2 & M3 -. "tokens and cost" .-> LEDGER[("Salary ledger")]:::gate
    OUT --> JSON

    subgraph COURT["Judgment&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;"]
        JSON --> AGREE{{"Do they agree?"}}:::goal
        AGREE -- no --> DEBATE["Debate<br/>each argues its case and<br/>the best case against it"]:::work
        AGREE -- yes --> JUDGE["Orchestrator judges<br/>the evidence, not the votes"]:::goal
        DEBATE --> JUDGE
    end

    SOLO --> VERIFY{{"Verified?"}}:::live
    JUDGE --> VERIFY
    VERIFY -- "no, send it back" --> ORCH
    VERIFY -- yes --> FINAL(["Deliverable"]):::done

    classDef goal fill:#063524,stroke:#C9A24B,stroke-width:3px,color:#ffffff
    classDef work fill:#0B5D3B,stroke:#063524,stroke-width:2px,color:#ffffff
    classDef cli fill:#1A8757,stroke:#063524,stroke-width:2px,color:#ffffff
    classDef gate fill:#0A4A31,stroke:#C9A24B,stroke-width:2px,color:#F0DCA0
    classDef live fill:#0A3B52,stroke:#6DAEDB,stroke-width:2px,color:#ffffff
    classDef stop fill:#5A1A1A,stroke:#B04040,stroke-width:2px,color:#ffffff
    classDef done fill:#D4ECDE,stroke:#0B5D3B,stroke-width:3px,color:#063D27
    style FAN fill:#1A87571A,stroke:#1A8757
    style COURT fill:#C9A24B1A,stroke:#C9A24B
```

On a quota error the model is choked and the subtask hands over to the next model by the live ranking, re-priced at the economy gate. This is the descent and the return in one step: the cold model is left below, and the work comes back up on a living one. Reputation-staking judgments (severity calls, multi-step chains, anything that ships) are sent to two or three models that argue and steelman each other, and the orchestrator judges the argument quality.

## Per-model liveness

`economy.mjs` `isEligible` excludes dead models by id. `live-tier.mjs` probes each model's CLI (`classifyCliProbe`) and writes `liveness` and `lastVerified` per model id into `models.json`. The classifier is conservative: a transient 500 where the error suggests the same model is marked transient; a suggestion of a different model is marked dead; ambiguous results default to transient. A transient error never downgrades a model already marked alive. On roster rebuild, `liveness` and `lastVerified` are carried forward by id, not wiped on retier.

## Import main-guard

Everything in `live-tier.mjs` that probes or writes runs in `main()`, which is only called when the file is run directly. Importing it has no side effects.

A pool that cannot be reached during a re-tier (no network, logged-out CLI, provider down) keeps its last known models. It stays unrouted while it is down, and an outage does not empty the roster.

## Roster immutability

`models.json` is held immutable via `chattr +i` as a last-resort guard against accidental or malicious writes. `writeRoster` lifts the immutable bit, writes the file, and re-locks it in a `finally` block. On systems where passwordless `sudo`/`chattr` is unavailable, this degrades to a plain write. A roster inside a git checkout is never locked, because git could not update it. Only `models.json` is locked; `pool_status.json` has multiple legitimate writers and is not locked.

## Unattended runs

`mission.mjs` passes `--dangerously-skip-permissions` on every agy dispatch, because nobody is there to answer a prompt. `consensus.mjs` does so only with `--full-access`. The guardrail is the brief, so point a mission only at a folder and a machine you are willing to let it change.

## Engine-bypass gates

Located in `engine/hooks/`. Two shell hooks keep a cooperating model on the engine's path. They match command text, so they are a guardrail and not a sandbox. They need `jq`:

- **engine_gate.sh** (PreToolUse): denies manual lane steering (`economy ... choke`), shell writes to roster files, and in-process Node writes to the roster. Reads and the engine's own writes pass through.
- **dispatch_log.sh** (PreToolUse, non-blocking): appends one audit line per dispatch recording timestamp, driver, mission, role, lanes, and the live `pool_status` snapshot with its generated-time, so a stale roster is visible after the fact.

## Quickstart

For a step-by-step setup, see [docs/INSTALLATION.md](docs/INSTALLATION.md).

Install Node 18+, then the CLIs you want in the fleet (opencode, cline, agy, kilo). The engine reads its data from `CONFIG_DIR`. By default that is `~/.config/delegate-skills` when it holds a `models.json`, else the repo's own `engine/`. Then:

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

### cline
Install the Cline CLI (npm package or bundled binary), then `cline auth`. Needs Node 18+.

### agy (Google Antigravity CLI)
Install from the Antigravity CLI docs and complete first-launch auth, then verify with `agy help`. It has its own metered quota.

### kilo (Kilo Code CLI)
Install with `npm i -g @kilocode/cli`, then `kilo auth login`. Needs Node 18+. Kilo is a fork of opencode and shares its command set. It authenticates through its own login and does not use environment API keys. Use its free models (for example `kilo/kilo-auto/free`); the `kilo/~...-latest` hosted aliases need paid Kilo Gateway credits.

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

## The descent

She did not say goodbye. The dead never do.

It began with the birds. They stopped in the middle of a note, all of them at once, and in that silence every flower in the field turned its face to the ground, as if listening for footsteps below. She was already walking. The narcissus went black in her hair. Six seeds lay in her like six small coals, and each one knew the way home.

The earth opened without a sound. It had been practicing.

Her mother reached the place by nightfall and dug until her fingers were bone. She called the name into the hole until it was no longer a name, only a noise that an animal makes. What came back up was not an answer. It was the cold.

Then the light went, field by field. The rivers stopped with their mouths open. The orchards stood like hands thrust up from graves. In the houses they burned the chairs, then the doors, then the cradles, and when there was nothing left to burn they sat in the dark and counted each other breathing, and every night the count came out smaller.

Below, she took her seat beside the king. The crown they gave her there had never been alive. The shades came to her in their thousands and held up their empty hands, and she looked at them the way winter looks at a field.

She does not weep anymore. That was the last warm thing in her, and she left it at the gate.

Above, one voice after another falls silent. Somewhere a last lamp gutters, and whoever is holding it whispers that spring always comes.

Nothing in the dark agrees.

## Acknowledgements

The delegate and debate skills that HGR is built on come from nagdy ([amElnagdy](https://github.com/amElnagdy)):

- Delegate skills: [amElnagdy/delegate-skills](https://github.com/amElnagdy/delegate-skills)
- Debate review: [amElnagdy/review-skills](https://github.com/amElnagdy/review-skills)

## License

MIT. See [LICENSE](LICENSE).
