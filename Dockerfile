# syntax=docker/dockerfile:1
# ---------- Build Stage ----------
FROM node:26-slim AS builder

# Set production environment
ENV NODE_ENV=production
ENV DATA_DIR=/app/data

# Set working directory
WORKDIR /app

# Node 25+ no longer bundles Corepack; the packageManager field pins Yarn.
# Keep the Corepack cache readable by the runtime node user.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN npm install --global corepack@0.36.0 && corepack enable

# Copy the entire repo
COPY . .

# Install all dependencies (incl. devDeps)
RUN yarn install --frozen-lockfile

# Canonical type manifests live in tojemoc/sofie assets/ (not this repo).
# fetch-sofie-megarepo-assets.sh pins an immutable commit SHA and verifies SHA-256s.
# The GFX editor is committed in gfx-editor/; bundling the pinned demo-assets
# template payload lets the backend serve it against real templates same-origin.
#
# ffmpeg (ffprobe) stays in the image: media picker / Source length / VO-VT timing
# spawn `ffprobe`. Without it, probes fail silently and On air is never seeded from clip length.
RUN --mount=type=secret,id=demo_assets_token \
	apt-get update && apt-get install -y --no-install-recommends curl ca-certificates ffmpeg git \
	&& bash scripts/fetch-sofie-megarepo-assets.sh /app/.sofie-assets \
	&& DEMO_ASSETS_TOKEN="$(cat /run/secrets/demo_assets_token 2>/dev/null || true)" \
		bash scripts/fetch-sofie-demo-assets-templates.sh /app/demo-assets-checkout \
	&& apt-get purge -y curl git \
	&& apt-get autoremove -y \
	&& rm -rf /var/lib/apt/lists/* \
	&& command -v ffprobe >/dev/null
ENV SOFIE_MEGAREPO_ASSETS=/app/.sofie-assets
ENV DEMO_ASSETS_ROOT=/app/demo-assets-checkout

# Build the app, plus the optional PostHog source-map upload (readable error-tracking
# stack traces), with hog — the PostHog CLI (posthog-cli is deprecated), pinned and installed with
# --ignore-scripts (its binary ships as a platform optionalDependency, no install
# scripts needed). Runs only when the
# posthog_sourcemap_api_key (personal API key, scope error_tracking:write) and
# posthog_project_id build secrets are non-empty; skipped otherwise. Secrets are
# mounted, never stored in a layer. An upload failure never fails the build. Build,
# upload and .map removal share one RUN, so no image layer ever contains the maps.
ARG RELEASE_VERSION=unknown
# Changes per CI rerun, so a failed upload is retried instead of served from layer cache.
ARG UPLOAD_ATTEMPT=0
RUN --mount=type=secret,id=posthog_sourcemap_api_key \
	--mount=type=secret,id=posthog_project_id \
	K="$(cat /run/secrets/posthog_sourcemap_api_key 2>/dev/null || true)"; \
	P="$(cat /run/secrets/posthog_project_id 2>/dev/null || true)"; \
	if [ -n "$K" ] && [ -n "$P" ]; then export BUILD_SOURCEMAPS=true; fi; \
	yarn build || exit 1; \
	if [ -n "$K" ] && [ -n "$P" ]; then \
		export HOG_PERSONAL_API_KEY="$K" HOG_PROJECT_ID="$P" HOG_HOST="https://eu.posthog.com"; \
		REL="--release-name rundown-editor --release-version $RELEASE_VERSION"; \
		HOG=/tmp/hog/node_modules/.bin/hog; \
		{ npm install --ignore-scripts --no-save --no-audit --no-fund --prefix /tmp/hog hog@1.3.4 \
		&& "$HOG" error-tracking inject frontend/dist $REL \
		&& "$HOG" error-tracking upload frontend/dist --kind js --delete-after $REL; } \
		|| echo "WARNING: PostHog source map upload failed (non-fatal)"; \
		rm -rf /tmp/hog; \
	fi; \
	find frontend/dist -name '*.map' -type f -delete

RUN mkdir -p /app/data /app/ingest && chown -R node:node /app/data /app/ingest /app/demo-assets-checkout

USER node

# Default command (adjust as needed)
CMD ["yarn", "start"]

EXPOSE 3010/tcp