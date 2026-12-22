import type { Application, Request, Response } from 'express'
import { getUserFromSession, parseSessionCookie } from '../background/auth/authStore'
import { canEditRundown } from '../background/auth/roles'
import fs from 'fs/promises'
import { resolveGfxTemplate } from '../background/gfxPreview'
import {
	ensureRundownMediaFolder,
	getNewsTranscriptUrl,
	getWhisperUrl,
	listRundownMedia,
	probeRelativeMediaDurationSeconds,
	resolveMediaAbsolutePath,
	transcribeMediaFile
} from '../background/media'
import { enrichMediaListingWithCoreReadiness } from '../background/mediaListingReadiness'

const NEWS_TRANSCRIPT_TIMEOUT_MS = 15_000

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
 * Registers the media API routes on the Express application.
 * Provides endpoints for listing, probing, and managing media files for rundowns.
 * @param app - The Express application instance.
 */
export function registerMediaRoutes(app: Application): void {
	app.get('/api/rundowns/:rundownId/media', async (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		const rundownId = String(req.params.rundownId)
		const subdir = typeof req.query.subdir === 'string' ? req.query.subdir : 'clips'

		try {
			const listing = await listRundownMedia(rundownId, subdir)
			const files = await enrichMediaListingWithCoreReadiness(rundownId, listing.files)
			res.json({ ...listing, files })
		} catch (error) {
			console.error(error)
			res.status(400).json({ error: (error as Error).message })
		}
	})

	app.get('/api/media/file', async (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		const mediaPath = typeof req.query.path === 'string' ? req.query.path.trim() : ''
		if (!mediaPath) {
			res.status(400).json({ error: 'Missing path query parameter' })
			return
		}

		try {
			const absolutePath = resolveMediaAbsolutePath(mediaPath)
			await fs.access(absolutePath)
			res.sendFile(absolutePath)
		} catch (error) {
			console.error(error)
			res.status(404).json({ error: 'Media file not found' })
		}
	})

	app.get('/api/media/duration', async (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		const mediaPath = typeof req.query.path === 'string' ? req.query.path.trim() : ''
		if (!mediaPath) {
			res.status(400).json({ error: 'Missing path query parameter' })
			return
		}

		try {
			const durationSeconds = await probeRelativeMediaDurationSeconds(mediaPath)
			res.json({
				path: mediaPath,
				durationSeconds: durationSeconds ?? null
			})
		} catch (error) {
			console.error(error)
			res.status(400).json({ error: (error as Error).message })
		}
	})

	app.post('/api/media/transcribe', async (req: Request, res: Response) => {
		const user = getSessionUser(req)
		if (!user) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}
		if (!canEditRundown(user.role)) {
			res.status(403).json({ error: 'Insufficient permissions' })
			return
		}

		if (!getWhisperUrl()) {
			res.status(404).json({ error: 'Whisper transcription is not configured' })
			return
		}

		const mediaPath = typeof req.body?.path === 'string' ? req.body.path.trim() : ''
		if (!mediaPath) {
			res.status(400).json({ error: 'Missing path in request body' })
			return
		}

		try {
			const absolutePath = resolveMediaAbsolutePath(mediaPath)
			const text = await transcribeMediaFile(absolutePath)
			res.json({ text })
		} catch (error) {
			console.error(error)
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				res.status(404).json({ error: 'Media file not found' })
				return
			}
			res.status(400).json({ error: (error as Error).message })
		}
	})

	// Proxy to the AI Reels transcript service (Mac Studio): the browser can't reach that LAN
	// host directly. Status codes and bodies pass through unchanged (200/202/404/409/500).
	const newsTranscript = async (req: Request, res: Response) => {
		const user = getSessionUser(req)
		if (!user) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}
		const isPost = req.method === 'POST'
		if (isPost && !canEditRundown(user.role)) {
			res.status(403).json({ error: 'Insufficient permissions' })
			return
		}
		const baseUrl = getNewsTranscriptUrl()
		if (!baseUrl) {
			res.status(404).json({ status: 'error', error: 'News transcript service is not configured' })
			return
		}
		const rawPath: unknown = isPost ? req.body?.path : req.query.path
		const mediaPath = typeof rawPath === 'string' ? rawPath.trim() : ''
		if (!mediaPath) {
			res.status(400).json({ error: 'Missing path' })
			return
		}
		// Same scope as the file/Whisper routes: only paths inside the ingest media root.
		try {
			resolveMediaAbsolutePath(mediaPath)
		} catch {
			res.status(400).json({ error: 'Invalid media path' })
			return
		}

		const url = new URL(baseUrl)
		url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/news/transcript`
		// Clips are always asked for a Slovak translation too (gfx/subtitles); Slovak clips cost nothing.
		if (!isPost) {
			url.searchParams.set('path', mediaPath)
			url.searchParams.set('translate', '1')
		}
		try {
			const response = await fetch(url, {
				method: req.method,
				...(isPost
					? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: mediaPath, translate: true }) }
					: {}),
				signal: AbortSignal.timeout(NEWS_TRANSCRIPT_TIMEOUT_MS)
			})
			const body: unknown = await response
				.json()
				.catch(() => ({ status: 'error', error: `Transcript service returned ${response.status}` }))
			res.status(response.status).json(body)
		} catch (error) {
			console.error(error)
			res.status(502).json({ status: 'error', error: 'Transcript service unreachable' })
		}
	}
	app.get('/api/media/news-transcript', newsTranscript)
	app.post('/api/media/news-transcript', newsTranscript)

	app.get('/api/gfx/template', (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		const template = typeof req.query.template === 'string' ? req.query.template.trim() : ''
		if (!template) {
			res.status(400).json({ error: 'Missing template query parameter' })
			return
		}

		const resolution = resolveGfxTemplate(template)
		if (!resolution) {
			res.status(404).json({ error: `GFX template not found: ${template}` })
			return
		}

		res.json(resolution)
	})

	app.post('/api/rundowns/:rundownId/media/ensure-folder', async (req: Request, res: Response) => {
		if (!getSessionUser(req)) {
			res.status(401).json({ error: 'Not authenticated' })
			return
		}

		const rundownId = String(req.params.rundownId)
		const subdir =
			typeof req.body?.subdir === 'string'
				? req.body.subdir
				: typeof req.query.subdir === 'string'
					? req.query.subdir
					: 'clips'

		try {
			const listing = await ensureRundownMediaFolder(rundownId, subdir)
			const files = await enrichMediaListingWithCoreReadiness(rundownId, listing.files)
			res.json({ ...listing, files })
		} catch (error) {
			console.error(error)
			res.status(400).json({ error: (error as Error).message })
		}
	})
}
