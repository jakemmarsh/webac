#!/usr/bin/env bash
# curl the production bridge from a shell, with the tool key (SEC.bridge-own-sites-enforce-ready).
#
#   bash tools/bridge-curl.sh /servers                 # the world list (JSON on stdout)
#   bash tools/bridge-curl.sh /healthz
#   bash tools/bridge-curl.sh /servers -o /dev/null -w '%{http_code}\n'    # further curl arguments
#   bash tools/bridge-curl.sh --no-key /servers        # what an outsider's script gets (403 under enforce)
#
# A shell has no Origin header, which the bridge refuses once BRIDGE_REQUIRE_ORIGIN=enforce
# (docs/aws-hosting.md, "Only our own sites use the bridge"). This sends the tool key instead:
# WEBAC_TOOL_KEY, else the first line of WEBAC_TOOL_KEY_FILE / ~/.webac/tool-key when only its owner
# can read it (the same rule as tools/lib/tool-key.mjs). No key: the request goes without one.
#
# The key is handed to curl on stdin (-K -), so it is never in a process list, and this script never
# prints, logs or writes it. It goes only to bridge.playwebac.com or a loopback host: BRIDGE_HTTP
# (default https://bridge.playwebac.com) naming any other host sends no key.
set -euo pipefail

use_key=1
if [ "${1:-}" = "--no-key" ]; then use_key=0; shift; fi
path="${1:-}"
case "$path" in
  /*) shift ;;
  *) echo "usage: bridge-curl.sh [--no-key] /<path> [curl arguments]" >&2; exit 2 ;;
esac
base="${BRIDGE_HTTP:-https://bridge.playwebac.com}"
base="${base%/}"

# The host between "//" and the next "/", ":" (port) kept off; an IPv6 literal keeps its brackets.
host="${base#*://}"; host="${host%%/*}"
case "$host" in
  \[*\]*) host="${host%%\]*}]" ;;
  *) host="${host%%:*}" ;;
esac
host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
case "$host" in
  bridge.playwebac.com|localhost|127.0.0.1|\[::1\]) own=1 ;;
  *) own=0 ;;
esac

key=""
if [ "$use_key" = 1 ] && [ "$own" = 1 ]; then
  key="${WEBAC_TOOL_KEY:-}"
  if [ -z "$key" ]; then
    file="${WEBAC_TOOL_KEY_FILE:-${HOME:+$HOME/.webac/tool-key}}"
    if [ -n "$file" ] && [ -f "$file" ]; then
      # Owner-only (no group / other bits), as ssh asks of a key file. stat: GNU first, then BSD.
      mode="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file" 2>/dev/null || echo 777)"
      case "$mode" in
        *00) IFS= read -r key < "$file" || true ;;
        *) echo "bridge-curl: ignoring $file: it must be a plain file only you can read (chmod 600)" >&2 ;;
      esac
    fi
  fi
  # Trim; a key is one token (letters, digits, - _ . + / =), so nothing can break out of the config line.
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  case "$key" in *[!A-Za-z0-9._+/=-]*) echo "bridge-curl: the tool key has characters a key never has; sending none" >&2; key="" ;; esac
fi

if [ -n "$key" ]; then
  printf 'header = "x-webac-tool-key: %s"\n' "$key" | curl -sS -m "${BRIDGE_CURL_TIMEOUT:-15}" -K - "$@" "$base$path"
else
  curl -sS -m "${BRIDGE_CURL_TIMEOUT:-15}" "$@" "$base$path"
fi
