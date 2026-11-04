#!/usr/bin/env bash
# engine_gate.sh - PreToolUse(Bash) gate. Mechanically blocks the two ways the
# model can CROSS the user's HARD "route through the engine" rule by hand:
#   (a) manually choking a lane to steer routing   (node economy(.mjs) ... choke ...)
#   (b) hand-editing the live roster/routing files  (shell write to models.json / pool_status.json)
# Reads (cat/jq/grep/diff/md5sum) stay allowed; the engine's own node scripts
# (mission.mjs / consensus.mjs / live-tier.mjs) write models.json in-process and
# never appear as a shell write operator, so they are NOT blocked.
# Emits a PreToolUse deny decision as JSON on a match; otherwise stays silent (allow).

cmd="$(jq -r '.tool_input.command // ""' 2>/dev/null)"
[ -z "$cmd" ] && exit 0

deny() {
  printf '%s\n' "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":$1}}"
  exit 0
}

# (a) manual lane choke = engine bypass (CLAUDE.md rule 8). The engine chokes
#     lanes itself in-process on real failure signals; a hand-run choke is a steer.
if printf '%s' "$cmd" | grep -Eq '\beconomy(\.m?js)?\b.*\bchoke\b'; then
  deny '"BLOCKED: manual `economy choke` is an engine bypass (HARD rule 8 / feedback_route_through_engine_never_bypass). Do not hand-steer lanes. Let the engine handover chain route on a real failure, or ask the user. If the user explicitly wants a lane choked, they run it themselves."'
fi

# (b) hand-editing the live roster/routing state outside the engine's own scripts.
#     Matches a shell WRITE verb or redirect targeting models.json / pool_status.json.
if printf '%s' "$cmd" | grep -Eq '(^|[[:space:]|&;(])(sed[[:space:]]+-i|cp|mv|dd|truncate|tee)([[:space:]]).*(models|pool_status)\.json'; then
  deny '"BLOCKED: hand-editing the live roster (models.json / pool_status.json) via a shell write is an engine bypass. The roster is rebuilt by the engine (live-tier.mjs), not hand-edited (see feedback: live models not pools). Reads are fine; if a write is truly needed, ask the user first."'
fi
if printf '%s' "$cmd" | grep -Eq '>>?[[:space:]]*["'"'"']?([^[:space:]|&;>]*/)?(models|pool_status)\.json'; then
  deny '"BLOCKED: redirecting output into the live roster (models.json / pool_status.json) is an engine bypass. The roster is rebuilt by the engine (live-tier.mjs), not hand-written. Reads are fine; if a write is truly needed, ask the user first."'
fi

# (c) in-process node write to the engine roster/config: inline eval, or preloading the
#     tiering module. live-tier.mjs is now main-guarded (import = no side effects), but
#     these shell-visible forms are blocked as defense in depth.
if printf '%s' "$cmd" | grep -Eq '\bnode\b.*(-e|--eval|-p|--print)\b' \
   && printf '%s' "$cmd" | grep -Eq '(models|pool_status)\.json|live-tier|delegate-skills'; then
  deny '"BLOCKED: inline `node -e/-p` touching the engine roster/config is an in-process bypass of the roster-write gate. Use the engine entrypoints (node live-tier.mjs / route.mjs), never ad-hoc inline node. If truly needed, ask the user first."'
fi
if printf '%s' "$cmd" | grep -Eq '\bnode\b.*(--import|--require|[[:space:]]-r[[:space:]]).*live-tier'; then
  deny '"BLOCKED: preloading live-tier.mjs via node --import/--require/-r is an in-process bypass. Run it directly (node live-tier.mjs); do not preload it into another process."'
fi

exit 0
