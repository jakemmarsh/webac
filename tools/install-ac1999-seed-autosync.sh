#!/usr/bin/env bash
# Install (or remove with --uninstall) the launchd job that runs tools/ac1999-seed-autosync.sh on this Mac
# once a day at 09:40 local time, and once when it is loaded (login, or this install). A run missed while
# the Mac slept fires on the next wake. Most runs are the freshness check alone (two HTTP reads, no
# browser, no login); only a seed behind upstream goes further. docs/ac1999-support.md, "The seed refreshes itself".
# The job runs from THIS checkout (the one this script is run from): use the main checkout, which stays put.
# Log: ~/Library/Logs/webac/ac1999-seed-autosync.log
#   bash tools/install-ac1999-seed-autosync.sh [--uninstall]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LABEL=com.webac.ac1999-seed-autosync
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if [[ "${1:-}" == "--uninstall" ]]; then
  rm -f "$PLIST"; echo "removed $LABEL"; exit 0
fi

# launchd starts jobs with a bare PATH (no nvm/fnm/homebrew), so bake in the
# directories of the node, npx and git this shell resolves right now.
JOB_PATH="/usr/bin:/bin:/usr/sbin:/sbin"
for tool in node npx git; do
  d="$(dirname "$(command -v "$tool" 2>/dev/null || echo /usr/bin/x)")"
  case ":$JOB_PATH:" in *":$d:"*) ;; *) JOB_PATH="$d:$JOB_PATH" ;; esac
done

mkdir -p "$(dirname "$PLIST")" "$HOME/Library/Logs/webac"
cat >"$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$REPO/tools/ac1999-seed-autosync.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$JOB_PATH</string><key>HOME</key><string>$HOME</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>40</integer></dict>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/webac/ac1999-seed-autosync.launchd.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/webac/ac1999-seed-autosync.launchd.log</string>
</dict>
</plist>
PLIST_EOF
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL (at load + daily 09:40) → $PLIST; run now with: launchctl kickstart gui/$(id -u)/$LABEL"
