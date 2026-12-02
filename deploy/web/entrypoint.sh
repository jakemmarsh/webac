#!/bin/sh
# Write the runtime config the client reads at boot, derive the Content
# Security Policy from it, then serve.
set -eu
json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
# scheme://host[:port] of a URL ('' if none).
origin_of() { printf '%s' "$1" | sed -n 's#^\([a-z][a-z0-9+.-]*://[^/?#]*\).*#\1#p'; }

# DreamWeave fork: the edition, from up to three sources that must AGREE (a typo or a conflict exits 2: a
# DreamWeave bundle with an upstream CSP and a `wss:` wildcard would be silently wrong):
#   - the image's own edition, baked at build time (/etc/acjs/edition, ARG EDITION in the Dockerfile),
#   - ACJS_ENV=dreamweave|dreamweave-stage|<name>: that file of deploy/web/env (baked at /etc/acjs/env), whose
#     `edition` key (absent = webac) and bridgeUrl / sourceUrl apply (an explicit ACJS_* variable wins for those two),
#   - ACJS_EDITION: an explicit assertion, never an override.
# None set = upstream's behaviour, byte for byte.
ENV_DIR="${ACJS_ENV_DIR:-/etc/acjs/env}"
EDITION_FILE="${ACJS_EDITION_FILE:-/etc/acjs/edition}"
env_str() { sed -n "s/^ *\"$2\": *\"\([^\"]*\)\".*/\1/p" "$1" | head -n 1; }
EDITION=""
note_edition() { # $1 = where it came from, $2 = its value
  case "$2" in webac|dreamweave) ;; *) echo "$1: edition must be exactly webac or dreamweave, got '$2'" >&2; exit 2 ;; esac
  if [ -n "$EDITION" ] && [ "$EDITION" != "$2" ]; then echo "edition conflict: $1 says $2 but another source says $EDITION" >&2; exit 2; fi
  EDITION="$2"
}
[ ! -f "$EDITION_FILE" ] || note_edition "the image ($EDITION_FILE)" "$(tr -d '[:space:]' < "$EDITION_FILE")"
[ -z "${ACJS_EDITION:-}" ] || note_edition "ACJS_EDITION" "$ACJS_EDITION"
if [ -n "${ACJS_ENV:-}" ]; then
  case "$ACJS_ENV" in *[!a-z0-9-]*) echo "ACJS_ENV must be an env file name such as dreamweave-stage" >&2; exit 2 ;; esac
  ENV_FILE="$ENV_DIR/$ACJS_ENV.json"
  [ -f "$ENV_FILE" ] || { echo "ACJS_ENV=$ACJS_ENV: no $ENV_FILE" >&2; exit 2; }
  FILE_EDITION="$(env_str "$ENV_FILE" edition)"
  note_edition "ACJS_ENV=$ACJS_ENV" "${FILE_EDITION:-webac}"
  [ -n "${ACJS_BRIDGE_URL:-}" ] || ACJS_BRIDGE_URL="$(env_str "$ENV_FILE" bridgeUrl)"
  [ -n "${ACJS_SOURCE_URL:-}" ] || ACJS_SOURCE_URL="$(env_str "$ENV_FILE" sourceUrl)"
  [ -n "${ACJS_CHARGEN_CATALOG_URL:-}" ] || ACJS_CHARGEN_CATALOG_URL="$(env_str "$ENV_FILE" chargenCatalogUrl)"
  [ -n "${ACJS_CHARGEN_SET_URL:-}" ] || ACJS_CHARGEN_SET_URL="$(env_str "$ENV_FILE" chargenSetUrl)"
  # The front door is opt-in: `"frontDoor": true` in the env file (ACJS_FRONT_DOOR=1 also turns it on).
  [ -n "${ACJS_FRONT_DOOR:-}" ] || { grep -q '^ *"frontDoor": *true' "$ENV_FILE" && ACJS_FRONT_DOOR=1 || true; }
fi
EDITION="${EDITION:-webac}"
if [ "$EDITION" = "dreamweave" ]; then
  # The DreamWeave edition connects to its relay over TLS and nothing else: no default bridge (ws://localhost) here.
  case "${ACJS_BRIDGE_URL:-}" in wss://*) ;; *) echo "the dreamweave edition needs a wss:// ACJS_BRIDGE_URL (or ACJS_ENV=dreamweave|dreamweave-stage)" >&2; exit 2 ;; esac
