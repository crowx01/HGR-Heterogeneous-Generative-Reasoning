#!/usr/bin/env bash
# claude-fleet installer: puts fleet-proxy + wrappers in place, enables systemd user service,
# and writes a picker skeleton you fill by logging in to each CLI and running `install.sh --refresh-picker`.
set -euo pipefail

INSTALL_DIR="$HOME/.claude-fleet"
BIN_DIR="$HOME/.local/bin"
LIB_DIR="$HOME/.local/lib"
SYSD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROXY_URL="http://127.0.0.1:8787"
TOKEN_FILE="$INSTALL_DIR/token"

log() { printf '[claude-fleet] %s\n' "$*"; }
die() { printf '[claude-fleet] ERROR: %s\n' "$*" >&2; exit 1; }

check_node() {
  command -v node >/dev/null 2>&1 || die "node not found. Install Node.js >= 20 (https://nodejs.org)."
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -lt 20 ]; then
    die "node >= 20 required (found $(node --version)). Upgrade: https://nodejs.org"
  fi
}

check_clauth() {
  command -v clauth >/dev/null 2>&1 || die "clauth not found. Install: https://github.com/kagisearch/clauth (or your clauth source) and re-run."
}

check_mitmproxy() {
  command -v mitmproxy >/dev/null 2>&1 || log "note: mitmproxy not found (optional — only needed for TLS capture / debugging)."
}

# One random token per install. The proxy requires it, Claude Code sends it from settings.json.
write_token() {
  [ -s "$TOKEN_FILE" ] || (umask 077; node -p 'require("crypto").randomBytes(32).toString("hex")' > "$TOKEN_FILE")
  chmod 0600 "$TOKEN_FILE"
  node -e '
    const fs = require("fs"), [file, tokenFile] = process.argv.slice(1);
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    s.env = { ...s.env, ANTHROPIC_AUTH_TOKEN: fs.readFileSync(tokenFile, "utf8").trim() };
    fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
  ' "$INSTALL_DIR/settings.json" "$TOKEN_FILE"
  chmod 0600 "$INSTALL_DIR/settings.json"
}

# The token goes in through a file descriptor, so it never shows in the process list.
proxy_curl() { curl -sf -H @<(printf 'Authorization: Bearer %s' "$(cat "$TOKEN_FILE" 2>/dev/null)") "$@"; }

write_picker_skeleton() {
  local out="$INSTALL_DIR/settings.json"
  if [ -f "$out" ]; then
    log "picker exists: $out (leaving as-is; use --refresh-picker to regenerate)."
    return 0
  fi
  cat > "$out" <<'JSON'
{
  "_comment": "Picker skeleton. Real tokens live in the individual CLI configs (agy/kilo/opencode/cline/clauth). Run each CLI's login, then `install.sh --refresh-picker` to populate the full roster from /v1/models.",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_AUTH_TOKEN": "fleet-proxy-local"
  },
  "models": {
    "claude-sonnet-4-5-20250929": {
      "provider": "anthropic",
      "enabled": true,
      "note": "Served via clauth Pro OAuth through fleet-proxy."
    },
    "agy~gemini-4-hydrogen-high": {
      "provider": "agy",
      "enabled": false,
      "note": "Placeholder. Run `agy login` then `install.sh --refresh-picker`."
    },
    "kilo~placeholder": {
      "provider": "kilo",
      "enabled": false,
      "note": "Placeholder. Run `kilo login` then `install.sh --refresh-picker`."
    },
    "opencode~placeholder": {
      "provider": "opencode",
      "enabled": false,
      "note": "Placeholder. Run `opencode auth login` then `install.sh --refresh-picker`."
    },
    "cline~placeholder": {
      "provider": "cline",
      "enabled": false,
      "note": "Placeholder. Run `cline auth <provider>` then `install.sh --refresh-picker`."
    }
  }
}
JSON
  log "wrote picker skeleton: $out"
}

