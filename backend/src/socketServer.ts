import express, { type Response } from 'express'
import fsSync from 'node:fs'
import http from 'http'
import path from 'path'
import { pathToFileURL } from 'node:url'
import { Server, Socket } from 'socket.io'
import { registerSettingsHandlers } from './background/api/settings'
import { registerTypeManifestsHandlers } from './background/api/typeManifests'
import { registerSegmentsHandlers } from './background/api/segments'
import { registerPlaylistsHandlers } from './background/api/playlists'
import { registerRundownsHandlers } from './background/api/rundowns'
import { registerPiecesHandlers } from './background/api/pieces'
import { registerPartsHandlers } from './background/api/parts'
import { initSocket } from './background/socket'
import { registerCoreConnectionInfoHandlers } from './background/api/coreConnectionInfo'
import { attachSocketAuth, type AuthenticatedSocket } from './background/auth/socketAuth'
import { getUserFromSession, parseSessionCookie } from './background/auth/authStore'
import { registerAuthRoutes } from './routes/auth'
import { registerRundownsRoutes } from './routes/rundowns'
import { registerEditsRoutes } from './routes/edits'
import { registerMediaRoutes } from './routes/media'
import { registerReadinessRoutes } from './routes/readiness'
import { registerCoreDiagnosticsRoutes } from './routes/coreDiagnostics'
import { captureServerException } from './background/posthogConfig'
import { registerConfigRoutes } from './routes/config'
import { registerDailyGenerationRoutes } from './routes/dailyGeneration'
import { registerWeatherRoutes } from './routes/weather'
import { registerPresenceHandlers } from './background/api/presence'
import { listCachedPlayoutUpdates } from './background/playoutLockService'
import { describeBrandFonts, findBrandFontFile } from './background/brandFonts'
import {
	getBundledGfxTemplatesRoot,
	getDemoAssetsRepoRoot,
	getGfxEditorRoot,
	resolveGfxTemplateRoots
} from './background/media'

const frontendPath = path.resolve(__dirname, '../../frontend/dist')

const PUBLIC_API_PREFIXES = ['/api/auth/login', '/api/client-config']

/** SSE clients of the GFX editor page (`/events`) — get a reload nudge on file changes. */
const gfxEditorEventClients = new Set<Response>()

/**
 * Reload notifier for the GFX editor: template/gfx edits reload the preview
 * iframe, editor-app edits reload the whole page. fs.watch is recursive where
 * the runtime supports it so nested template/editor dirs also trigger reloads;
 * on runtimes without recursive watch it falls back to direct children only.
 */
function registerTemplateFileWatch(
	templateGfxRoot: string,
	editorRoot: string,
	notify: (reloadPage: boolean) => void
): void {
	let timer: NodeJS.Timeout | undefined
	let reloadNeeded = false
	// Recursive watch where supported (macOS/Windows, and Linux on Node ≥ 19.1)
	// so edits under nested template/editor dirs also reach /events; flat
	// fallback on runtimes without it — both folders are flat today anyway.
	let recursiveWatch = false
	try {
		const probe = fsSync.watch(editorRoot, { recursive: true }, () => {})
		probe.close()
		recursiveWatch = true
	} catch {
		// Unsupported runtime — non-recursive watching only.
	}
	const arm = (dir: string, reloadPage: boolean) => {
		let watcher: fsSync.FSWatcher | undefined
		// Accumulate: a template edit must not cancel a pending page reload.
		const scheduleNotify = () => {
			clearTimeout(timer)
			timer = setTimeout(() => {
				notify(reloadNeeded)
				reloadNeeded = false
			}, 150)
		}
		const attach = () => {
			try {
				watcher = fsSync.watch(dir, { recursive: recursiveWatch }, (eventType) => {
					if (eventType === 'rename' && !fsSync.existsSync(dir)) {
						// The watched dir was replaced/removed — the watcher's fd sits on
						// the dead inode, so re-arm once the path exists again.
						watcher?.close()
						watcher = undefined
						rearm()
						return
					}
					reloadNeeded = reloadNeeded || reloadPage
					scheduleNotify()
				})
				watcher.on('error', (error) => {
					console.warn(`GFX editor: watch failed for ${dir}`, error)
				})
			} catch (error) {
				console.warn(`GFX editor: cannot watch ${dir}`, error)
			}
		}
		const rearm = () => {
			if (watcher) {
				return
			}
			if (!fsSync.existsSync(dir)) {
				setTimeout(rearm, 500)
				return
			}
			attach()
			if (!watcher) {
				setTimeout(rearm, 500)
				return
			}
			// Files changed while the dir was missing — reload after reattaching.
			reloadNeeded = reloadNeeded || reloadPage
			scheduleNotify()
		}
		attach()
	}
	arm(templateGfxRoot, false)
	arm(editorRoot, true)
}

