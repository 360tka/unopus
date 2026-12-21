import type { Application, Request, Response } from 'express'
import {
	authenticateUser,
	buildClearSessionCookie,
	buildSessionCookie,
	createSession,
	createUser,
	deleteSession,
	DuplicateUsernameError,
	getUserFromSession,
	listPresenters,
	listUsers,
	parseSessionCookie,
	updateUser,
	updateUserProfile
} from '../background/auth/authStore'
import { resyncRundownsForPresenter } from '../background/api/rundowns'
import { getSocketIO } from '../background/socket'
import type { SessionUser, UserRole, UserTheme } from '../background/auth/types'
import {
	isScriptRowTextMode,
	isScriptRowTextScale,
	type ScriptRowTextMode
} from '../background/scriptExcerptPreference'
import { isValidUserRole } from '../background/auth/roles'
import { normalizeScriptCps } from '../background/scriptReadingTime'

/**
 * Convert a session user to a safe public user object (omits sensitive fields).
 */
function publicUser(user: SessionUser) {
	return {
		id: user.id,
		username: user.username,
		displayName: user.displayName,
		role: user.role,
		scriptCps: user.scriptCps ?? null,
		scriptRowTextMode: user.scriptRowTextMode ?? null,
		scriptRowTextScale: user.scriptRowTextScale ?? null,
		theme: user.theme ?? null
	}
}

/**
 * Presenter list or a presenter's CPS changed: every client refetches presenters,
 * and that presenter's rundowns get recomputed (fire-and-forget; errors logged).
 */
function notifyPresenterChanged(userId: string): void {
	const io = getSocketIO()
	io?.emit('presenters:changed')
	void resyncRundownsForPresenter(userId, io).catch((error) =>
		console.error('Presenter resync failed', error)
	)
}

/**
 * Send a JSON response with the given status code and body.
 */
function sendJson(res: Response, status: number, body: unknown): void {
	res.status(status).json(body)
}

/**
 * Extract the authenticated user from the request session cookie.
 */
function getSessionUser(req: Request): SessionUser | null {
	const sessionId = parseSessionCookie(req.headers.cookie)
	return getUserFromSession(sessionId)
}

/**
 * Require authentication for a route. Sends 401 if not authenticated.
 */
function requireAuth(req: Request, res: Response): SessionUser | null {
	const user = getSessionUser(req)
	if (!user) {
		sendJson(res, 401, { error: 'Not authenticated' })
		return null
	}
	return user
}

/**
 * Require admin role for a route. Sends 401 or 403 as appropriate.
 */
function requireAdmin(req: Request, res: Response): SessionUser | null {
	const user = requireAuth(req, res)
	if (!user) {
		return null
	}
	if (user.role !== 'admin') {
		sendJson(res, 403, { error: 'Admin access required' })
		return null
	}
	return user
}

/**
 * Register authentication HTTP routes (login, logout, profile, user management).
 */
