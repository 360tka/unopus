# PostHog session replay + error tracking

Optional and fully **runtime-configured** (container env). Nothing is baked into the
image. With `POSTHOG_KEY` unset/empty PostHog is completely disabled: no SDK init, no
network calls, `posthog-js` is never even downloaded by the browser.

| Env var | Purpose |
|---------|---------|
| `POSTHOG_KEY` | Project token (`phc_…`). Unset ⇒ disabled. |
| `POSTHOG_API_HOST` | Browser-facing ingest URL (LAN reverse proxy), e.g. `http://10.33.182.246:3020`. Required when the key is set (otherwise disabled + warning). |
| `POSTHOG_SERVER_API_HOST` | Optional ingest URL for the backend (`posthog-node`); default `POSTHOG_API_HOST`. |
| `POSTHOG_UI_HOST` | Optional `ui_host`, e.g. `https://eu.posthog.com`. |
| `POSTHOG_MASK_TEXT` | `true` ⇒ replay masks all text. Inputs (incl. passwords) are always masked. Note the script editor is contenteditable, so script text is recorded unless this is `true`. |
| `POSTHOG_ENVIRONMENT` | Optional; registered as super property `environment`. |

With an `http://` host, replay (including script text unless masked) and user identity
cross the network unencrypted. Use that only on a trusted LAN; otherwise use `https://`.

Every event carries `app: 'rundown-editor'`.

## How config reaches the browser

The SPA fetches the unauthenticated `GET /api/client-config` at boot
(`backend/src/routes/config.ts`) → `{ "posthog": null | { key, apiHost, uiHost?, maskText, environment? } }`.
Only browser-safe values are returned. After login the user is identified by id
(`username`, `role` only); logout calls `posthog.reset()`.

The SDK normally starts once login state is known, so the first page view and the replay do
not carry a previous user's identity. Exception: an app error caught before that starts it
early so the error is reported, possibly under the last user's identity.

Changing `POSTHOG_*` needs a backend restart. Open tabs re-read the config when their socket
reconnects; if it changed (disabled, masking, host, …) they stop capturing until reloaded.

## What is captured

- Browser: session replay, page views (hash route changes), uncaught exceptions, React
  error boundary / router errors. Autocapture is off.
- Backend: `posthog-node` with `enableExceptionAutocapture`, plus 5xx from the central
  Express error handler (`distinctId` `rundown-editor-server`). Flushed on SIGTERM/SIGINT.

## Source maps (optional)

Source maps are off unless `BUILD_SOURCEMAPS=true`, which only the Dockerfile sets, so direct
`yarn build` deployments never serve them. The Dockerfile uploads them with
[`hog`](https://posthog.com/docs/cli) (`error-tracking inject` + `upload --kind js`,
release `rundown-editor` @ the git SHA) only when the repo secrets
`POSTHOG_SOURCEMAP_API_KEY` (a personal API key with only `error_tracking:write`, for the
one project) and `POSTHOG_PROJECT_ID` are set. Otherwise it is skipped. `*.map` files are
deleted in the same build layer, so none ship in the image. Upload goes straight from the CI runner to
PostHog EU; the LAN proxy is for browsers only.

## Example

```yaml
environment:
  POSTHOG_KEY: phc_xxx
  POSTHOG_API_HOST: http://10.33.182.246:3020
  POSTHOG_ENVIRONMENT: production
```
