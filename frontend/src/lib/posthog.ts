import type { PostHog } from 'posthog-js'
import type { AuthUser } from '~/lib/authApi'

/** Mirrors the backend `PosthogClientConfig` served by GET /api/client-config. */
export interface PosthogClientConfig {
	key: string
	apiHost: string
	uiHost?: string
	maskText: boolean
	environment?: string
}

let started: Promise<PostHog | null> | null = null
let identifiedId: string | null = null
let activeConfig: PosthogClientConfig | null = null

/**
 * Build the posthog-js init options from the runtime config. Inputs (incl. passwords)
 * are always masked; all text only when POSTHOG_MASK_TEXT=true (this also covers the
 * contenteditable script editor, which `maskAllInputs` does not).
 */
export function buildPosthogOptions(cfg: PosthogClientConfig) {
	return {
		api_host: cfg.apiHost,
		...(cfg.uiHost ? { ui_host: cfg.uiHost } : {}),
		person_profiles: 'identified_only' as const,
		// Hash router: 'history_change' alone only tracks the path, which never changes here.
		capture_pageview: { path: true, hash: true },
		autocapture: false,
		capture_exceptions: true,
		session_recording: {
			maskAllInputs: true,
			...(cfg.maskText ? { maskTextSelector: '*' } : {})
		}
	}
}

/** null = disabled by the backend, undefined = could not be read. */
async function fetchConfig(): Promise<PosthogClientConfig | null | undefined> {
	try {
		const res = await fetch('/api/client-config', { credentials: 'same-origin' })
		if (!res.ok) return undefined
		const body = (await res.json()) as { posthog?: PosthogClientConfig | null }
		return body.posthog?.key && body.posthog.apiHost ? body.posthog : null
	} catch {
		return undefined
	}
}

/**
 * Init once. Resolves to null (and loads nothing) when PostHog is disabled. Called when
 * login state is known, not at boot: the SDK persists the last identity, so starting
 * earlier would file the first pageview and replay under the previous user.
 */
function initPosthog(): Promise<PostHog | null> {
	started ??= (async () => {
		const cfg = await fetchConfig()
		if (!cfg) return null
		const { default: posthog } = await import('posthog-js')
		activeConfig = cfg
		posthog.init(cfg.key, buildPosthogOptions(cfg))
		posthog.register({
			app: 'rundown-editor',
			...(cfg.environment ? { environment: cfg.environment } : {})
		})
		return posthog
	})()
	return started
}

/** Stop capturing in this tab (until reload) if the backend's PostHog settings changed. */
export async function recheckPosthogConfig(): Promise<void> {
	const ph = await started?.catch(() => null)
	if (!ph) return
	const cfg = await fetchConfig()
	if (cfg === undefined || JSON.stringify(cfg) === JSON.stringify(activeConfig)) return
	// Not opt_out_capturing(): that persists and would outlive the reload.
	ph.set_config({ before_send: () => null, disable_session_recording: true })
}

/** Identify after login; reset after logout. Safe to call on every auth change. */
export function syncPosthogUser(user: AuthUser | null): void {
	void initPosthog().then((ph) => {
		if (!ph) return
		if (user) {
			if (identifiedId === user.id) return
			identifiedId = user.id
			ph.identify(user.id, { username: user.username, role: user.role })
		} else if (identifiedId || ph.get_property('$user_state') === 'identified') {
			// The SDK persists the identity across reloads; identifiedId does not.
			identifiedId = null
			ph.reset()
		}
	})
}

export function captureException(error: unknown, extra?: Record<string, unknown>): void {
	// Inits if needed, so a crash before login state is known is still reported.
	void initPosthog().then(
		(ph) => ph?.captureException(error, extra),
		() => undefined
	)
}
