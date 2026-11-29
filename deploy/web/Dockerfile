# Static web client (docs/release-plan.md Phase 1). Build from the repo root:
#   docker build -f deploy/web/Dockerfile -t acjs-web .
# Runtime env (written to /config.json at start, read by config/RuntimeConfig.ts):
#   ACJS_BRIDGE_URL  wss:// URL of the WS→UDP bridge   (required in production)
#   ACJS_ASSET_BASE  base URL of the hosted DATs        ('' = same origin)
#   ACJS_ENV         dreamweave | dreamweave-stage: the DreamWeave edition (deploy/web/env/<name>.json); unset = the image's own edition
#   PORT             listen port (default 8080; the AWS deploy agent sets 8080)
# The official images through AWS's public mirror: Docker Hub's anonymous pull limit (429)
# failed Railway builds twice on 2026-10-09, leaving playwebac.com on the old build.
# The build stage runs on the builder's own platform (its output is platform-free JS and
# static files), so CI's x86 runner builds the arm64 image without emulating the build.
# DreamWeave fork: EDITION (webac | dreamweave) is baked into the bundle (VITE_ACJS_EDITION) and the image; SITE picks the
# static pages served beside the client (webac = deploy/web/site/, dreamweave = deploy/web/site-dreamweave/, a robots.txt only).
# The DreamWeave image: --build-arg EDITION=dreamweave --build-arg SITE=dreamweave (the build fails if they disagree).
ARG EDITION=webac
ARG SITE=webac
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig*.json vite.config.ts ./
COPY packages ./packages
COPY services ./services
# vite.config.ts imports its dev-server DAT HEAD plugin; the config must resolve to build.
COPY tools/lib/vite-head-from-stat.ts ./tools/lib/vite-head-from-stat.ts
# DreamWeave fork: vite.config.ts also imports these two (F1).
COPY tools/lib/vite-no-reload.ts ./tools/lib/vite-no-reload.ts
COPY tools/lib/edition-html.mjs ./tools/lib/edition-html.mjs
# --ignore-scripts: the web build needs no native modules (better-sqlite3 is
# for tools/tests only).
RUN npm ci --ignore-scripts --no-audit --no-fund
# The vite build peaks near 2.7 GB. On a 2 GB host (with swap) Node's default heap
# limit, sized from physical memory, aborts it (exit 134); give it room explicitly.
ENV NODE_OPTIONS=--max-old-space-size=3584
# Update notifier build id: tools/build-push-images.sh
# passes the first 12 characters of the image's source commit as ACJS_BUILD_ID, for CI and
# tools/deploy-aws.sh deploys alike. Unset → a timestamped local build id.
ARG ACJS_BUILD_ID
ARG EDITION
RUN ACJS_BUILD_ID="$ACJS_BUILD_ID" VITE_ACJS_EDITION="$EDITION" npx vite build

# Static site files outside the bundle: webAC's (the link-preview image, the pages) or DreamWeave's (robots.txt only).
FROM scratch AS site-webac
COPY deploy/web/site/ /
FROM scratch AS site-dreamweave
COPY deploy/web/site-dreamweave/ /
FROM site-${SITE} AS site

FROM public.ecr.aws/docker/library/caddy:2-alpine
COPY deploy/web/Caddyfile /etc/caddy/Caddyfile
COPY deploy/web/entrypoint.sh /usr/local/bin/acjs-entrypoint
# DreamWeave fork: the env files, selected with ACJS_ENV=dreamweave or dreamweave-stage (entrypoint.sh).
COPY deploy/web/env/ /etc/acjs/env/
COPY --from=build /app/dist/web /srv
COPY --from=site / /srv/
RUN chmod +x /usr/local/bin/acjs-entrypoint
# The edition this image was built for, which entrypoint.sh refuses to disagree with (an upstream CSP and
# config on a DreamWeave bundle, or the reverse, would be silently wrong).
ARG EDITION
ARG SITE
RUN test "$EDITION" = "$SITE" || { echo "EDITION=$EDITION and SITE=$SITE must match" >&2; exit 1; }; \
    case "$EDITION" in webac|dreamweave) ;; *) echo "EDITION must be webac or dreamweave" >&2; exit 1 ;; esac; \
    mkdir -p /etc/acjs && printf '%s' "$EDITION" > /etc/acjs/edition
ENTRYPOINT ["/usr/local/bin/acjs-entrypoint"]