refresh_picker() {
  log "refreshing picker from $PROXY_URL/v1/models ..."
  proxy_curl -X POST "$PROXY_URL/v1/models/refresh" >/dev/null || die "could not reach $PROXY_URL/v1/models/refresh. Is fleet-proxy.service running? (systemctl --user status fleet-proxy)"
  local body
  body="$(proxy_curl "$PROXY_URL/v1/models")" || die "could not fetch $PROXY_URL/v1/models."
  local out="$INSTALL_DIR/settings.json"
  local tmp
  tmp="$(mktemp)"
  # Build a models object { id: { provider, enabled:true } } from /v1/models data.
  echo "$body" | node -e '
    const chunks=[]; process.stdin.on("data",c=>chunks.push(c)).on("end",()=>{
      const j=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const models={};
      for (const m of (j.data||[])) {
        const id=m.id;
        const provider = id.includes("~") ? id.split("~")[0] : (id.startsWith("claude")?"anthropic":"unknown");
        models[id] = { provider, enabled: true };
      }
      // The proxy only lists fleet models, so carry the Claude slots over from the current picker.
      let old = {};
      try { old = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch {}
      for (const [id, m] of Object.entries(old.models || {})) if (m.provider === "anthropic") models[id] = m;
      const settings = {
        ...old,
        env: { ...old.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:8787", ANTHROPIC_AUTH_TOKEN: "fleet-proxy-local" },
        models
      };
      process.stdout.write(JSON.stringify(settings, null, 2)+"\n");
    });
  ' "$out" > "$tmp"
  mv "$tmp" "$out"
  write_token
  log "picker regenerated: $out ($(jq '.models|length' "$out" 2>/dev/null || echo '?') entries)"
}

install_files() {
  mkdir -p "$INSTALL_DIR" "$BIN_DIR" "$LIB_DIR" "$SYSD_DIR"
  cp "$HERE/fleet-proxy.mjs" "$INSTALL_DIR/fleet-proxy.mjs"
  cp "$HERE/fleet-code.sh" "$INSTALL_DIR/fleet-code.sh"
  chmod 0755 "$INSTALL_DIR/fleet-code.sh"
  # Symlink wrappers
  for w in agy-mem opencode-mem cline-mem; do
    ln -sf "$HERE/wrappers/$w" "$BIN_DIR/$w"
  done
  ln -sf "$INSTALL_DIR/fleet-code.sh" "$BIN_DIR/fleet-code"
  ln -sf "$HERE/wrappers/claude-fleet-system.sh" "$LIB_DIR/claude-fleet-system.sh"
  # A re-install keeps an active subagent hijack.
  local unit="$SYSD_DIR/fleet-proxy.service" hijack=""
  [ -f "$unit" ] && hijack="$(grep -E '^Environment="?FLEET_HIJACK_' "$unit" || true)"
  cp "$HERE/systemd/fleet-proxy.service" "$unit"
  if [ -n "$hijack" ]; then
    { grep -vE '^#Environment="?FLEET_HIJACK_' "$HERE/systemd/fleet-proxy.service" | sed '/^ExecStart=/,$d'; printf '%s\n' "$hijack"; sed -n '/^ExecStart=/,$p' "$HERE/systemd/fleet-proxy.service"; } > "$unit"
    log "kept the subagent hijack that was active."
  fi
  log "files installed under $INSTALL_DIR, symlinks in $BIN_DIR, lib in $LIB_DIR, unit in $SYSD_DIR."
}

enable_service() {
  systemctl --user daemon-reload
  systemctl --user enable fleet-proxy.service
  systemctl --user restart fleet-proxy.service # restart, so a re-install runs the new proxy
  log "fleet-proxy.service enabled. Health: $(curl -sf "$PROXY_URL/health" || echo 'not-yet-reachable')"
}

print_next_steps() {
  cat <<EOF

Next steps:
  1. Authenticate Anthropic:    clauth login Anthropic && clauth switch Anthropic
  2. Authenticate the fleet:    agy login && kilo login && opencode auth login && cline auth <provider>
  3. Rebuild the picker:        $(basename "$0") --refresh-picker
  4. Launch Claude Code:        fleet-code

(Alternate clauth profile: CLAUTH_PROFILE=MyProfile fleet-code)
EOF
}

main() {
  case "${1:-}" in
    --refresh-picker) refresh_picker; exit 0 ;;
    --dry-run)
      log "DRY RUN: would install into $INSTALL_DIR, link $BIN_DIR/{fleet-code,agy-mem,opencode-mem,cline-mem}, lib $LIB_DIR/claude-fleet-system.sh, unit $SYSD_DIR/fleet-proxy.service, write picker skeleton, and enable systemd user service."
      exit 0 ;;
    -h|--help)
      cat <<EOF
Usage: $(basename "$0") [--dry-run|--refresh-picker|--help]
  (no args)           full install
  --dry-run           print planned actions, write nothing
  --refresh-picker    regenerate ~/.claude-fleet/settings.json from the running proxy
EOF
      exit 0 ;;
  esac
  check_node
  check_clauth
  check_mitmproxy
  install_files
  write_picker_skeleton
  write_token
  enable_service
  print_next_steps
}

main "$@"
