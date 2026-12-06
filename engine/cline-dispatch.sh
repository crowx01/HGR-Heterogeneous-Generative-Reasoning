#!/usr/bin/env bash
# cline-dispatch.sh — dispatch to cline with provider auto-switching.
# cline's openai-compatible only stores one config at a time, so this script
# re-auths before each dispatch based on the model prefix.
#
# Usage: cline-dispatch.sh <model> <prompt-or-brief-file>
# Models: @cf/* (cloudflare), nvidia_nim/* (nvidia NIM), openrouter/* (openrouter), * (default openrouter)
set -euo pipefail
source "${HOME}/.config/llm-keys.env"

MODEL="${1:?usage: cline-dispatch.sh <model> <prompt>}"
shift
PROMPT="$*"

case "$MODEL" in
  @cf/*)
    cline auth --provider openai-compatible \
      --apikey "$CLOUDFLARE_API_KEY" \
      --baseurl "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1" \
      --modelid "$MODEL" >/dev/null 2>&1
    exec cline --provider openai-compatible --model "$MODEL" "$PROMPT"
    ;;
  nvidia_nim/*|mistralai/*)
    cline auth --provider openai-compatible \
      --apikey "$NVIDIA_NIM_API_KEY" \
      --baseurl "https://integrate.api.nvidia.com/v1" \
      --modelid "$MODEL" >/dev/null 2>&1
    exec cline --provider openai-compatible --model "$MODEL" "$PROMPT"
    ;;
  *)
    exec cline --provider openrouter --model "$MODEL" "$PROMPT"
    ;;
esac
