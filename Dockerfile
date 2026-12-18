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

# Build the app
RUN yarn build

# Optional PostHog source-map upload (error-tracking stack traces). Runs only when the
# posthog_cli_token + posthog_cli_env_id build secrets are non-empty; silently skipped
# otherwise. posthog_cli_host is optional (defaults to PostHog cloud). Secrets are
# mounted, never stored in a layer. .map files are always removed afterwards so they
# are never shipped in the image.
RUN --mount=type=secret,id=posthog_cli_token \
	--mount=type=secret,id=posthog_cli_env_id \
	--mount=type=secret,id=posthog_cli_host \
	set -e; \
	T="$(cat /run/secrets/posthog_cli_token 2>/dev/null || true)"; \
	E="$(cat /run/secrets/posthog_cli_env_id 2>/dev/null || true)"; \
	H="$(cat /run/secrets/posthog_cli_host 2>/dev/null || true)"; \
	if [ -n "$T" ] && [ -n "$E" ]; then \
		export POSTHOG_CLI_TOKEN="$T" POSTHOG_CLI_ENV_ID="$E"; \
		[ -n "$H" ] && export POSTHOG_CLI_HOST="$H"; \
		npx --yes @posthog/cli@latest sourcemap inject --directory frontend/dist \
		&& npx --yes @posthog/cli@latest sourcemap upload --directory frontend/dist \
		|| echo "WARNING: PostHog source map upload failed (non-fatal)"; \
	fi; \
	find frontend/dist -name '*.map' -type f -delete

RUN mkdir -p /app/data /app/ingest && chown -R node:node /app/data /app/ingest /app/demo-assets-checkout

USER node

# Default command (adjust as needed)
CMD ["yarn", "start"]

EXPOSE 3010/tcp