fi
BRIDGE_URL="${ACJS_BRIDGE_URL:-ws://localhost:9090}"
ASSET_BASE="${ACJS_ASSET_BASE:-}"
# RELEASE.dat-streaming: the DAT set pointer to stream (docs/dat-streaming.md),
# e.g. https://dats.example.org/v1/sets/eol-p2072-c982-h497-l994.json.
# Empty = the client downloads the whole DATs from ASSET_BASE.
DAT_SET_URL="${ACJS_DAT_SET_URL:-}"
if [ -n "$DAT_SET_URL" ]; then
  DAT_SET_JSON="{\"manifestUrl\":\"$(json_escape "$DAT_SET_URL")\"}"
else
  DAT_SET_JSON="null"
fi
# AGPL-3.0 §13: the public repository, shown as the launcher's source link.
SOURCE_URL="${ACJS_SOURCE_URL:-}"
if [ -n "$SOURCE_URL" ]; then
  SOURCE_JSON="\"$(json_escape "$SOURCE_URL")\""
else
  SOURCE_JSON="null"
fi
# ERA.dm-support: hosts of classic (Dark Majesty) DAT sets, by era id, as a
# JSON object, e.g. {"classic-dereth":"https://dats.example.org/sets/classic-dereth"}
# (docs/dark-majesty-support.md). Only with the server operator's OK; empty =
# players import their own files. The client validates the entries.
ERA_ASSET_BASES="${ACJS_ERA_ASSET_BASES:-}"
# Only a flat {"era-id":"http(s)://…", …} object passes; anything else would
# break config.json (and with it the whole runtime config), so it becomes {}.
ERA_PAIR='"[a-z0-9][a-z0-9-]*":"https?://[^"\\[:space:]]+"'
if printf '%s' "$ERA_ASSET_BASES" | grep -Eq "^\{($ERA_PAIR)(,$ERA_PAIR)*\}$"; then
  ERA_ASSET_BASES_JSON="$ERA_ASSET_BASES"
else
  [ -n "$ERA_ASSET_BASES" ] && echo "ACJS_ERA_ASSET_BASES ignored: expected {\"era-id\":\"https://…\"}" >&2
  ERA_ASSET_BASES_JSON="{}"
fi
# Classic eras' streamed DAT set pointers, by era id, as a flat JSON object,
# e.g. {"classicace-infiltration":"https://dats.example.org/v1/sets/classicace-infiltration-1.9.json"}
# (docs/dat-streaming.md §6.9). An era without one loads its whole DATs.
ERA_DAT_SETS="${ACJS_ERA_DAT_SETS:-}"
if printf '%s' "$ERA_DAT_SETS" | grep -Eq "^\{($ERA_PAIR)(,$ERA_PAIR)*\}$"; then
  ERA_DAT_SETS_JSON="$ERA_DAT_SETS"
else
  [ -n "$ERA_DAT_SETS" ] && echo "ACJS_ERA_DAT_SETS ignored: expected {\"era-id\":\"https://…/v1/sets/<set>.json\"}" >&2
  ERA_DAT_SETS_JSON="{}"
fi
# siteLinks: this image serves deploy/web/site (/about/, /servers/, …) beside
# the client, so the launcher links to those pages.
# DreamWeave fork: the character creator's catalog (an https URL, or a same-origin path), DreamWeave edition only.
CHARGEN_CATALOG_URL="${ACJS_CHARGEN_CATALOG_URL:-}"
# The same two patterns as RuntimeConfig.ts / web-release.mjs (the path one's (?!/) spelled as "a first character
# that is not /"). grep matches per line, so any whitespace (a newline included) is refused before it runs.
chargen_ok() {
  case "$1" in *[[:space:]]*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^"\\;]*)?$' && return 0
  printf '%s\n' "$1" | grep -Eq '^/([^/"\\;][^"\\;]*)?$'
}
if [ -n "$CHARGEN_CATALOG_URL" ] && ! chargen_ok "$CHARGEN_CATALOG_URL"; then
  echo "ACJS_CHARGEN_CATALOG_URL must be an https:// URL (plain host) or a /path" >&2; exit 2
fi
if [ -n "$CHARGEN_CATALOG_URL" ]; then
  CHARGEN_JSON="\"$(json_escape "$CHARGEN_CATALOG_URL")\""
else
  CHARGEN_JSON="null"
fi
# DreamWeave fork: where the front door preview fetches the character-creation set: a same-origin path ending
# /chargen/v1/ (same pattern as RuntimeConfig.ts CHARGEN_SET_PATH). Absent = /chargen/v1/ on the page's own origin.
CHARGEN_SET_URL="${ACJS_CHARGEN_SET_URL:-}"
CHARGEN_SET_JSON=""
if [ -n "$CHARGEN_SET_URL" ]; then
  case "$CHARGEN_SET_URL" in *[[:space:]]*) echo "ACJS_CHARGEN_SET_URL must be a /path ending chargen/v1/" >&2; exit 2 ;; esac
  printf '%s\n' "$CHARGEN_SET_URL" | grep -Eq '^/([^/"\\;][^"\\;]*)?chargen/v1/$|^/chargen/v1/$' \
    || { echo "ACJS_CHARGEN_SET_URL must be a /path ending chargen/v1/" >&2; exit 2; }
  CHARGEN_SET_JSON=",\"chargenSetUrl\":\"$(json_escape "$CHARGEN_SET_URL")\""