/**
 * Check if a URL path is a public API endpoint (no authentication required).
 */
function isPublicApiPath(url: string | undefined): boolean {
	if (!url) {
		return false
	}
	// Match Express's case-insensitive, trailing-slash-tolerant routing, or
	// /API/auth/login would 401 while the login handler would have matched.
	const lower = url.toLowerCase()
	return PUBLIC_API_PREFIXES.some(
		(prefix) => lower === prefix || lower === `${prefix}/` || lower.startsWith(`${prefix}?`)
	)
}

/**
 * Check if a URL path is a static SPA asset (should not require authentication).
 */
function isSpaAssetPath(url: string | undefined): boolean {
	if (!url) {
		return false
	}
	return (
		url.startsWith('/assets/') ||
		url === '/favicon.png' ||
		url.endsWith('.js') ||
		url.endsWith('.css') ||
		url.endsWith('.svg') ||
		url.endsWith('.woff2')
	)
}

/**
 * Initialize the Express + Socket.IO server with all routes and handlers.
 */
export async function initSocketServer(port: number = 3010) {
	const app = express()
	app.use(express.json())

	const server = http.createServer(app)
	const io = initSocket(server)

	app.use((req, res, next) => {
		if (req.method === 'OPTIONS') {
			next()
			return
		}
		if (isPublicApiPath(req.path) || isSpaAssetPath(req.path)) {
			next()
			return
		}
		// Express routes match case-insensitively — the guard must too, or
		// /API/template-settings would skip the session check.
		if (req.path.toLowerCase().startsWith('/api/')) {
			const user = getUserFromSession(parseSessionCookie(req.headers.cookie))
			if (!user) {
				res.status(401).json({ error: 'Not authenticated' })
				return
			}
		}
		next()
	})

	registerAuthRoutes(app)
	registerRundownsRoutes(app)
	registerEditsRoutes(app)
	registerMediaRoutes(app)
	registerReadinessRoutes(app)
	registerCoreDiagnosticsRoutes(app)
	registerConfigRoutes(app)
	registerDailyGenerationRoutes(app)
	registerWeatherRoutes(app)

	if (io) {
		type SocketIOHandler = (socket: Socket, io: Server) => void
		const handlers: SocketIOHandler[] = [
			registerCoreConnectionInfoHandlers,
			registerSettingsHandlers,
			registerTypeManifestsHandlers,
			registerSegmentsHandlers,
			registerPlaylistsHandlers,
			registerRundownsHandlers,
			registerPiecesHandlers,
			registerPartsHandlers,
			registerPresenceHandlers
		]

		io.use((socket, next) => {
			if (attachSocketAuth(socket as AuthenticatedSocket)) {
				next()
			} else {
				next(new Error('Unauthorized'))
			}
		})

		io.on('connection', (socket) => {
			console.log(`Client connected: ${socket.id}`)

			socket.onAny((event, ...args) => {
				console.log(`Received event: ${event}`, ...args)
			})

			handlers.map((handler: SocketIOHandler) => handler(socket, io))

			// Replay last known Sofie playout positions so late joiners get ON AIR / System locks.
			for (const update of listCachedPlayoutUpdates()) {
				socket.emit('playout:update', update)
			}
		})

		app.use('/demo-assets', (req, res, next) => {
			res.setHeader('Cache-Control', 'no-cache')
			next()
		})

		app.get('/demo-assets/_gfx-preview-bridge.html', (_req, res) => {
			res.sendFile(path.join(getBundledGfxTemplatesRoot(), '_gfx-preview-bridge.html'))
		})

		// The GFX editor is committed in this repo; sofie-demo-assets provides the
		// real templates/fonts it edits. Probed once here — the mounted checkout is
		// the one /api/config advertises.
		const demoAssetsCheckout = getDemoAssetsRepoRoot()

		// Licensed 360tka brand fonts — supplied per install at runtime, never shipped
		// in this repo/image (see background/brandFonts.ts). Public so the login page
		// can use them; only whitelisted file names are served.
		//   /brand-fonts/<file>              → Unopus UI
		//   /fonts/<Family>/WOFF2/<file>     → GFX editor (sofie-demo-assets layout)
		const sendBrandFont = (fileName: string, res: Response) => {
			const file = findBrandFontFile(fileName)
			if (!file) {
				res.status(404).type('text/plain').send('Brand font not available')
				return
			}
			res.setHeader('Cache-Control', 'public, max-age=86400')
			res.type('font/woff2').sendFile(file)
		}
		app.get('/brand-fonts/:file', (req, res) => sendBrandFont(req.params.file, res))
		app.get('/fonts/:family/WOFF2/:file', (req, res) => sendBrandFont(req.params.file, res))
		console.log(describeBrandFonts())
		const gfxEditorRoot = getGfxEditorRoot()
		if (gfxEditorRoot && demoAssetsCheckout) {
			console.log(`GFX editor: ${gfxEditorRoot} (templates: ${demoAssetsCheckout})`)
			app.use('/preview', express.static(path.join(gfxEditorRoot, 'app')))
			app.use('/template', express.static(path.join(demoAssetsCheckout, 'template')))
			app.get('/events', (req, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
				res.write(': connected\n\n')
				gfxEditorEventClients.add(res)
				req.on('close', () => gfxEditorEventClients.delete(res))
			})
			registerTemplateFileWatch(
				path.join(demoAssetsCheckout, 'template', 'gfx'),
				gfxEditorRoot,
				(reloadPage) => {
					for (const client of gfxEditorEventClients) {
						client.write(`data: ${JSON.stringify({ reloadPage })}\n\n`)
					}
				}
			)
			// `new Function` keeps a native dynamic import: TS downlevels import() to
			// require() under CommonJS, which fails if the .mjs ever uses top-level await.
			const templateSettingsModule = pathToFileURL(
				path.join(gfxEditorRoot, 'server', 'template-settings.mjs')
			).href
			type TemplateSettingsModule = {
				readSettings: (root: string, template: string) => Promise<unknown>
				saveSettings: (root: string, request: unknown) => Promise<unknown>
			}
			const loadTemplateSettings = () =>
				new Function('specifier', 'return import(specifier)')(
					templateSettingsModule
				) as Promise<TemplateSettingsModule>
			app.get('/api/template-settings', async (req, res) => {
				try {
					const { readSettings } = await loadTemplateSettings()
					const template = typeof req.query.template === 'string' ? req.query.template : ''
					res.json(await readSettings(demoAssetsCheckout, template))
				} catch (error) {
					const err = error as Error & { status?: number }
					res.status(err.status || 500).json({ error: err.message })
				}
			})
			app.post('/api/template-settings', async (req, res) => {
				try {
					const { saveSettings } = await loadTemplateSettings()
					res.json(await saveSettings(demoAssetsCheckout, req.body))
				} catch (error) {
					const err = error as Error & { status?: number }
					res.status(err.status || 500).json({ error: err.message })
				}
			})
		}

		const gfxTemplateRoots = resolveGfxTemplateRoots()
		if (gfxTemplateRoots.length === 0) {
			console.warn('GFX preview: no template roots found — /demo-assets will 404')
		} else {
			console.log(`GFX preview templates (${gfxTemplateRoots.length} root(s)):`)
			for (const root of gfxTemplateRoots) {
				console.log(`  • ${root}`)
			}
			for (let i = 0; i < gfxTemplateRoots.length - 1; i++) {
				app.use('/demo-assets', express.static(gfxTemplateRoots[i], { fallthrough: true }))
			}
			app.use(
				'/demo-assets',
				express.static(gfxTemplateRoots[gfxTemplateRoots.length - 1], { fallthrough: false })
			)
		}
		app.use(express.static(frontendPath))

		app.get('/favicon.png', (_, res) => {
			res.sendFile(path.join(frontendPath, '../../build/icon.png'))
		})

		app.use((req, res, next) => {
			if (req.method !== 'GET' || req.path.startsWith('/api/')) {
				next()
				return
			}
			if (req.path === '/demo-assets' || req.path.startsWith('/demo-assets/')) {
				res.status(404).type('text/plain').send('GFX preview template not found')
				return
			}
			res.sendFile(path.join(frontendPath, 'index.html'), (err) => {
				if (err) {
					next(err)
				}
			})
		})

		// Central error handler (4-arg signature required by Express).
		app.use((err: unknown, req: express.Request, res: Response, next: express.NextFunction) => {
			const status =
				typeof (err as { status?: unknown })?.status === 'number'
					? (err as { status: number }).status
					: 500
			// 4xx (bad JSON bodies, etc.) are client mistakes, not server errors.
			if (status >= 500) captureServerException(err, { path: req.path, method: req.method })
			if (res.headersSent) {
				next(err)
				return
			}
			if (status >= 500) console.error(err)
			res.status(status).json({ error: status >= 500 ? 'Internal server error' : 'Bad request' })
		})

		server.listen(port, () => {
			console.log(`Server running on http://localhost:${port}`)
			void import('./background/media.js').then(async ({ isFfprobeAvailable }) => {
				const available = await isFfprobeAvailable()
				if (available) {
					console.log('ffprobe: available (media Source length / On air seeding enabled)')
				} else {
					console.warn(
						'ffprobe: NOT FOUND on PATH — media picker cannot probe clip length. ' +
							'Install ffmpeg in the image/host (Docker: apt package ffmpeg).'
					)
				}
			})
		})
	} else {
		console.error("Couldn't initialize Socket Server because it's already initialized.")
	}
}
