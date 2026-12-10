#!/usr/bin/env bash
# ac1999-seed-autosync.sh — launchd entry for tools/ac1999-seed-autosync.ts (docs/ac1999-support.md,
# "The seed refreshes itself"). launchd gives a bare environment; tools/install-ac1999-seed-autosync.sh bakes PATH.
# The tool writes its own log (~/Library/Logs/webac/ac1999-seed-autosync.log); launchd's capture of this
# script's output is beside it (ac1999-seed-autosync.launchd.log).
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/sbin"
cd "$REPO" || exit 1
# caffeinate -i: no idle sleep during the few minutes a refresh takes (a current seed ends in seconds).
exec caffeinate -i node "$REPO/node_modules/tsx/dist/cli.mjs" "$REPO/tools/ac1999-seed-autosync.ts" "$@"
