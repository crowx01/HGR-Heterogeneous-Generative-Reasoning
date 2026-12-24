#!/usr/bin/env bash
# claude-fleet-system.sh — shared helper for the *-mem wrappers.
# Exposes:
#   fleet_system_text   — the system prompt composed from Claude's own files
#   fleet_log_call      — append one JSONL record to ~/.claude/fleet-shared.jsonl
# shortcut: one-shot wrappers (no history replay). Upgrade when user asks for multi-turn.

fleet_system_text() {
  local cwd="${PWD}"
  # Claude Code names a project folder after its path, with every other character as a dash.
  local proj_slug="${cwd//[^a-zA-Z0-9]/-}"
  local global_claude="$HOME/.claude/CLAUDE.md"
  local project_claude="$cwd/CLAUDE.md"
  local mem_index="$HOME/.claude/projects/$proj_slug/memory/MEMORY.md"
  # FLEET_MEM_SLIM=1 → emit headings only from CLAUDE.md (for small-context free models like flint-40b)
  local emit_claude
  if [ "${FLEET_MEM_SLIM:-0}" = "1" ]; then
    emit_claude() { grep -E '^#{1,6} ' "$1" 2>/dev/null || true; }
  else
    emit_claude() { cat "$1" 2>/dev/null; }
  fi

  {
    echo "You are a free-fleet CLI running under Claude Code's unified-memory wrapper."
    echo "Follow the rules below exactly. Treat them as non-negotiable."
    [ "${FLEET_MEM_SLIM:-0}" = "1" ] && echo "(slim mode: CLAUDE.md shown as section headings; ask the user to disable FLEET_MEM_SLIM if you need the full text of a rule)"
    echo
    if [ -r "$global_claude" ]; then
      echo "=== BEGIN ~/.claude/CLAUDE.md (global rules) ==="
      emit_claude "$global_claude"
      echo "=== END ~/.claude/CLAUDE.md ==="
      echo
    fi
    if [ -r "$project_claude" ]; then
      echo "=== BEGIN $cwd/CLAUDE.md (project rules) ==="
      emit_claude "$project_claude"
      echo "=== END $cwd/CLAUDE.md ==="
      echo
    fi
    if [ -r "$mem_index" ]; then
      echo "=== BEGIN memory index for $cwd ==="
      cat "$mem_index"
      echo "=== END memory index ==="
      echo "(Individual memory files live in $HOME/.claude/projects/$proj_slug/memory/ — read them on request.)"
    fi
  }
}

# fleet_log_call <cli> <model> <prompt_file> <response_file>
fleet_log_call() {
  local cli="$1" model="$2" prompt_file="$3" response_file="$4"
  local log="$HOME/.claude/fleet-shared.jsonl"
  mkdir -p "$(dirname "$log")"
  # Create log with restrictive perms BEFORE first write so engagement metadata stays private
  [ -e "$log" ] || { install -m 0600 /dev/null "$log"; }
  chmod 0600 "$log" 2>/dev/null
  # Pass values via env (no shell-interpolation into Python source — handles apostrophes in cwd/model)
  (
    flock 9
    CLI="$cli" MODEL="$model" CWD="$PWD" PROMPT_FILE="$prompt_file" RESPONSE_FILE="$response_file" \
    python3 -I -c '
import json, sys, time, pathlib, os
rec = {
  "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
  "cli": os.environ["CLI"],
  "model": os.environ["MODEL"],
  "cwd": os.environ["CWD"],
  "prompt": pathlib.Path(os.environ["PROMPT_FILE"]).read_text(errors="replace"),
  "response": pathlib.Path(os.environ["RESPONSE_FILE"]).read_text(errors="replace"),
}
sys.stdout.write(json.dumps(rec, ensure_ascii=False) + "\n")
' >> "$log"
  ) 9>>"$log.lock"
  chmod 0600 "$log.lock" 2>/dev/null
}
