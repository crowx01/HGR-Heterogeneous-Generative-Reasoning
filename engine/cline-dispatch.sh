#!/usr/bin/env bash
# cline-dispatch.sh — dispatch to cline with provider auto-switching.
# cline's openai-compatible only stores one config at a time, so this script
# re-auths before each dispatch based on the model prefix.
#
# Usage: cline-dispatch.sh <model> <prompt>
# Models: @cf/* (cloudflare), nvidia_nim/* (nvidia NIM), openrouter/* (openrouter), * (default openrouter)
set -euo pipefail
source "${HOME}/.config/llm-keys.env"

# cline stores one provider config per user, so two dispatches at once would run on each other's
# provider. exec keeps fd 9 open, which holds the lock until cline exits.
mkdir -p "${HOME}/.cache"
exec 9>"${HOME}/.cache/cline-dispatch.lock"
flock 9

# Note: cline only takes the key as an argument, so it is visible in the process list while
# "cline auth" runs. Do not use this on a machine you share.
auth() { cline auth "$@" >/dev/null 9>&- || { echo "cline-dispatch: cline auth failed" >&2; exit 1; }; }

MODEL="${1:?usage: cline-dispatch.sh <model> <prompt>}"
shift
PROMPT="$*"

case "$MODEL" in
  @cf/*)
    auth --provider openai-compatible \
      --apikey "$CLOUDFLARE_API_KEY" \
      --baseurl "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1" \
      --modelid "$MODEL"
    exec cline --provider openai-compatible --model "$MODEL" "$PROMPT"
    ;;
  nvidia_nim/*|mistralai/*)
    auth --provider openai-compatible \
      --apikey "$NVIDIA_NIM_API_KEY" \
      --baseurl "https://integrate.api.nvidia.com/v1" \
      --modelid "${MODEL#nvidia_nim/}"
    exec cline --provider openai-compatible --model "${MODEL#nvidia_nim/}" "$PROMPT"
    ;;
  *)
    exec cline --provider openrouter --model "$MODEL" "$PROMPT"
    ;;
esac
