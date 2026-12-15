#!/usr/bin/env bash
# Sourced by the Ideafy hooks: where the app is, and a POST that proves this
# hook knows the app's launch secret and believes only an app that proves it
# back (IDE-989).
#
# Port: IDEAFY_PORT alone when it is set (a verify-server copy, a port picked
# by hand), else the port the app wrote to <userData>/app-port (IDE-495).
# There is no 3030 fallback: whatever else listens there is not Ideafy.
#
# Secret: <userData>/api-secret, written by the app on every launch and removed
# on quit. No file means the app is closed and no port is tried. The secret
# never leaves the hook: it sends a fresh nonce and sha256(secret, "hook",
# nonce), and the app answers with sha256(secret, "server", nonce) in
# x-ideafy-server-proof. printf is a builtin, so the secret is never in argv.

IDEAFY_DATA_DIR="${IDEAFY_USER_DATA:-$HOME/Library/Application Support/ideafy}"

ideafy_ports() {
  if [ -n "${IDEAFY_PORT:-}" ]; then
    printf '%s\n' "$IDEAFY_PORT"
    return 0
  fi
  local file_port
  file_port=$(head -n 1 "$IDEAFY_DATA_DIR/app-port" 2>/dev/null | tr -cd 0-9) || true
  if [ -n "$file_port" ]; then
    printf '%s\n' "$file_port"
  fi
}

# This launch's secret, or nothing when the app is closed.
ideafy_secret() {
  head -n 1 "$IDEAFY_DATA_DIR/api-secret" 2>/dev/null | tr -d '\r\n' || true
}

# sha256(secret \n label \n nonce) in hex.
ideafy_tag() {
  printf '%s\n%s\n%s' "$1" "$2" "$3" | shasum -a 256 | cut -c1-64
}

# ideafy_post <path?query>: POSTs stdin to the app and prints the answer when
# the app proved itself. Returns 1 when the app is closed, did not answer or
# did not prove itself, 2 when it took the connection but was too slow.
#
# Every request is capped (IDEAFY_HOOK_MAX_TIME, default 3s) so a busy server
# never runs a hook into Claude Code's own 5s timeout, which throws the output
# away and prints a red "hook timed out" line on every prompt.
ideafy_post() {
  local body port rc secret nonce headers answer want
  local max_time="${IDEAFY_HOOK_MAX_TIME:-3}"
  body=$(cat)
  secret=$(ideafy_secret)
  [ -n "$secret" ] || return 1
  for port in $(ideafy_ports); do
    nonce=$(od -An -N16 -tx1 /dev/urandom | tr -cd 0-9a-f)
    want=$(ideafy_tag "$secret" server "$nonce")
    headers=$(mktemp) || return 1
    rc=0
    answer=$(printf '%s' "$body" | curl -sf -X POST -D "$headers" \
        --connect-timeout 1 --max-time "$max_time" \
        -H "Content-Type: application/json" \
        -H "x-ideafy-hook-proof: ${nonce}.$(ideafy_tag "$secret" hook "$nonce")" \
        --data-binary @- \
        "http://127.0.0.1:${port}$1" 2>/dev/null) || rc=$?
    if [ "$rc" -eq 0 ] && tr -d '\r' < "$headers" | grep -qix "x-ideafy-server-proof: ${want}"; then
      rm -f "$headers"
      printf '%s' "$answer"
      return 0
    fi
    rm -f "$headers"
    [ "$rc" -eq 28 ] && return 2
  done
  return 1
}
