#!/usr/bin/env bash
set -euo pipefail

FLEET_HIJACK_CLAUDE=kilo~nvidia/nemotron-3-ultra-550b-a55b:free
FLEET_HIJACK_TARGET=claude-haiku-5-5
DISABLE=0

usage() {
    cat <<'EOF'
Usage: install-subagent-hijack.sh [OPTIONS]

Options:
  --model <id>      Model to assign to FLEET_HIJACK_CLAUDE
  --target <slot>   Claude slot to assign to FLEET_HIJACK_TARGET
  --disable         Comment out FLEET_HIJACK_CLAUDE and FLEET_HIJACK_TARGET
  --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --model)
            if [[ $# -lt 2 ]]; then
                echo "Error: --model requires an argument" >&2
                exit 1
            fi
            FLEET_HIJACK_CLAUDE="$2"
            shift 2
            ;;
        --target)
            if [[ $# -lt 2 ]]; then
                echo "Error: --target requires an argument" >&2
                exit 1
            fi
            FLEET_HIJACK_TARGET="$2"
            shift 2
            ;;
        --disable)
            DISABLE=1
            shift
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

# Both values end up in a systemd unit through sed, so only plain model ids are accepted.
MODEL_ID='^[A-Za-z0-9][A-Za-z0-9 ()._:@~/-]*$'
for value in "$FLEET_HIJACK_CLAUDE" "$FLEET_HIJACK_TARGET"; do
    if [[ ! "$value" =~ $MODEL_ID ]]; then
        echo "Error: not a valid model id: $value" >&2
        exit 1
    fi
done

UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/fleet-proxy.service"

if [[ ! -f "$UNIT" ]]; then
    echo "Error: fleet-proxy.service not installed yet - run ./install.sh first" >&2
    exit 1
fi

if [[ "$DISABLE" -eq 1 ]]; then
    sed -i -E 's/^([[:space:]]*)(Environment="?FLEET_HIJACK_CLAUDE=.*)/\1#\2/' "$UNIT"
    sed -i -E 's/^([[:space:]]*)(Environment="?FLEET_HIJACK_TARGET=.*)/\1#\2/' "$UNIT"
else
    TMP_FILE="$(mktemp)"
    TMP_OUT="$(mktemp)"
    trap 'rm -f "$TMP_FILE" "$TMP_OUT"' EXIT
    sed -E '/^[[:space:]]*#?[[:space:]]*Environment="?FLEET_HIJACK_(CLAUDE|TARGET)=/d' "$UNIT" > "$TMP_FILE"
    sed -E "/^\[Service\]/a Environment=\"FLEET_HIJACK_CLAUDE=${FLEET_HIJACK_CLAUDE}\"\nEnvironment=\"FLEET_HIJACK_TARGET=${FLEET_HIJACK_TARGET}\"" "$TMP_FILE" > "$TMP_OUT"
    cat "$TMP_OUT" > "$UNIT"
    rm -f "$TMP_FILE" "$TMP_OUT"
    trap - EXIT
fi

systemctl --user daemon-reload
systemctl --user restart fleet-proxy.service

ENVIRONMENT_OUTPUT="$(systemctl --user show fleet-proxy.service -p Environment)"
echo "$ENVIRONMENT_OUTPUT"

HEALTH_OK=0
HEALTH_OUTPUT=""
for attempt in 1 2 3 4 5; do
    if HEALTH_OUTPUT="$(curl -sf http://127.0.0.1:8787/health)"; then
        echo "$HEALTH_OUTPUT"
        HEALTH_OK=1
        break
    fi
    sleep 1
done

if [[ "$HEALTH_OK" -ne 1 ]]; then
    echo "Health check failed: http://127.0.0.1:8787/health did not respond after 5 attempts" >&2
    exit 1
fi

exit 0
