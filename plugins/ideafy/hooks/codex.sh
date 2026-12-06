#!/bin/sh
# Ideafy's one Codex hook. Every event in hooks/codex-hooks.json runs this same
# script; it reads the event from stdin and decides what to ask the local
# Ideafy server:
#
#   UserPromptSubmit  the card policy for this turn, printed for Codex to add
#                     to the turn's context; then the turn is reported
#   PreToolUse        the tool is reported; an apply_patch also waits for the
#                     edit check, and a refusal is written to stderr with exit 2,
#                     which Codex turns into "Command blocked by PreToolUse hook"
#   SessionEnd        the session is reported gone, and its folder is released
#   anything else     reported, nothing printed
#
# Reports go out in the background with a one-second cap, so they never delay a
# turn. App not running, or any failure: nothing is printed and the edit goes
# ahead. The one exception is a short "launch Ideafy" note, only in a folder
# that is a registered project and not a Work project.
#
# A CLI the Ideafy app started itself (IDEAFY_APP_RUN=1) carries its policy in
# its prompt and is already known to the board: it gets the branch check only.

# shellcheck source=ideafy-port.sh
. "$(dirname "$0")/ideafy-port.sh"

body=$(cat)
APP_RUN="${IDEAFY_APP_RUN:-0}"

# A top-level string field of the event. A quote inside the prompt or a patch
# arrives escaped (\"), so it never matches the bare "name" this looks for.
field() {
  printf '%s' "$body" \
    | grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" \
    | head -n 1 \
    | sed 's/^.*:[[:space:]]*"\(.*\)"$/\1/'
}

event=$(field hook_event_name)

card=$(printf %s "${IDEAFY_CARD_ID:-}" | tr -cd 'A-Za-z0-9_-')
origin=$(printf %s "${CODEX_INTERNAL_ORIGINATOR_OVERRIDE:-}" | tr -cd 'A-Za-z0-9 _.-' | sed 's/ /%20/g')

# The Codex process, so a closed terminal frees its card at once: the first
# ancestor that is not a shell, at most 3 levels above this script's parent.
codex_pid() {
  pid=$PPID; n=0
  while [ "$n" -le 3 ] && [ "$pid" -gt 1 ] 2>/dev/null; do
    line=$(ps -o ppid=,comm= -p "$pid" 2>/dev/null) || break
    # shellcheck disable=SC2086
    set -- $line
    [ $# -ge 2 ] || break
    up=$1; shift; name=$(basename -- "$*" 2>/dev/null); name=${name#-}
    case "$name" in
      sh|bash|zsh|dash) pid=$(printf %s "$up" | tr -cd 0-9); n=$((n + 1)) ;;
      *) printf %s "$pid"; return 0 ;;
    esac
  done
}

report() {
  printf '%s' "$body" | IDEAFY_HOOK_MAX_TIME=1 ideafy_post "/api/session-activity?$activity_query" >/dev/null 2>&1 || :
}

# Taken before anything goes to the background, while the ancestors still run.
activity_query="provider=codex&card=${card}&originator=${origin}&pid=$(codex_pid)"

report_in_background() {
  [ "$APP_RUN" = "1" ] && return 0
  ( report ) </dev/null >/dev/null 2>&1 &
}

DB="${IDEAFY_DATA_DIR}/kanban.db"

# Is this folder a registered project (or inside one) that is not a Work
# project? Any doubt (no sqlite3, no database) is a no, so the note stays out.
tracked_and_not_work() {
  [ -f "$DB" ] || return 1
  command -v sqlite3 >/dev/null 2>&1 || return 1
  dir_esc=$(printf %s "$PWD" | sed "s/'/''/g")
  mode=$(sqlite3 "$DB" \
    "SELECT 'mode=' || COALESCE(mode, '') FROM projects WHERE folder_path = '${dir_esc}' OR substr('${dir_esc}', 1, length(folder_path) + 1) = folder_path || '/' ORDER BY length(folder_path) DESC LIMIT 1;" \
    2>/dev/null) || return 1
  [ -n "$mode" ] && [ "$mode" != "mode=work" ]
}

case "$event" in
  UserPromptSubmit)
    [ "$APP_RUN" = "1" ] && exit 0
    rc=0
    policy=$(printf '%s' "$body" | ideafy_post "/api/hook-context?provider=codex&card_hint=${card}") || rc=$?
    if [ "$rc" -eq 0 ]; then
      [ -n "$policy" ] && printf '%s\n' "$policy"
    elif [ "$rc" -eq 1 ] && tracked_and_not_work; then
      # No port answered. rc 2 is a server that is up but slow: say nothing.
      printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"The Ideafy app is not running, so card tracking and the edit check are off for this session. This folder is an Ideafy project: ask the user once whether to launch Ideafy (open -b com.ozangencer.ideafy). Do not ask again on later turns."}}'
    fi
    # After the policy, so the server sees the session's first turn there first.
    report_in_background
    ;;

  PreToolUse)
    report_in_background
    if [ "$(field tool_name)" = "apply_patch" ]; then
      denial=$(printf '%s' "$body" | ideafy_post "/api/pre-edit-check?provider=codex&folderCheck=1&appRun=${APP_RUN}") || :
      if [ -n "$denial" ]; then
        printf '%s\n' "$denial" >&2
        exit 2
      fi
    fi
    ;;

  SessionEnd)
    [ "$APP_RUN" = "1" ] && exit 0
    # Codex gives this event 3 seconds: release the folder first, one second each.
    printf '%s' "$body" | IDEAFY_HOOK_MAX_TIME=1 ideafy_post "/api/session-end" >/dev/null 2>&1 || :
    report
    ;;

  *)
    report_in_background
    ;;
esac

exit 0
