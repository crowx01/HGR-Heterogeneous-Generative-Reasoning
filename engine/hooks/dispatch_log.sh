#!/usr/bin/env bash
# dispatch_log.sh - PreToolUse(Bash) logger. Non-blocking (always exit 0).
# When a Bash command dispatches to the fleet (mission.mjs / consensus.mjs), it
# appends one audit line to ~/.claude/engine_dispatch.log recording: timestamp,
# mission, role, lanes requested, and the LIVE pool/tier snapshot the pick is made
# from (pool_status.json pools + its generated-at time, so staleness is visible).
# This makes every lane choice auditable by the user, including the one shape the
# deny-gate can't police (a hand-passed --lanes to consensus).

umask 077 # commands can name targets
LOG="$HOME/.claude/engine_dispatch.log"
DS="${CONFIG_DIR:-$HOME/.config/delegate-skills}"
cmd="$(jq -r '.tool_input.command // ""' 2>/dev/null)"
[ -z "$cmd" ] && exit 0

# only log actual fleet dispatches
printf '%s' "$cmd" | grep -Eq '(mission|consensus)\.mjs' || exit 0

ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
role="$(printf '%s' "$cmd"    | grep -oE -- '--role[= ]+[^ ]+'    | head -1 | sed -E 's/--role[= ]+//')"
lanes="$(printf '%s' "$cmd"   | grep -oE -- '--lanes[= ]+[^ ]+'   | head -1 | sed -E 's/--lanes[= ]+//')"
mission="$(printf '%s' "$cmd" | grep -oE -- '--mission[= ]+[^ ]+' | head -1 | sed -E 's/--mission[= ]+//')"
driver="$(printf '%s' "$cmd"  | grep -oE '(mission|consensus)\.mjs' | head -1)"

# live pool/tier snapshot the pick is drawn from (cheap, no network)
gen="$(jq -r '.generated // "?"' "$DS/pool_status.json" 2>/dev/null)"
pools="$(jq -rc '[.pools|to_entries[]|"\(.key)=\(.value.status)"]|join(",")' "$DS/pool_status.json" 2>/dev/null)"

printf '%s | driver=%s mission=%s role=%s lanes=%s | pool_status@%s | %s\n' \
  "$ts" "${driver:-?}" "${mission:-?}" "${role:--}" "${lanes:--}" "${gen:-?}" "${pools:-?}" >> "$LOG" 2>/dev/null

exit 0
