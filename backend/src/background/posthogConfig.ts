import { PostHog } from 'posthog-node'

/** Browser-safe PostHog settings served to the SPA at runtime. */
export interface PosthogClientConfig {
	key: string
	apiHost: string
	uiHost?: string
	maskText: boolean
	environment?: string
}

export interface PosthogServerConfig {
	key: string
	host: string
}

type Env = Record<string, string | undefined>

function clean(value: string | undefined): string | undefined {
	const trimmed = value?.trim()
	return trimmed ? trimmed : undefined
}

/**
 * Parse the shared POSTHOG_* env contract. Returns null (PostHog disabled) when the
 * key is unset/empty, or when POSTHOG_API_HOST is missing (warns once via `warn`).
 */
export function parsePosthogConfig(
	env: Env = process.env,
	warn: (msg: string) => void = console.warn
): { client: PosthogClientConfig; server: PosthogServerConfig } | null {
	const key = clean(env.POSTHOG_KEY)
	if (!key) return null
	const apiHost = clean(env.POSTHOG_API_HOST)
	if (!apiHost) {
		warn('POSTHOG_KEY is set but POSTHOG_API_HOST is missing — PostHog disabled')
		return null
	}
	return {
		client: {
			key,
			apiHost,
			uiHost: clean(env.POSTHOG_UI_HOST),
			maskText: clean(env.POSTHOG_MASK_TEXT)?.toLowerCase() === 'true',
			environment: clean(env.POSTHOG_ENVIRONMENT)
		},
		server: { key, host: clean(env.POSTHOG_SERVER_API_HOST) ?? apiHost }
	}
}

let parsed: ReturnType<typeof parsePosthogConfig> | undefined

function getParsed() {
	if (parsed === undefined) parsed = parsePosthogConfig()
	return parsed
}

/** Drop the cached env parse (tests only). */
export function resetPosthogConfigForTests(): void {
	parsed = undefined
}

/** Config for GET /api/client-config; null when PostHog is disabled. */
export function getPosthogClientConfig(): PosthogClientConfig | null {
	return getParsed()?.client ?? null
}

export const POSTHOG_SERVER_DISTINCT_ID = 'rundown-editor-server'

let serverClient: PostHog | null = null

/** Initialise posthog-node once (no-op when disabled). */
export function initPosthogServer(): PostHog | null {
	const cfg = getParsed()
	if (!cfg || serverClient) return serverClient
	serverClient = new PostHog(cfg.server.key, {
		host: cfg.server.host,
		enableExceptionAutocapture: true
	})
	void serverClient.register({
		app: 'rundown-editor',
		...(cfg.client.environment ? { environment: cfg.client.environment } : {})
	})
	return serverClient
}

/** Report a backend error (no-op when disabled). */
export function captureServerException(error: unknown, properties?: Record<string, unknown>): void {
	serverClient?.captureException(error, { distinctId: POSTHOG_SERVER_DISTINCT_ID, properties })
}

export async function shutdownPosthogServer(): Promise<void> {
	const c = serverClient
	serverClient = null
	await c?.shutdown().catch(() => undefined)
}
