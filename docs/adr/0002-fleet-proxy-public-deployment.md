# ADR 0002: Fleet-proxy public deployment (claude-fleet)

- Status: Accepted
- Date: 2026-12-09
- Public repo: https://github.com/crowx01/claude-fleet

## Context

The fleet-proxy (`~/.claude-code-router/fleet-proxy.mjs`), the `fleet-code.sh` launcher, the `*-mem` CLI wrappers (`~/.local/bin/{agy,opencode,cline}-mem`), and `claude-fleet-system.sh` (`~/.local/lib/`) were all developed in-place on the working machine. They are the only moving parts that let `/model` inside Claude Code pick free fleet models (agy, opencode, cline, kilo) while Claude slots continue to route to Pro OAuth via `clauth`.

Because they live under scattered `$HOME` paths, a new machine cannot pick them up: there is no reproducible bootstrap, and the files mix personal state (profile names, token-bearing settings.json) with the generic proxy code.

## Decision

Split the generic pieces into a public, installable repo and keep this ADR as the private pointer / rationale:

- Public repo: `crowx01/claude-fleet` (MIT, see link above). Contains the unmodified `fleet-proxy.mjs`, the parameterized `fleet-code.sh` (profile via `$CLAUTH_PROFILE`, default `Fleet`), the three `*-mem` wrappers, `claude-fleet-system.sh`, a systemd user unit, and an `install.sh` that wires everything into `~/.claude-fleet/`, `~/.local/bin/`, `~/.local/lib/`, and `~/.config/systemd/user/`.
- Private (this ADR): rationale, the list of local paths that were the source of truth, and any machine-specific notes that must not ship publicly.

Install UX:

```bash
git clone https://github.com/crowx01/claude-fleet.git
cd claude-fleet
./install.sh
# then: clauth login / agy login / kilo login / opencode auth login / cline auth <provider>
./install.sh --refresh-picker
fleet-code
```

## Consequences

- 2-step bootstrap on a fresh machine: clone + `install.sh`, then per-CLI auth, then `--refresh-picker` to populate the `/model` list from the live `/v1/models` roster.
- Zero secrets in the public repo: the picker skeleton ships with placeholder stubs (`enabled:false`) for agy/kilo/opencode/cline and one enabled Anthropic entry; real tokens remain in each CLI's own config directory and are never written to anything the public repo tracks.
- All CLI authentication stays per-user, post-install. The public installer never touches credentials.
- The local files under `~/.claude-code-router/` and `~/.local/{bin,lib}/` remain the live copies on this machine; the public repo is the canonical "fresh-machine" source. When changes are needed, edit in the public repo, re-run `install.sh` here, and commit upstream.
