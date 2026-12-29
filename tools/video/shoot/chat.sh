#!/bin/bash
# Type chat lines (admin @ commands for set-up) into the game's chat box, one per argument.
LD="$(dirname "$0")/ld"
for l in "$@"; do "$LD" fill '#chat-input' "$l" >/dev/null 2>&1; "$LD" key Enter >/dev/null 2>&1; sleep 1.2; done
