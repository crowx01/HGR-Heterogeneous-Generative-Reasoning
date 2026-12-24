# ADR 0002: Fleet-proxy deployment (claude-fleet subdirectory of HGR)
- Status: Accepted (supersedes earlier public-repo plan)
- Date: 2026-12-09
- Note (2026-12-24): this repo is public now, so "private by default" below no longer holds. The code in it carries no secrets. Tokens are created at install time and stay in the user's home.

## Context

The fleet-proxy (~/.claude-code-router/fleet-proxy.mjs), the fleet-code.sh launcher, the *-mem CLI wrappers (~/.local/bin/{agy,opencode,cline}-mem), and claude-fleet-system.sh (~/.local/lib/) were all developed in-place on the working machine. They are the only moving parts that let /model inside Claude Code pick free fleet models (agy, opencode, cline, kilo) while Claude slots continue to route to Pro OAuth via clauth.

Because they live under scattered $HOME paths, a new machine cannot pick them up: there is no reproducible bootstrap, and the files mix personal state (profile names, token-bearing settings.json) with the generic proxy code.

An earlier plan split these files into a separate public repo. HGR is already the private rationale repo, and splitting out a separate public repo added bootstrap friction, another remote to maintain, and risk of drift between private rationale and public code. A public repo also contradicts private-by-default handling for code that sits alongside token-bearing configuration and personal setup.

## Decision

claude-fleet/ lives as a subdirectory of the private HGR repo (crowx01/HGR), not as a public GitHub repo.

The same files are kept, sourced from HGR/claude-fleet/: fleet-proxy.mjs, fleet-code.sh, *-mem wrappers, claude-fleet-system.sh, systemd unit, install.sh.

Keeping it as a subdirectory of HGR means one clone, one source of truth, private by default (no accidental secret leak via a public repo). MIT licensing is moot while private. If ever made public later, it can be split out then.

## Consequences

- 2-step bootstrap on a fresh machine: clone + install.sh, then per-CLI auth, then --refresh-picker to populate the /model list.
- Zero secrets: placeholder stubs in picker; real tokens stay in each CLI's own config.
- All CLI authentication stays per-user, post-install.
- Local files under ~/.claude-code-router/ and ~/.local/{bin,lib}/ remain the live copies; source of truth is HGR/claude-fleet/.
- One remote to maintain for both rationale and code, eliminating drift between HGR rationale and a separate codebase.
- Private by default: no public exposure of fleet-proxy code or adjacent configuration by accident.

## Install

git clone https://github.com/crowx01/HGR-Heterogeneous-Generative-Reasoning
cd HGR-Heterogeneous-Generative-Reasoning/claude-fleet
./install.sh
