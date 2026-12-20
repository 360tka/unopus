#!/usr/bin/env bash
# Fetch the immutable sofie-demo-assets template payload for Docker / standalone use.
# The GFX editor itself lives in this repository under gfx-editor/.
#
# Trust model: fetch the exact pinned commit object (never a mutable branch/tag).
# Git verifies the object graph for that commit; archive extraction is limited to
# the runtime templates the backend mounts same-origin.
#
# Fonts are deliberately NOT extracted: Bauplan/Diform are commercially licensed
# and this payload ends up in the public Docker image. Installs supply their own
# licensed copies at runtime (see backend/src/background/brandFonts.ts).
#
# Bump: set PINNED_DEMO_ASSETS_REF to the new full commit SHA.
set -euo pipefail

DEST="${1:-${GITHUB_WORKSPACE:-.}/.sofie-demo-assets}"
mkdir -p "$DEST"
DEST="$(cd "$DEST" && pwd)"

PINNED_DEMO_ASSETS_REF="6846418a8e482ec9fa83c32c8238b247816ce119"
DEMO_ASSETS_REF="${DEMO_ASSETS_REF:-$PINNED_DEMO_ASSETS_REF}"
if [[ ! "$DEMO_ASSETS_REF" =~ ^[0-9a-f]{40}$ ]]; then
	echo "DEMO_ASSETS_REF must be a full 40-char lowercase commit SHA (got: ${DEMO_ASSETS_REF})" >&2
	exit 1
fi

STAGE="$(mktemp -d "${DEST}/.fetch-XXXXXX")"
cleanup_partial() {
	rm -rf "${STAGE}"
}
trap 'cleanup_partial' EXIT INT TERM

git init -q "$STAGE/repo"
git -C "$STAGE/repo" remote add origin https://github.com/tojemoc/sofie-demo-assets.git
export GIT_TERMINAL_PROMPT=0
if [[ -n "${DEMO_ASSETS_TOKEN:-}" ]]; then
	cat >"$STAGE/askpass" <<'EOF'
#!/bin/sh
case "$1" in
	Username*) echo x-access-token ;;
	Password*) printf '%s\n' "$DEMO_ASSETS_TOKEN" ;;
esac
EOF
	chmod 700 "$STAGE/askpass"
	export GIT_ASKPASS="$STAGE/askpass"
fi
if ! git -C "$STAGE/repo" fetch -q --depth 1 origin "$DEMO_ASSETS_REF"; then
	echo "Failed to fetch tojemoc/sofie-demo-assets@${DEMO_ASSETS_REF}" >&2
	echo "The repository is private; provide DEMO_ASSETS_TOKEN with read access." >&2
	exit 1
fi
actual="$(git -C "$STAGE/repo" rev-parse FETCH_HEAD)"
if [[ "$actual" != "$DEMO_ASSETS_REF" ]]; then
	echo "Fetched commit mismatch for sofie-demo-assets" >&2
	echo "  expected: $DEMO_ASSETS_REF" >&2
	echo "  actual:   $actual" >&2
	exit 1
fi

mkdir "$STAGE/payload"
git -C "$STAGE/repo" archive --format=tar --output="$STAGE/payload.tar" "$DEMO_ASSETS_REF" \
	template
tar -xf "$STAGE/payload.tar" -C "$STAGE/payload"

for required in \
	template/gfx/l3d-tema.html \
	template/weather/animated/sunny.webp; do
	if [[ ! -e "$STAGE/payload/$required" ]]; then
		echo "sofie-demo-assets payload is missing $required" >&2
		exit 1
	fi
done

cp -a "$STAGE/payload/." "$DEST/"

trap - EXIT INT TERM
cleanup_partial

if [ -n "${GITHUB_ENV:-}" ]; then
	echo "DEMO_ASSETS_ROOT=$DEST" >>"$GITHUB_ENV"
fi
export DEMO_ASSETS_ROOT="$DEST"
echo "Fetched and verified sofie-demo-assets template payload from ${DEMO_ASSETS_REF} into $DEST"
