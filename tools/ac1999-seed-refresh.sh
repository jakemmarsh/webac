#!/usr/bin/env bash
# ac1999-seed-refresh.sh — refresh the AC1999 server seed in the live 1999 world set's pointer, in one command
# (BUG.ac1999-seed-stale; the seed itself: BUG.ac1999-slow-login-ddd-push, docs/ac1999-support.md).
#
#   bash tools/ac1999-seed-refresh.sh --capture <ac1999-push-capture.json> [--upload | --upload-worker <url>] [options]
#   bash tools/ac1999-seed-refresh.sh --server-dats <dir with the server's patched portal.dat + cell.dat> […]
#   bash tools/ac1999-seed-refresh.sh --dat-root <dir with the AC1999 project's era folders> […]
#
# Steps: pull → build → check → compare → stage → upload.
#   pull     fetch the AC1999 server project (reference/ac1999's origin, or a clone in $TMPDIR) and read the
#            iteration it ships: 10000 + its newest DatInspector/patching/migrations/release number.
#   build    the seed, from one source:
#              --capture      a real push a browser stored (`npx tsx tools/ac1999-dat-seed.ts snippet`, pasted into
#                             DevTools at character select on playwebac.com, AC1999 world, fresh profile). A profile
#                             that got the live seed stores only the rest; the live seed is merged under it.
#              --server-dats  the server's own patched DATs (dat_patch.py's output, or a retail client it synced).
#              --dat-root     runs upstream's `dat_patch.py build` in a temporary worktree of origin/main, with
#                             config.json root = this dir (it needs the pristine release DATs AND every reference era
#                             its migrations REQUIRE: 000229, 000822, dm, fireinthesky, …), then builds from the
#                             output and verifies the seed against the manifests that build wrote.
#   check    the seed's iterations must equal upstream's (--allow-behind skips: e.g. the server hasn't deployed yet).
#   compare  against the live seed (`ac1999-dat-seed.ts compare`); identical = nothing to do, stop.
#   stage    publish-dats-r2.ts --seed-only <live pointer> into dat-sets/stream-stage/seed/<set> (gitignored).
#   upload   only with --upload or --upload-worker; otherwise it stops and prints the command.
#            --upload: straight to R2 with wrangler@4 and its OAuth login (`npx wrangler@4 login`; checked with
#              whoami before anything else runs), no Worker and no key (tools/lib/r2-direct-upload.mjs): the seed
#              object must 404 through the CDN (never overwritten), is put, read back byte-identical through the
#              CDN, and only then the pointer is put and read back.
#            --upload-worker <url> (or $UPLOAD_WORKER_URL with --upload-worker -): through the short-lived
#              tools/r2-uploader Worker (its README) with UPLOAD_KEY (env, else the macOS keychain:
#              tools/lib/upload-key.ts); for large sets. Deploy it with
#                npx wrangler@3 deploy --var ALLOWED_SETS:ac1999-
#                security find-generic-password -s webac-upload-key -a webac -w | npx wrangler@3 secret put UPLOAD_KEY
#   after    a successful upload empties tools/monitor/ac1999-seed-ack (commit that) and prints the monitor's line.
#            AC1999_SEED_KEEP_ACK=1 (the unattended autosync, tools/ac1999-seed-autosync.ts) leaves the file alone:
#            the monitor reads it only while the seed is behind at exactly that level, so a level that is live
#            needs no clearing, and an unattended run never dirties the checkout it runs from.
#
# Options: --pristine <dir> (default dat-sets/ac1999-retail here, else the main checkout's), --manifests <dir>
# (verify against the server's manifests too), --upstream <git dir> (default reference/ac1999), --allow-behind.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; repo="$(cd "$here/.." && pwd)"
main_repo="$(dirname "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)")"
POINTER_URL="https://dats.playwebac.com/v1/sets/ac1999-retail-world-p102-c67.json"
capture="" server_dats="" dat_root="" pristine="" manifests="" upstream="" allow_behind=0 upload="" worker=""
while [ $# -gt 0 ]; do
  case "$1" in
    --capture) capture="$2"; shift 2 ;;
    --server-dats) server_dats="$2"; shift 2 ;;
    --dat-root) dat_root="$2"; shift 2 ;;
    --pristine) pristine="$2"; shift 2 ;;
    --manifests) manifests="$2"; shift 2 ;;
    --upstream) upstream="$2"; shift 2 ;;
    --upload)
      case "${2:-}" in http*) echo "--upload takes no URL now (direct wrangler upload); a Worker: --upload-worker $2" >&2; exit 2 ;; esac
      upload=direct; shift ;;
    --upload-worker) upload=worker; worker="${2:-}"; [ "$worker" = - ] && worker="${UPLOAD_WORKER_URL:-}"; shift $(( $# > 1 ? 2 : 1 ))
      [ -n "$worker" ] || { echo "--upload-worker needs a URL (or - with \$UPLOAD_WORKER_URL set)" >&2; exit 2; } ;;
    --allow-behind) allow_behind=1; shift ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
sources=0; for s in "$capture" "$server_dats" "$dat_root"; do [ -n "$s" ] && sources=$((sources + 1)); done
[ "$sources" = 1 ] || { echo "give exactly one of --capture, --server-dats, --dat-root (see --help)" >&2; exit 2; }
if [ -z "$pristine" ]; then
  pristine="$repo/dat-sets/ac1999-retail"; [ -f "$pristine/portal.dat" ] || pristine="$main_repo/dat-sets/ac1999-retail"
fi
[ -f "$pristine/portal.dat" ] && [ -f "$pristine/cell.dat" ] || { echo "no pristine 1999 DATs at $pristine (--pristine)" >&2; exit 2; }
if [ "$upload" = direct ]; then
  # Before any long step: the direct upload needs wrangler's OAuth login.
  node "$repo/tools/lib/r2-direct-upload.mjs" --whoami || { echo "STOP: log in first (npx wrangler@4 login), then rerun" >&2; exit 1; }
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/acjs-ac1999-seed.XXXXXX")"
wt=""
cleanup() { [ -n "$wt" ] && git -C "$upstream" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$work"; }
trap cleanup EXIT
seedtool() { (cd "$repo" && npx tsx tools/ac1999-dat-seed.ts "$@" --pristine "$pristine"); }

echo "== pull"
if [ -z "$upstream" ]; then
  upstream="$repo/reference/ac1999"; [ -d "$upstream/.git" ] || [ -f "$upstream/.git" ] || upstream="$main_repo/reference/ac1999"
fi
if ! git -C "$upstream" rev-parse --git-dir >/dev/null 2>&1; then
  upstream="${TMPDIR:-/tmp}/acjs-ac1999-upstream"
  [ -d "$upstream/.git" ] || git clone -q --filter=blob:none https://gitlab.com/adamplumb/ac1999.git "$upstream"
fi
# Fetch only: the checkout's own HEAD (a local server may run from it) is left alone.
git -C "$upstream" fetch -q origin main
mig="$(git -C "$upstream" ls-tree --name-only origin/main DatInspector/patching/migrations/release/ | sed 's#.*/##' | grep -E '^[0-9]{4}-' | sort | tail -1)"
[ -n "$mig" ] || { echo "no migrations on $upstream origin/main" >&2; exit 2; }
want=$((10000 + 10#${mig:0:4}))
echo "upstream $(git -C "$upstream" log -1 --format='%h %ad %s' --date=short origin/main)"
echo "upstream ships $want ($mig)"

echo "== live seed"
curl -fsS "$POINTER_URL?cb=$(date +%s)" > "$work/pointer.json"
set_name="$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(p.set)' "$work/pointer.json")"
live_key="$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=(p.serverSeeds||{}).ac1999;console.log(s?s.key+" "+s.iterations.portal+" "+s.iterations.cell:"")' "$work/pointer.json")"
live_args=()
if [ -n "$live_key" ]; then
  read -r key lp lc <<<"$live_key"
  curl -fsS "https://dats.playwebac.com/$key" | gunzip > "$work/live-seed.acss"
  echo "live seed ${key#v1/o/}: $lp / $lc"
  live_args=(--seed "$work/live-seed.acss")
else
  echo "live pointer lists no ac1999 seed"
fi

echo "== build"
out="$repo/dat-sets/ac1999-seeds/seed-p$want-c$want.acss"
if [ -n "$capture" ]; then
  seedtool build --capture "$(cd "$(dirname "$capture")" && pwd)/$(basename "$capture")" ${live_args[@]+"${live_args[@]}"} --out "$work/new.acss"
elif [ -n "$server_dats" ]; then
  seedtool build --server-dats "$(cd "$server_dats" && pwd)" --out "$work/new.acss"
else
  wt="$work/upstream-wt"
  git -C "$upstream" worktree add -q --detach "$wt" origin/main
  printf '{ "root": "%s" }\n' "$(cd "$dat_root" && pwd)" > "$wt/config.json"
  (cd "$wt" && python3 DatInspector/patching/dat_patch.py build --out "$work/patched")
  seedtool build --server-dats "$work/patched" --out "$work/new.acss"
  [ -z "$manifests" ] && { mkdir -p "$work/manifests"; cp "$work/patched/"*.manifest "$work/manifests/"; manifests="$work/manifests"; }
fi
read -r np nc <<<"$(cd "$repo" && npx tsx tools/ac1999-dat-seed.ts show "$work/new.acss" | sed -nE 's/.*→ server ([0-9]+) \/ ([0-9]+).*/\1 \2/p')"
echo "new seed: $np / $nc"

echo "== check"
if [ "$np" -ne "$want" ] || [ "$nc" -ne "$want" ]; then
  if [ "$allow_behind" = 1 ]; then echo "new seed $np / $nc is not upstream's $want: going on (--allow-behind)"
  else echo "STOP: the new seed is $np / $nc, upstream ships $want. A capture taken before the server deployed $mig? (--allow-behind to stage it anyway)" >&2; exit 1; fi
fi
if [ -n "${lp:-}" ] && { [ "$np" -lt "$lp" ] || [ "$nc" -lt "$lc" ]; }; then
  echo "STOP: the new seed $np / $nc is older than the live one ($lp / $lc)" >&2; exit 1
fi
if [ -n "$manifests" ]; then seedtool verify "$work/new.acss" --server-manifests "$(cd "$manifests" && pwd)"; fi

echo "== compare (live → new)"
if [ -f "$work/live-seed.acss" ] && seedtool compare "$work/live-seed.acss" "$work/new.acss"; then
  echo "the live seed is already this one: nothing to do"; exit 0
fi
mkdir -p "$(dirname "$out")"; cp "$work/new.acss" "$out"; echo "seed file: $out"

echo "== stage"
stage="$repo/dat-sets/stream-stage/seed/$set_name"
rm -rf "$stage"
(cd "$repo" && npx tsx tools/publish-dats-r2.ts --seed-only "$POINTER_URL" --server-seed "ac1999=$out" --stage "$stage")
echo "staged: $stage"

echo "== upload"
direct_cmd="bash tools/ac1999-seed-refresh.sh … --upload   (or: node tools/lib/r2-direct-upload.mjs $stage)"
case "$upload" in
  direct) node "$repo/tools/lib/r2-direct-upload.mjs" "$stage" ;;
  worker)
    if ! (cd "$repo" && npx tsx tools/upload-stream-set-r2.ts --check-key); then
      echo "STOPPED before the upload: no key. Then: npx tsx tools/upload-stream-set-r2.ts $worker $stage, or $direct_cmd"; exit 0
    fi
    (cd "$repo" && npx tsx tools/upload-stream-set-r2.ts "$worker" "$stage") ;;
  *) echo "STOPPED before the upload: no --upload. Then: $direct_cmd"; exit 0 ;;
esac
# The level the monitor was told to wait for is live now: clear the acknowledgement (an empty file).
if [ "${AC1999_SEED_KEEP_ACK:-}" = 1 ]; then echo "tools/monitor/ac1999-seed-ack left as it is (AC1999_SEED_KEEP_ACK=1)"
else
  : > "$repo/tools/monitor/ac1999-seed-ack"
  echo "cleared tools/monitor/ac1999-seed-ack (commit it)"
fi
echo "== after"
node "$repo/tools/lib/ac1999-seed-freshness.mjs" || true