fi
FRONT_DOOR_JSON=""
[ "${ACJS_FRONT_DOOR:-}" != "1" ] || FRONT_DOOR_JSON=',"frontDoor":true'
if [ "$EDITION" = "dreamweave" ]; then
  # DreamWeave fork: one world, no automation (features.automation false), no webAC site pages, and no game-data
  # host of any kind: the asset base, DAT sets and era maps are written empty whatever the environment says.
  printf '{"assetBase":"","bridgeUrl":"%s","datSet":null,"sourceUrl":%s,"siteLinks":false,"eraAssetBases":{},"eraDatSets":{},"edition":"dreamweave","features":{"automation":false},"chargenCatalogUrl":%s%s%s}\n' \
    "$(json_escape "$BRIDGE_URL")" "$SOURCE_JSON" "$CHARGEN_JSON" "$FRONT_DOOR_JSON" "$CHARGEN_SET_JSON" > /srv/config.json
else
  printf '{"assetBase":"%s","bridgeUrl":"%s","datSet":%s,"sourceUrl":%s,"siteLinks":true,"eraAssetBases":%s,"eraDatSets":%s}\n' \
    "$(json_escape "$ASSET_BASE")" "$(json_escape "$BRIDGE_URL")" "$DAT_SET_JSON" "$SOURCE_JSON" "$ERA_ASSET_BASES_JSON" "$ERA_DAT_SETS_JSON" > /srv/config.json
fi

# Update notifier: the build this image carries, plus an optional urgent flag
# (ACJS_UPDATE_URGENT=1 makes in-world players see a dialog).
BUILD_ID="$(cat /srv/build-id.txt 2>/dev/null | tr -d '[:space:]')"
URGENT=false; [ "${ACJS_UPDATE_URGENT:-}" = "1" ] && URGENT=true
printf '{"build":"%s","urgent":%s}\n' "$(json_escape "${BUILD_ID:-dev}")" "$URGENT" > /srv/version.json

BRIDGE_ORIGIN="$(origin_of "$BRIDGE_URL")"
# The bridge's HTTP side (server list) lives on the same host as its WebSocket.
BRIDGE_HTTP_ORIGIN="$(printf '%s' "$BRIDGE_ORIGIN" | sed 's#^wss://#https://#; s#^ws://#http://#')"
ASSET_ORIGIN="$(origin_of "$ASSET_BASE")"
DAT_SET_ORIGIN="$(origin_of "$DAT_SET_URL")"
# Each classic set host's origin (the https URLs inside ACJS_ERA_ASSET_BASES).
ERA_ORIGINS="$(printf '%s %s' "$ERA_ASSET_BASES_JSON" "$ERA_DAT_SETS_JSON" | grep -o 'https\{0,1\}://[^"/]*' | sort -u | tr '\n' ' ')"
# wss: stays open so a player can point "Custom…" at a server's own bridge.
CONNECT="'self' wss: $BRIDGE_ORIGIN $BRIDGE_HTTP_ORIGIN $ASSET_ORIGIN $DAT_SET_ORIGIN $ERA_ORIGINS"
if [ "$EDITION" = "dreamweave" ]; then
  # DreamWeave fork: exactly 'self', the relay's wss origin, mega, and the character catalog's origin when it is on
  # another host (tools/lib/web-release.mjs dreamweaveConnect lists the same hosts for the static release;
  # tests/verify-dreamweave-edition.ts pins both).
  CONNECT="'self' $BRIDGE_ORIGIN https://g.api.mega.co.nz https://*.userstorage.mega.co.nz"
  CHARGEN_ORIGIN="$(origin_of "$CHARGEN_CATALOG_URL")"
  [ -z "$CHARGEN_ORIGIN" ] || CONNECT="$CONNECT $CHARGEN_ORIGIN"
fi
# DreamWeave only: the Abilities and Market pages load in a frame from the catalog's origin (the market site, which allows
# framing by this host); no frame-src at all when the catalog is unset or same-origin.
FRAME_SRC=""
[ "$EDITION" != "dreamweave" ] || [ -z "$CHARGEN_ORIGIN" ] || FRAME_SRC="frame-src $CHARGEN_ORIGIN; "
export ACJS_CSP="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; connect-src $CONNECT; ${FRAME_SRC}object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
