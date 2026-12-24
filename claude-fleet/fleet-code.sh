#!/usr/bin/env bash
# ONE Claude session with everything: real Claude (your Pro subscription) + free models, all in /model.
# Routes through the clauth profile (default "Fleet") -> fleet-proxy, which sends claude-* to Anthropic (Pro OAuth)
# and <cli>~<model> to the free fleet. Switch models live with /model.
set -euo pipefail
PROFILE="${CLAUTH_PROFILE:-Fleet}"
# No Fleet profile yet: use the Anthropic one, the settings file below does the routing either way.
if [ -z "${CLAUTH_PROFILE:-}" ] && [ ! -d "$HOME/.clauth/profiles/Fleet" ] && [ -d "$HOME/.clauth/profiles/Anthropic" ]; then
  PROFILE=Anthropic
fi
# ensure the proxy is up (normally the systemd user service keeps it running)
curl -sf http://127.0.0.1:8787/health >/dev/null 2>&1 || systemctl --user start fleet-proxy.service 2>/dev/null || {
  setsid node "$HOME/.claude-fleet/fleet-proxy.mjs" >"$HOME/.claude-fleet/fleet-proxy.log" 2>&1 & disown; sleep 1;
}
# Refresh model cache so new picker entries (added after `cline auth` / `opencode login` since last session) are available on turn 1 instead of waiting MODEL_TTL_MS.
curl -sf -X POST -H @<(printf 'Authorization: Bearer %s' "$(cat "$HOME/.claude-fleet/token" 2>/dev/null)") http://127.0.0.1:8787/v1/models/refresh >/dev/null 2>&1 || true
exec clauth start "$PROFILE" --settings "$HOME/.claude-fleet/settings.json" "$@"
