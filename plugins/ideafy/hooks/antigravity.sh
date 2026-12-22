#!/bin/sh
# Ideafy's one Antigravity (agy) hook. Every event in the plugin's hooks.json
# runs this same script with the event's name as its argument: agy 1.4.8 sends
# no hookEventName (nor cwd) in the camelCase JSON on stdin. The server
# translates the payload (?provider=antigravity&event=…), so this script stays
# thin:
#
#   PreInvocation  the card policy, printed as agy's injectSteps. agy calls this
#                  before every model call; the server answers only the first
#                  of a user turn and 204 after, so nothing is printed then
#   PreToolUse     the tool is reported; write_file and edit_file also wait for
#                  the edit check, whose refusal is printed as
#                  {"decision":"deny","reason":…}; anything else is "allow",
#                  which hands the call on to agy's own policy and other hooks
#   PostToolUse, Stop
#                  reported, nothing printed but an empty answer
#
# Reports go out in the background with a one-second cap: agy hooks are
# synchronous, so nothing here may hold a tool call. App not running, or any
# failure: no policy, and the edit goes ahead. The one exception is a short
# "launch Ideafy" note on a turn's first call, only in a folder that is a
# registered project and not a Work project.
#
# A CLI the Ideafy app started itself (IDEAFY_APP_RUN=1) carries its policy in
# its prompt and is already known to the board: it gets the branch check only.

# shellcheck source=ideafy-port.sh
. "$(dirname "$0")/ideafy-port.sh"

body=$(cat)
APP_RUN="${IDEAFY_APP_RUN:-0}"

# A string field of the event. A quote inside the prompt or a file's content
# arrives escaped (\"), so it never matches the bare "name" this looks for.
field() {
  printf '%s' "$body" \
    | grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" \
    | head -n 1 \
    | sed 's/^.*:[[:space:]]*"\(.*\)"$/\1/'
}

event=$(printf %s "${1:-}" | tr -cd 'A-Za-z')
[ -n "$event" ] || event=$(field hookEventName)

# The session's folder: the first workspace path (agy sends no cwd; this
# script runs in the plugin's folder).
workspace=$(printf '%s' "$body" \
  | grep -o '"workspacePaths"[[:space:]]*:[[:space:]]*\[[[:space:]]*"[^"]*"' \
  | head -n 1 \
  | sed 's/^.*"\([^"]*\)"$/\1/')
[ -n "$workspace" ] || workspace=$PWD

# The card a terminal was opened from, when Ideafy opened it.
card=$(printf %s "${IDEAFY_CARD_ID:-}" | tr -cd 'A-Za-z0-9_-')

# The agy process, so a closed terminal frees its card at once: the first
# ancestor that is not a shell, at most 3 levels above this script's parent.
agy_pid() {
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
activity_query="provider=antigravity&event=${event}&card=${card}&pid=$(agy_pid)"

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
  dir_esc=$(printf %s "$workspace" | sed "s/'/''/g")
  mode=$(sqlite3 "$DB" \
    "SELECT 'mode=' || COALESCE(mode, '') FROM projects WHERE folder_path = '${dir_esc}' OR substr('${dir_esc}', 1, length(folder_path) + 1) = folder_path || '/' ORDER BY length(folder_path) DESC LIMIT 1;" \
    2>/dev/null) || return 1
  [ -n "$mode" ] && [ "$mode" != "mode=work" ]
}

first_invocation() {
  printf '%s' "$body" | grep -q '"invocationNum"[[:space:]]*:[[:space:]]*0[^0-9]'
}

case "$event" in
  PreInvocation)
    [ "$APP_RUN" = "1" ] && { printf '{}\n'; exit 0; }
    rc=0
    policy=$(printf '%s' "$body" | ideafy_post "/api/hook-context?provider=antigravity&event=${event}&card_hint=${card}") || rc=$?
    if [ "$rc" -eq 0 ] && [ -n "$policy" ]; then
      printf '%s\n' "$policy"
    elif [ "$rc" -eq 1 ] && first_invocation && tracked_and_not_work; then
      # No port answered. rc 2 is a server that is up but slow: say nothing.
      printf '%s\n' '{"injectSteps":[{"systemMessage":{"systemMessage":"The Ideafy app is not running, so card tracking and the edit check are off for this session. This folder is an Ideafy project: ask the user once whether to launch Ideafy (open -b com.ozangencer.ideafy). Do not ask again on later turns."}}]}'
    else
      printf '{}\n'
    fi
    # After the policy, so the server sees the session's first turn there first.
    report_in_background
    ;;

  PreToolUse)
    report_in_background
    case "$(field name)" in
      write_file|edit_file)
        denial=$(printf '%s' "$body" | ideafy_post "/api/pre-edit-check?provider=antigravity&event=${event}&folderCheck=1&appRun=${APP_RUN}") || :
        if [ -n "$denial" ]; then
          printf '%s\n' "$denial"
          exit 0
        fi
        ;;
    esac
    printf '{"decision":"allow"}\n'
    ;;

  *)
    report_in_background
    printf '{}\n'
    ;;
esac

exit 0
