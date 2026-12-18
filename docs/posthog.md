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

Every event carries `app: 'rundown-editor'`.

## How config reaches the browser

The SPA fetches the unauthenticated `GET /api/client-config` at boot
(`backend/src/routes/config.ts`) → `{ "posthog": null | { key, apiHost, uiHost?, maskText, environment? } }`.
Only browser-safe values are returned. After login the user is identified by id
(`username`, `role` only); logout calls `posthog.reset()`.

## What is captured

- Browser: session replay, page views (hash route changes), uncaught exceptions, React
  error boundary / router errors. Autocapture is off.
- Backend: `posthog-node` with `enableExceptionAutocapture`, plus 5xx from the central
  Express error handler (`distinctId` `rundown-editor-server`). Flushed on SIGTERM/SIGINT.

## Source maps (optional)

`vite build` emits **hidden** source maps. The Dockerfile uploads them with `posthog-cli`
only when the build secrets `posthog_cli_token` and `posthog_cli_env_id` are non-empty
(`posthog_cli_host` optional; defaults to PostHog cloud), then always deletes `*.map` so
they are not shipped. In `release.yaml` these come from the repo secrets
`POSTHOG_CLI_TOKEN`, `POSTHOG_CLI_ENV_ID` and (optional) `POSTHOG_CLI_HOST`. The CI
runner must be able to reach that host; the LAN proxy is for browsers only.

## Example

```yaml
environment:
  POSTHOG_KEY: phc_xxx
  POSTHOG_API_HOST: http://10.33.182.246:3020
  POSTHOG_ENVIRONMENT: production
```
