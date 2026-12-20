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

async function fetchConfig(): Promise<PosthogClientConfig | null> {
	try {
		const res = await fetch('/api/client-config', { credentials: 'same-origin' })
		if (!res.ok) return null
		const body = (await res.json()) as { posthog?: PosthogClientConfig | null }
		return body.posthog?.key && body.posthog.apiHost ? body.posthog : null
	} catch {
		return null
	}
}

/** Init once at boot. Resolves to null (and loads nothing) when PostHog is disabled. */
export function initPosthog(): Promise<PostHog | null> {
	started ??= (async () => {
		const cfg = await fetchConfig()
		if (!cfg) return null
		const { default: posthog } = await import('posthog-js')
		posthog.init(cfg.key, buildPosthogOptions(cfg))
		posthog.register({
			app: 'rundown-editor',
			...(cfg.environment ? { environment: cfg.environment } : {})
		})
		return posthog
	})()
	return started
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
	// Waits for a pending init; dropped when PostHog is disabled or failed to load.
	void started?.then(
		(ph) => ph?.captureException(error, extra),
		() => undefined
	)
}
