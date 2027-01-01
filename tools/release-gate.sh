#!/usr/bin/env bash
# Gate one sha in this worktree: ci-local, then the fast live gate. Read the PASS lines it prints,
# never its exit code.   bash tools/release-gate.sh <sha> <log dir>
[ $# -ge 2 ] || { echo "usage: bash tools/release-gate.sh <sha> <log dir>"; exit 2; }
L=$2
cd "$(git rev-parse --show-toplevel)" && git checkout -q --detach "$1" || exit 1
H=$(git rev-parse --short=12 HEAD)
export ACJS_TEST_WORKERS=${ACJS_TEST_WORKERS:-3}
export ACJS_DAT_SETS_DIR=${ACJS_DAT_SETS_DIR:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/dat-sets}
bash tools/ci-local.sh > "$L/ci-$H.log" 2>&1
grep -a '\[ci-local\]' "$L/ci-$H.log" | tail -2
grep -aq '\[ci-local\] PASS' "$L/ci-$H.log" || exit 1
bash tools/live-gate.sh --fast --no-gpu > "$L/live-$H.log" 2>&1
grep -a '\[live-gate\]' "$L/live-$H.log" | tail -4
