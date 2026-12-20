# Sofie Rundown Editor

> A tool for creating and editing rundowns in a _demo_ environment of [Sofie](https://github.com/Sofie-Automation/Sofie-TV-automation/).

![App preview image](docs/app-preview-image.png)

## Prerequisites

Sofie Rundown Editor requires that you have a working instance of [Sofie Core](https://github.com/Sofie-Automation/sofie-core) release 53 with the [demo blueprints](https://github.com/SuperFlyTV/sofie-demo-blueprints) uploaded to it. You do not need to install the [spreadsheet-gateway](https://github.com/SuperFlyTV/spreadsheet-gateway).

## Installation

Deploy the docker container using the `docker-compose.yml`, modify the port, volume mapping as needed. When migrating from a local install, the `data.db` file should be copied to the directory which the data volume points to otherwise the container will initialize a new database on the first run.

Once up and running in Rundown Editor go to `Settings -> Core Connection` and set the address and port of your Sofie instance. This is stored in your database file.

## Usage (Quick Start / Demo)

1. Begin by navigating to the Settings page in the top right.
2. Enter the URL and port of your Sofie instance (defaults to `127.0.0.1:3000`).
3. Click "Save".
4. Download and import [piece types from the sofie megarepo](https://raw.githubusercontent.com/tojemoc/sofie/main/assets/sofie-rundown-editor-piece-types.json) (right click and "Save link as...") on the Settings page — or run nested under the megarepo and use **Reload type manifests**.
5. Before continuing, open the Sofie Core interface, navigate to the Settings page, click on your Studio, and attach `sofie-rundown-editor` as a Device by clicking the plus sign (+) under "Attached Devices".
6. Back in Rundown Editor, navigate to the Rundowns page in the top right.
7. Download and import [this demo Rundown](https://github.com/SuperFlyTV/sofie-automation-rundown-editor/raw/main/demo-rundown.json) (right click and "Save link as...")
8. Click on the Rundown and ensure that the "Sync to Sofie" box is checked. Be sure to click Save if you changed the setting.
9. Open the Rundown in Sofie.

> 💡 If at any point you need to re-ingest a rundown (for example, to pick up changes to the blueprints), perform the following procedure:
>
> 1. Ensure that Rundown Editor is running and connected to Sofie Core.
> 2. In the Sofie Core web UI, open the rundown you wish to re-ingest.
> 3. Right click on the header and click "Reload Google Sheet Data" (in a future version of Sofie Core, this will say "Reload Rundown Editor Data")
>
>    ![Reload data image](docs/reload-data.png)

## For Developers

### Project setup

```
yarn install
```

### Compiles and hot-reloads for development

In one terminal

```
yarn dev
```

The frontend with hot-reloads will be available at `http://localhost:5173/`

### Compiles and minifies for production

```
yarn build
```

### Lints and fixes files

```
yarn lint
```

### Piece export regression test

```
yarn workspace @sofie-rundown-editor/backend test
```

## SPRÁVY v3 / ingest contract

Type manifests and the smoke rundown live in the **sofie megarepo**
([`tojemoc/sofie` → `assets/`](https://github.com/tojemoc/sofie/tree/main/assets)):

- `sofie-rundown-editor-piece-types.json`
- `sofie-rundown-editor-part-types.json`
- `sofie-rundown-editor-segment-types.json`
- `spravy-v3-smoke-rundown.json` (external id `spravy-v3-smoke`)

Edit them there only. When this repo is nested as `sofie/rundown-editor/`, the backend
loads them automatically; otherwise set `SOFIE_MEGAREPO_ASSETS`.

Standalone CI and Docker run `bash scripts/fetch-sofie-megarepo-assets.sh`, which pins an
immutable sofie commit SHA and verifies SHA-256 checksums (not mutable `main` /
`cursor/…` refs). Override with `SOFIE_ASSETS_REF` only when updating checksums in lockstep.
See [sofie MEGAREPO-ASSETS-FETCH.md](https://github.com/tojemoc/sofie/blob/main/docs/integration/MEGAREPO-ASSETS-FETCH.md).

**After upgrading**, open **Settings → Connection** and click **Reload type manifests from assets** to upsert built-in piece/part/segment types without removing custom types.

### Media ingest layout

Piece payloads store logical POSIX paths relative to the ingest/Caspar media root:

```text
<yy>_PROJEKTY/016_Spravy_360s/<MMDD>/<clip>  ← daily clips
loops/<file>                                ← persistent loop/music
wipes/<file>                                ← persistent wipes
assets/<file>                               ← persistent assets
```

Set `INGEST_MEDIA_ROOT` in `backend/.env`, or override it in **Settings → Connection**; it must be the NAS root. On the NAS, persistent masters live under `99_TECH/01_CCG_INGEST/<loops|wipes|assets>` — the editor scans/probes/readiness-checks that physical subtree while preserving the flat logical paths above in piece payloads. Caspar should mirror the logical layout under its own media root (local flat persistent folders plus the project-tree symlink).

### GFX preview

Preview iframes load **HTML template files** from the same host as the editor — no Caspar required. Each piece type with `previewTemplate` is resolved in this order (first match wins):

```text
{previewBaseUrl}/gfx/{previewTemplate}.html          ← Caspar flat deploy (sofie-demo-template/gfx/)
{previewBaseUrl}/{previewTemplate}.html
{previewBaseUrl}/{previewTemplate}/index.html?…      ← bundled query-param stubs
```

**Caspar flat templates** (`gfx/*.html`) expose `window.update(data)` / `window.play(data)` and expect data as CasparCG **templateData XML** (`<componentData id="name"><data value="…"/></componentData>`). The editor loads a same-origin bridge page (`_gfx-preview-bridge.html`) that injects that XML into the template — the same shape CasparCG sends on playout.

**Bundled stubs** in `demo-assets/` still use URL query parameters in plain JavaScript.

**Default:** `PREVIEW_BASE_URL=/demo-assets` (same-origin). Avoid `http://localhost:…` in production — browsers load that from the operator's machine, not the server.

**Template roots** (first match wins; all served at `/demo-assets/`):

| Priority | Source | Setup |
|----------|--------|--------|
| 1 | `GFX_TEMPLATES_ROOT` env | Docker bind-mount `sofie-demo-template/` (with `gfx/*.html`) |
| 2 | `{INGEST_MEDIA_ROOT}/gfx-templates/` | Copy templates onto the NAS ingest share |
| 3 | sofie-demo-assets `template/` | Pinned payload bundled in Docker, or megarepo sibling/`DEMO_ASSETS_ROOT` |
| 4 | Bundled `demo-assets/` stubs | Shipped in the Docker image / frontend build |

Example NAS / Caspar deploy layout (mount the **template-path** root, not `gfx/` alone):

```text
<GFX_TEMPLATES_ROOT>/
  gfx/l3d-headline.html
  gfx/l3d-syn.html
  gfx/l3d-tema.html
  assets/…
  icons/…
```

Legacy stub layout (still supported):

```text
<INGEST_MEDIA_ROOT>/gfx-templates/l3d-tema/index.html
<INGEST_MEDIA_ROOT>/clips/<file>.mp4
```

**Docker Compose** (see `docker-compose.yml` for commented volume examples):

```yaml
environment:
  - PREVIEW_BASE_URL=/demo-assets
  - INGEST_MEDIA_ROOT=/app/ingest
  # - DEMO_ASSETS_ROOT=/app/demo-assets       # host sofie-demo-assets checkout
  # - GFX_TEMPLATES_ROOT=/app/gfx-templates   # template-only piece-preview override
volumes:
  - /mnt/nas/ingest:/app/ingest:ro
  # - /mnt/nas/sofie-demo-assets:/app/demo-assets
  # - /mnt/nas/sofie-demo-template:/app/gfx-templates:ro
```

The graphics editor is committed in `gfx-editor/` and served by the backend at `/preview` on the same port — no second container or process. The Docker image also bundles a pinned, commit-verified `template/` payload from `sofie-demo-assets` (templates only — no fonts, see [Brand fonts](#brand-fonts)); `DEMO_ASSETS_ROOT` can point at a host checkout instead (mount it read-write if editor saves should persist).

`sofie-demo-assets` is private, so Docker builds need a read token. Release CI reads the `DEMO_ASSETS_READ_TOKEN` repository secret as a BuildKit secret (never written to the image); local builds use `DEMO_ASSETS_READ_TOKEN=… docker compose build`. The resulting image contains the private templates — keep the GHCR package private if those assets must not be public.

Override per install in **Settings → Connection → GFX preview base URL** only when templates live on another host (absolute `https://…` URL).

**Production behind nginx:** if nginx serves `frontend/dist` directly, add a location so `/demo-assets/` does not fall through to the SPA `index.html` (which causes MIME type errors on `./assets/*.js`):

```nginx
# GFX templates/previews are served by the backend from its configured roots —
# proxy before the SPA catch-all
location /demo-assets/ {
    proxy_pass http://127.0.0.1:3010;
}

location / {
    root /path/to/frontend/dist;
    try_files $uri $uri/ /index.html;
}

# Graphics editor + templates are backend routes — proxy them before the SPA fallback
location /preview/ {
    proxy_pass http://127.0.0.1:3010;
}
location /template/ {
    proxy_pass http://127.0.0.1:3010;
}
location /fonts/ {
    proxy_pass http://127.0.0.1:3010;
}
location /brand-fonts/ {
    proxy_pass http://127.0.0.1:3010;
}
location /events {
    proxy_pass http://127.0.0.1:3010;
    # SSE reload events must not sit in the proxy buffer
    proxy_buffering off;
}

# API and sockets still proxy to the Node backend on 3010
location /api/ {
    proxy_pass http://127.0.0.1:3010;
}
location /socket.io/ {
    proxy_pass http://127.0.0.1:3010;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

Alternatively, proxy all traffic to the Node backend (`yarn start` on port 3010) and skip serving `dist` from nginx.

For template development, point `DEMO_ASSETS_ROOT` at a writable [sofie-demo-assets](https://github.com/tojemoc/sofie-demo-assets) checkout and open `/preview` on the Rundown Editor host. Template edits reload the editor preview automatically; animation defaults saved in the editor are written back to that checkout with backups.

### Brand fonts

The UI and the GFX editor use the 360tka brand faces **Bauplan** and **Diform**. They are
commercially licensed, so this public repository and its Docker image **do not contain
them**. Each install supplies its own licensed copies at runtime; without them the UI
falls back to system fonts (same sizes and weights).

Copy these files into `{INGEST_MEDIA_ROOT}/brand-fonts/` (e.g. the NAS share — no compose
change needed), or mount any folder and set `BRAND_FONTS_DIR`:

```text
Bauplan-Regular.woff2  Bauplan-Heavy.woff2
Diform-Regular.woff2   Diform-RegularItalic.woff2   Diform-Bold.woff2
```

The backend serves them at `/brand-fonts/<file>` (UI) and `/fonts/<Family>/WOFF2/<file>`
(GFX editor) and logs `Brand fonts: …` at startup to say whether it found them. Never
commit font files here — `.gitignore` blocks `Bauplan*` / `Diform*`.

Pieces exported to Sofie use:

```json
{
  "objectType": "<pieceType>",
  "objectTime": 0,
  "attributes": { "...payload": "...", "adlib": false }
}
```

Undefined `start` is treated as timeline position `0`, not AdLib.

### PostHog (optional)

Session replay + error tracking, configured via runtime `POSTHOG_*` env vars. See [docs/posthog.md](docs/posthog.md).

### Making a new release

1. Merge everything for the release in main
2. Wait for release-please to open a PR for the changes
3. Make sure the changelog and new version number it proposes are sensible.
   If not, release-please has some commands to adjust that.
4. Merge the PR
5. Wait for the release-please workflow to create the new tag
6. Wait for the workflows to [`Create GitHub Release`](https://github.com/SuperFlyTV/sofie-automation-rundown-editor/actions/workflows/create-release.yaml) action to finish
7. Go to the [releases](https://github.com/SuperFlyTV/sofie-automation-rundown-editor/releases) page and publish the draft release
