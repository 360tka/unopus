import type { Application, Request, Response } from 'express'
import { getUserFromSession, parseSessionCookie } from '../background/auth/authStore'
import { getPosthogClientConfig } from '../background/posthogConfig'
import {
	getDemoAssetsRepoRoot,
	getGfxEditorBaseUrl,
	isGfxEditorConfigured,
	getGfxEditorRoot,
	getIngestMediaRoot,
	getPreviewBaseUrl,
	getNewsTranscriptUrl,
	getWhisperUrl,
	hasGfxEditorSettings
} from '../background/media'

/**
 * Retrieves the session user from the request's cookie.
 * @param req - The Express request object.
 * @returns The user object if found, null otherwise.
 */
function getSessionUser(req: Request) {
	const sessionId = parseSessionCookie(req.headers.cookie)
	return getUserFromSession(sessionId)
}

/**
 * Registers the configuration API routes on the Express application.
 * Provides an endpoint to retrieve application configuration such as preview base URL and ingest media root.
 * @param app - The Express application instance.
 */
export function registerConfigRoutes(app: Application): void {
	// Public (listed in PUBLIC_API_PREFIXES): read before login so the login page is
	// recorded. Browser-safe subset only — never add secrets here. `posthog: null` = disabled.
	app.get('/api/client-config', (_req: Request, res: Response) => {
		res.set('Cache-Control', 'no-store')
		res.json({ posthog: getPosthogClientConfig() })
	})

	app.get('/api/config', (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		res.json({
			previewBaseUrl: getPreviewBaseUrl(),
			gfxEditorBaseUrl: getGfxEditorBaseUrl(),
			whisperUrl: getWhisperUrl() ?? '',
			newsTranscriptConfigured: Boolean(getNewsTranscriptUrl()),
			ingestMediaRoot: getIngestMediaRoot(),
			// Advertise the editor only when real templates and settings persistence
			// are available — the /preview mount itself stays up either way.
			gfxEditorAvailable: Boolean(
				getDemoAssetsRepoRoot() && hasGfxEditorSettings(getGfxEditorRoot())
			),
			gfxEditorConfigured: isGfxEditorConfigured()
		})
	})
}
