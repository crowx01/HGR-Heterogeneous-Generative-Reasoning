#!/usr/bin/env bash
# engine_gate.sh - PreToolUse(Bash) gate. Mechanically blocks the two ways the
# model can CROSS the user's HARD "route through the engine" rule by hand:
#   (a) manually choking a lane to steer routing   (node economy(.mjs) ... choke ...)
#   (b) hand-editing the live roster/routing files  (shell write to models.json / pool_status.json)
# Reads (cat/jq/grep/diff/md5sum) stay allowed; the engine's own node scripts
# (mission.mjs / consensus.mjs / live-tier.mjs) write models.json in-process and
# never appear as a shell write operator, so they are NOT blocked.
# Emits a PreToolUse deny decision as JSON on a match; otherwise stays silent (allow).

# This is a guardrail for a cooperating model, not a sandbox: it matches command text, so a script
# or another interpreter gets past it.
command -v jq >/dev/null 2>&1 || { echo "engine_gate.sh: jq not found, gate is OFF" >&2; exit 0; }

cmd="$(jq -r '.tool_input.command // ""' 2>/dev/null)"
[ -z "$cmd" ] && exit 0
cmd="${cmd//$'\\\n'/ }" # a continued line is one command

deny() {
  printf '%s\n' "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":$1}}"
  exit 0
}

# Text for (a) and (b): quotes come off the file names that matter, every other quoted string and
# stderr redirects go away, so their contents cannot look like shell syntax.
plain="$(printf '%s' "$cmd" | sed -Ez \
  -e "s/([\"'])([^\"'[:space:]]*(models\.json|pool_status\.json|economy\.m?js))\1/\2/g" \
  -e "s/'[^']*'|\"[^\"]*\"/Q/g" \
  -e 's/[0-9]+>+[[:space:]]*(&[0-9-]+|\/dev\/null)//g')"
hit() { printf '%s' "$plain" | grep -Eq "$1"; }

# (a) manual lane choke = engine bypass. The engine chokes lanes itself in-process on real failure
#     signals; a hand-run choke is a steer.
if hit 'economy\.m?js[[:space:]]+choke\b'; then
  deny '"BLOCKED: manual `economy choke` is an engine bypass. Do not hand-steer lanes. Let the engine handover chain route on a real failure, or ask the user. If the user explicitly wants a lane choked, they run it themselves."'
fi

# (b) hand-editing the live roster/routing state outside the engine's own scripts: a write verb with
#     the roster as its target, or a redirect into it. [^|;&] keeps each match inside one command.
F='([^[:space:]|;&<>]*/)?(models|pool_status)\.json([^A-Za-z0-9._-]|$)'
START='(^|[|;&(][[:space:]]*|[[:space:]])'
if hit "${START}sed[[:space:]]([^|;&]*[[:space:]])?(-[nErsuz]*i[A-Za-z0-9._~]*|--in-place[^[:space:]]*)[[:space:]]([^|;&]*[[:space:]])?$F" \
   || hit "${START}sed[[:space:]][^|;&]*$F[^|;&]*(-i|--in-place)" \
   || hit "${START}perl[[:space:]]([^|;&]*[[:space:]])?-[a-z]*i[^|;&]*[[:space:]]$F" \
   || hit "${START}(rm|mv|truncate|tee|sponge)[[:space:]]([^|;&<]*[[:space:]])?$F" \
   || hit "${START}dd[[:space:]][^|;&]*of=$F" \
   || hit "${START}(cp|install|ln)[[:space:]][^|;&]*[[:space:]]([^[:space:]|;&<>]*/)?(models|pool_status)\.json[[:space:]]*(\$|[|;&)#])"; then
  deny '"BLOCKED: hand-editing the live roster (models.json / pool_status.json) via a shell write is an engine bypass. The roster is rebuilt by the engine (live-tier.mjs), not hand-edited. Reads are fine; if a write is truly needed, ask the user first."'
fi
if hit ">[>|]?[[:space:]]*$F"; then
  deny '"BLOCKED: redirecting output into the live roster (models.json / pool_status.json) is an engine bypass. The roster is rebuilt by the engine (live-tier.mjs), not hand-written. Reads are fine; if a write is truly needed, ask the user first."'
fi

# (c) in-process node write to the engine roster/config: inline eval, or preloading the
#     tiering module. live-tier.mjs is now main-guarded (import = no side effects), but
#     these shell-visible forms are blocked as defense in depth.
if printf '%s' "$cmd" | grep -Eq '\bnode[[:space:]]+(-[^[:space:]]+[[:space:]]+)*(-e|--eval|-p|--print)\b' \
   && printf '%s' "$cmd" | grep -Eq '(models|pool_status)\.json|live-tier|delegate-skills'; then
  deny '"BLOCKED: inline `node -e/-p` touching the engine roster/config is an in-process bypass of the roster-write gate. Use the engine entrypoints (node live-tier.mjs / route.mjs), never ad-hoc inline node. If truly needed, ask the user first."'
fi
if printf '%s' "$cmd" | grep -Eq '\bnode\b.*(--import|--require|[[:space:]]-r[[:space:]]).*live-tier'; then
  deny '"BLOCKED: preloading live-tier.mjs via node --import/--require/-r is an in-process bypass. Run it directly (node live-tier.mjs); do not preload it into another process."'
fi

exit 0