export function registerAuthRoutes(app: Application): void {
	app.post('/api/auth/login', (req: Request, res: Response) => {
		const body = req.body as { username?: string; password?: string }
		if (!body.username || !body.password) {
			sendJson(res, 400, { error: 'Username and password are required' })
			return
		}

		const user = authenticateUser(body.username, body.password)
		if (!user) {
			sendJson(res, 401, { error: 'Invalid username or password' })
			return
		}

		const { sessionId, expiresAt } = createSession(user.id)
		res.setHeader('Set-Cookie', buildSessionCookie(sessionId, expiresAt))
		sendJson(res, 200, {
			user: publicUser(user)
		})
	})

	app.post('/api/auth/logout', (req: Request, res: Response) => {
		const sessionId = parseSessionCookie(req.headers.cookie)
		if (sessionId) {
			deleteSession(sessionId)
		}
		res.setHeader('Set-Cookie', buildClearSessionCookie())
		sendJson(res, 200, { ok: true })
	})

	app.get('/api/auth/me', (req: Request, res: Response) => {
		const user = getSessionUser(req)
		if (!user) {
			sendJson(res, 401, { error: 'Not authenticated' })
			return
		}
		sendJson(res, 200, {
			user: publicUser(user)
		})
	})

	app.patch('/api/auth/me', (req: Request, res: Response) => {
		const user = requireAuth(req, res)
		if (!user) {
			return
		}
		if (
			req.body === undefined ||
			req.body === null ||
			typeof req.body !== 'object' ||
			Array.isArray(req.body)
		) {
			sendJson(res, 400, { error: 'Request body must be a JSON object' })
			return
		}
		const body = req.body as {
			scriptCps?: number | null
			scriptRowTextMode?: ScriptRowTextMode | null
			scriptRowTextScale?: number | null
			theme?: UserTheme | null
		}
		if (body.scriptCps !== undefined && body.scriptCps !== null) {
			if (typeof body.scriptCps !== 'number' || !Number.isFinite(body.scriptCps)) {
				sendJson(res, 400, { error: 'scriptCps must be a number or null' })
				return
			}
			const normalized = normalizeScriptCps(body.scriptCps)
			if (normalized !== body.scriptCps) {
				sendJson(res, 400, { error: 'scriptCps must be between 5 and 40' })
				return
			}
		}
		if (
			body.scriptRowTextMode !== undefined &&
			body.scriptRowTextMode !== null &&
			!isScriptRowTextMode(body.scriptRowTextMode)
		) {
			sendJson(res, 400, { error: "scriptRowTextMode must be 'none', 'excerpt', 'full', or null" })
			return
		}
		if (
			body.scriptRowTextScale !== undefined &&
			body.scriptRowTextScale !== null &&
			!isScriptRowTextScale(body.scriptRowTextScale)
		) {
			sendJson(res, 400, { error: 'scriptRowTextScale must be a number between 1 and 2, or null' })
			return
		}
		if (
			body.theme !== undefined &&
			body.theme !== null &&
			body.theme !== 'dark' &&
			body.theme !== 'light'
		) {
			sendJson(res, 400, { error: "theme must be 'dark', 'light', or null" })
			return
		}

		const updated = updateUserProfile(user.id, {
			scriptCps: body.scriptCps === undefined ? undefined : body.scriptCps,
			scriptRowTextMode:
				body.scriptRowTextMode === undefined ? undefined : body.scriptRowTextMode,
			scriptRowTextScale:
				body.scriptRowTextScale === undefined ? undefined : body.scriptRowTextScale,
			theme: body.theme === undefined ? undefined : body.theme
		})
		if (!updated) {
			sendJson(res, 400, { error: 'Invalid profile update' })
			return
		}
		if (updated.role === 'presenter' && body.scriptCps !== undefined) {
			notifyPresenterChanged(updated.id)
		}
		sendJson(res, 200, { user: publicUser(updated) })
	})

	// Any signed-in user: the rundown presenter picker and shared reading time need it.
	app.get('/api/presenters', (req: Request, res: Response) => {
		if (!requireAuth(req, res)) {
			return
		}
		sendJson(res, 200, { presenters: listPresenters() })
	})

	app.get('/api/auth/users', (req: Request, res: Response) => {
		if (!requireAdmin(req, res)) {
			return
		}
		sendJson(res, 200, {
			users: listUsers().map((u) => ({
				id: u.id,
				username: u.username,
				displayName: u.displayName,
				role: u.role,
				active: u.active
			}))
		})
	})

	app.post('/api/auth/users', (req: Request, res: Response) => {
		if (!requireAdmin(req, res)) {
			return
		}
		const body = req.body as {
			username?: string
			password?: string
			displayName?: string
			role?: UserRole
		}
		if (!body.username || !body.password || !body.displayName || !body.role) {
			sendJson(res, 400, { error: 'username, password, displayName, and role are required' })
			return
		}
		if (!isValidUserRole(body.role)) {
			sendJson(res, 400, { error: 'role must be viewer, editor, presenter, or admin' })
			return
		}

		try {
			const user = createUser({
				username: body.username,
				password: body.password,
				displayName: body.displayName,
				role: body.role
			})
			if (user.role === 'presenter') notifyPresenterChanged(user.id)
			sendJson(res, 201, {
				user: {
					id: user.id,
					username: user.username,
					displayName: user.displayName,
					role: user.role,
					active: user.active
				}
			})
		} catch (err) {
			if (err instanceof DuplicateUsernameError) {
				sendJson(res, 409, { error: 'Username already exists' })
				return
			}
			console.error('Failed to create user', err)
			sendJson(res, 500, { error: 'Failed to create user' })
		}
	})

	app.patch('/api/auth/users/:id', (req: Request, res: Response) => {
		if (!requireAdmin(req, res)) {
			return
		}
		const body = req.body as {
			displayName?: string
			role?: UserRole
			password?: string
			active?: boolean
		}
		if (body.role !== undefined && !isValidUserRole(body.role)) {
			sendJson(res, 400, { error: 'role must be viewer, editor, presenter, or admin' })
			return
		}
		if (body.active !== undefined && typeof body.active !== 'boolean') {
			sendJson(res, 400, { error: 'active must be a boolean' })
			return
		}

		const userId = String(req.params.id)
		const updated = updateUser(userId, body)
		if (!updated) {
			sendJson(res, 404, { error: 'User not found' })
			return
		}
		// Role/name/active may add, drop or rename a presenter.
		notifyPresenterChanged(updated.id)
		sendJson(res, 200, {
			user: {
				id: updated.id,
				username: updated.username,
				displayName: updated.displayName,
				role: updated.role,
				active: updated.active
			}
		})
	})
}
