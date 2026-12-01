#!/bin/zsh
# hitch-ab-matrix — cross-build A/B with tools/hitch-probe.ts --run (docs/perf-pass-2026-11-15.md):
# the base build's Vite and the branch's Vite, same account / bridge / production streaming set,
# real GPU, --pin-adapt, base and fix INTERLEAVED per round, for each route and throttle. One
# browser at a time (sequential). Compare afterwards with tools/hitch-ab.ts A=…-base-* B=…-fix-*.
#
# Usage: BASE_URL=http://localhost:3132/ FIX_URL=http://localhost:3131/ BRIDGE=ws://localhost:9131 \
#          ACCOUNT=perfacjs ROUNDS=3 THROTTLES='10 6' ROUTES='academy holtburg' TAG=myfix \
#          zsh tools/hitch-ab-matrix.sh
set -u
cd "$(dirname "$0")/.."
: "${BASE_URL:?base build URL}" "${FIX_URL:?branch build URL}"
BRIDGE=${BRIDGE:-ws://localhost:9090}
ACCOUNT=${ACCOUNT:-perfacjs}  # the perf tools' own account (PERF_ACCOUNT in tools/lib/account-lock.ts)
ROUNDS=${ROUNDS:-3}
THROTTLES=${THROTTLES:-10}
ROUTES=${ROUTES:-academy holtburg}
TAG=${TAG:-ab}
DATSET=${DATSET:-https://dats.playwebac.com/v1/sets/eol-p2072-c982-h497-l994.json}
q="?ace&bridge=${BRIDGE}&account=${ACCOUNT}&password=${ACCOUNT}&datSet=${DATSET}"

# One matrix cell: hitch-probe filtered to its result and error lines, keeping the account lock's and
# setup check's one-line messages. The tool's own exit status is written to a file from inside the
# pipeline (shell-agnostic: no pipestatus / PIPESTATUS), and a lock or setup exit (75 held account,
# 78 account not Developer/Admin, 73 lock directory, 64 bad AC_ACCOUNT_WAIT) stops the whole matrix:
# every later cell would fail the same way.
rcfile=$(mktemp)
trap 'rm -f "$rcfile"' EXIT
cell() {
  local url=$1; shift
  { AC_URL="$url" npx tsx tools/hitch-probe.ts "$@"; echo $? >"$rcfile"; } 2>&1 \
    | grep -E "^wrote|Error|^account-lock:|^account-setup:"
  local rc
  rc=$(cat "$rcfile")
  if [[ $rc == 75 || $rc == 78 || $rc == 73 || $rc == 64 ]]; then
    echo "== stopping the matrix: hitch-probe exited $rc (account lock or setup, see the line above)" >&2
    exit "$rc"
  fi
}

for th in ${=THROTTLES}; do
  for route in ${=ROUTES}; do
    for i in $(seq 1 $ROUNDS); do
      for side in base fix; do
        if [[ $side == base ]]; then url="${BASE_URL}${q}"; else url="${FIX_URL}${q}"; fi
        echo "== ${TAG} ${route} ${th}x round ${i} ${side}"
        if [[ $route == academy ]]; then
          cell "$url" --gpu --pin-adapt --throttle "$th" --stops academy \
            --start '@teleloc 0x8602023A [60 -20 0.005] 1 0 0 0' --run 35 --steady 25 --yaw 0 \
            --tag "${TAG}-${route}${th}-${side}-${i}"
        else
          cell "$url" --gpu --pin-adapt --throttle "$th" --stops Holtburg \
            --run 60 --steady 20 --yaw 90 \
            --tag "${TAG}-${route}${th}-${side}-${i}"
        fi
      done
    done
  done
done
