import { randomBytes } from 'crypto'
import { db } from '../db'
import { v4 as uuid } from 'uuid'
import { hashPassword, verifyPassword } from './password'
import { normalizeScriptCps } from '../scriptReadingTime'
import type { AuthUser, SessionUser, UserRole, UserTheme } from './types'
import {
	isScriptRowTextMode,
	isScriptRowTextScale,
	type ScriptRowTextMode
} from '../scriptExcerptPreference'

const SESSION_TTL_MS = 8 * 60 * 60 * 1000
const SESSION_COOKIE = 'duopus_session'

interface UserRow {
	id: string
	username: string
	password_hash: string
	display_name: string
	role: UserRole
	active: number
	script_cps?: number | null
	/** 'none' | 'excerpt' | 'full' | null — null means follow site default. */
	script_row_text_mode?: string | null
	/** 1–2 or null — null means standard collapsed-row script text size. */
	script_row_text_scale?: number | null
	/** 'dark' | 'light' | null — null means follow the browser-local default. */
	theme?: string | null
}

interface SessionRow {
	id: string
	user_id: string
	expires_at: number
}

const USER_SELECT = `SELECT id, username, password_hash, display_name, role, active, script_cps, script_row_text_mode, script_row_text_scale, theme FROM users`

/**
 * Rebuild the users table when it predates the v2 schema:
 * role CHECK without 'tech_admin' (tech admins become editors),
 * script_row_text_mode TEXT (derived from the old show_part_script_excerpt flag),
 * and a theme column. SQLite cannot ALTER CHECK constraints, hence the rebuild.
 */
function migrateUsersTableV2(): void {
	const columns = db.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>
	const columnNames = new Set(columns.map((column) => column.name))
	const tableSql = db
		.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
		.get() as { sql?: string } | undefined
	const createSql = tableSql?.sql ?? ''

	const needsRebuild =
		createSql.includes("'tech_admin'") ||
		!columnNames.has('script_row_text_mode') ||
		!columnNames.has('theme')
	if (!needsRebuild) {
		return
	}

	const hasScriptCps = columnNames.has('script_cps')
	const hasExcerpt = columnNames.has('show_part_script_excerpt')
	const hasTextMode = columnNames.has('script_row_text_mode')
	const hasTheme = columnNames.has('theme')

	const textModeExpr = hasTextMode
		? 'script_row_text_mode'
		: hasExcerpt
			? `CASE show_part_script_excerpt WHEN 1 THEN 'excerpt' WHEN 0 THEN 'none' ELSE NULL END`
			: 'NULL'

	db.exec(`
		BEGIN;
		CREATE TABLE users_new (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			display_name TEXT NOT NULL,
			role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'presenter', 'admin')),
			active INTEGER NOT NULL DEFAULT 1,
			script_cps REAL,
			script_row_text_mode TEXT,
			theme TEXT
		);
		INSERT INTO users_new (id, username, password_hash, display_name, role, active, script_cps, script_row_text_mode, theme)
		SELECT id, username, password_hash, display_name,
			CASE WHEN role = 'tech_admin' THEN 'editor' ELSE role END,
			active,
			${hasScriptCps ? 'script_cps' : 'NULL'},
			${textModeExpr},
			${hasTheme ? 'theme' : 'NULL'}
		FROM users;
		CREATE TABLE sessions_new (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		INSERT INTO sessions_new (id, user_id, expires_at)
		SELECT id, user_id, expires_at FROM sessions;
		DROP TABLE sessions;
		DROP TABLE users;
		ALTER TABLE users_new RENAME TO users;
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL,
			FOREIGN KEY (user_id) REFERENCES users(id)
		);
		INSERT INTO sessions (id, user_id, expires_at)
		SELECT id, user_id, expires_at FROM sessions_new;
		DROP TABLE sessions_new;
		COMMIT;
	`)
}

/**
 * Allow the 'presenter' role on tables created before it existed. SQLite cannot
 * ALTER a CHECK constraint, so rebuild users (and sessions, which reference it)
 * copying every current column.
 */
function migrateUsersPresenterRole(): void {
	const tableSql = db
		.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
		.get() as { sql?: string } | undefined
	if (!tableSql?.sql || tableSql.sql.includes("'presenter'")) {
		return
	}
	db.exec(`
		BEGIN;
		CREATE TABLE users_new (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			display_name TEXT NOT NULL,
			role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'presenter', 'admin')),
			active INTEGER NOT NULL DEFAULT 1,
			script_cps REAL,
			script_row_text_mode TEXT,
			script_row_text_scale REAL,
			theme TEXT
		);
		INSERT INTO users_new (id, username, password_hash, display_name, role, active, script_cps, script_row_text_mode, script_row_text_scale, theme)
		SELECT id, username, password_hash, display_name, role, active, script_cps, script_row_text_mode, script_row_text_scale, theme
		FROM users;
		CREATE TABLE sessions_new (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		INSERT INTO sessions_new (id, user_id, expires_at)
		SELECT id, user_id, expires_at FROM sessions;
		DROP TABLE sessions;
		DROP TABLE users;
		ALTER TABLE users_new RENAME TO users;
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL,
			FOREIGN KEY (user_id) REFERENCES users(id)
		);
		INSERT INTO sessions (id, user_id, expires_at)
		SELECT id, user_id, expires_at FROM sessions_new;
		DROP TABLE sessions_new;
		COMMIT;
	`)
}

/** Add the scale column to existing user tables. */
function migrateUsersScriptTextScaleColumn(): void {
	const columns = db.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>
	if (columns.some((column) => column.name === 'script_row_text_scale')) {
		return
	}
	db.exec(`ALTER TABLE users ADD COLUMN script_row_text_scale REAL`)
}

/**
 * Convert database user row to AuthUser object.
 */
function rowToUser(row: UserRow): AuthUser {
	return {
		id: row.id,
		username: row.username,
		displayName: row.display_name,
		role: row.role,
		active: row.active === 1,
		scriptCps: row.script_cps ?? null,
		scriptRowTextMode: isScriptRowTextMode(row.script_row_text_mode) ? row.script_row_text_mode : null,
		scriptRowTextScale: isScriptRowTextScale(row.script_row_text_scale) ? row.script_row_text_scale : null,
		theme: row.theme === 'dark' || row.theme === 'light' ? row.theme : null
	}
}

/**
 * Initialize authentication tables and seed default admin user if needed.
 */
export function initAuthTables(): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			display_name TEXT NOT NULL,
			role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'presenter', 'admin')),
			active INTEGER NOT NULL DEFAULT 1,
			script_cps REAL,
			script_row_text_mode TEXT,
			script_row_text_scale REAL,
			theme TEXT
		);
	`)

	db.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL,
			FOREIGN KEY (user_id) REFERENCES users(id)
		);
	`)

	db.exec(`
		CREATE TABLE IF NOT EXISTS entity_edits (
			entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			user_id TEXT,
			display_name TEXT NOT NULL,
			edited_at INTEGER NOT NULL,
			PRIMARY KEY (entity_type, entity_id)
		);
	`)

	migrateUsersTableV2()
	migrateUsersScriptTextScaleColumn()
	migrateUsersPresenterRole()

	const countRow = db.prepare(`SELECT COUNT(*) AS count FROM users`).get() as { count: number }
	if (countRow.count === 0) {
		const bootstrapPassword =
			process.env.BOOTSTRAP_ADMIN_PASSWORD?.trim() ||
			randomBytes(18).toString('base64url')
		db.prepare(
			`
			INSERT INTO users (id, username, password_hash, display_name, role, active)
			VALUES (?, ?, ?, ?, ?, 1)
		`
		).run(uuid(), 'admin', hashPassword(bootstrapPassword), 'Administrator', 'admin')
		if (process.env.BOOTSTRAP_ADMIN_PASSWORD?.trim()) {
			console.log('Seeded default admin user (username: admin) from BOOTSTRAP_ADMIN_PASSWORD')
		} else if (process.env.NODE_ENV !== 'production') {
			console.log(
				'Seeded default admin user (username: admin). Bootstrap password (dev only):',
				bootstrapPassword
			)
		} else {
			console.warn(
				'Seeded default admin user (username: admin). Set BOOTSTRAP_ADMIN_PASSWORD or reset the password before use.'
			)
		}
	}
}

/**
 * Get the session cookie name used for authentication.
 */
export function getSessionCookieName(): string {
	return SESSION_COOKIE
}

/**
 * Authenticate a user by username and password. Returns user if valid, null otherwise.
 */
export function authenticateUser(
	username: string,
	password: string
): SessionUser | null {
	const row = db
		.prepare(
			`
			${USER_SELECT}
			WHERE username = ?
		`
		)
		.get(username) as UserRow | undefined

	if (!row || row.active !== 1 || !verifyPassword(password, row.password_hash)) {
		return null
	}

	return rowToUser(row)
}

/**
 * Create a new session for the given user ID. Returns session ID and expiration.
 */
export function createSession(userId: string): { sessionId: string; expiresAt: number } {
	const sessionId = uuid()
	const expiresAt = Date.now() + SESSION_TTL_MS
	db.prepare(
		`
		INSERT INTO sessions (id, user_id, expires_at)
		VALUES (?, ?, ?)
	`
	).run(sessionId, userId, expiresAt)
	return { sessionId, expiresAt }
}

/**
 * Delete a session by ID (used for logout).
 */
export function deleteSession(sessionId: string): void {
	db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId)
}

/**
 * Remove all expired sessions from the database.
 */
export function purgeExpiredSessions(): void {
	db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(Date.now())
}

/**
 * Retrieve user from a session ID. Returns null if session is invalid or expired.
 */
export function getUserFromSession(sessionId: string | undefined): SessionUser | null {
	if (!sessionId) {
		return null
	}
	purgeExpiredSessions()

	const row = db
		.prepare(
			`
			SELECT u.id, u.username, u.display_name, u.role, u.active, u.script_cps, u.script_row_text_mode, u.script_row_text_scale, u.theme, s.expires_at
			FROM sessions s
			JOIN users u ON u.id = s.user_id
			WHERE s.id = ? AND s.expires_at >= ? AND u.active = 1
		`
		)
		.get(sessionId, Date.now()) as
		| (Omit<UserRow, 'password_hash'> & { expires_at: number })
		| undefined

	if (!row) {
		return null
	}

	return rowToUser({
		id: row.id,
		username: row.username,
		password_hash: '',
		display_name: row.display_name,
		role: row.role,
		active: row.active,
		script_cps: row.script_cps,
		script_row_text_mode: row.script_row_text_mode,
		script_row_text_scale: row.script_row_text_scale,
		theme: row.theme
	})
}

/** Current role of an active user straight from the DB (undefined if missing or deactivated). */
export function getActiveUserRole(userId: string): UserRole | undefined {
	const row = db.prepare(`SELECT role FROM users WHERE id = ? AND active = 1`).get(userId) as
		| { role: UserRole }
		| undefined
	return row?.role
}

/** Role to authorize a socket write with: the live DB role when the session has a user id, else the handshake role. */
export function liveSocketRole(
	sessionUser: { id?: string; role?: UserRole } | undefined | null
): UserRole | undefined {
	return sessionUser?.id ? getActiveUserRole(sessionUser.id) : sessionUser?.role
}

/**
 * Extract session ID from HTTP Cookie header.
 */
export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
	if (!cookieHeader) {
		return undefined
	}
	const prefix = `${SESSION_COOKIE}=`
	for (const part of cookieHeader.split(';')) {
		const trimmed = part.trim()
		if (trimmed.startsWith(prefix)) {
			try {
				return decodeURIComponent(trimmed.slice(prefix.length))
			} catch {
				return undefined
			}
		}
	}
	return undefined
}

/**
 * Determine if session cookies should use the Secure flag.
 */
function shouldUseSecureSessionCookie(): boolean {
	const override = process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase()
	if (override === 'false' || override === '0') {
		return false
	}
	if (override === 'true' || override === '1') {
		return true
	}
	return process.env.NODE_ENV === 'production'
}

/**
 * Get the Secure attribute string for session cookies.
 */
function sessionCookieSecureAttribute(): string {
	return shouldUseSecureSessionCookie() ? '; Secure' : ''
}

/**
 * Build a Set-Cookie header value for a new session.
 */
export function buildSessionCookie(sessionId: string, expiresAt: number): string {
	const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
	return `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${sessionCookieSecureAttribute()}`
}

/**
 * Build a Set-Cookie header value to clear the session cookie.
 */
export function buildClearSessionCookie(): string {
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${sessionCookieSecureAttribute()}`
}

/**
 * List all users (both active and inactive).
 */
export function listUsers(): AuthUser[] {
	const rows = db
		.prepare(
			`
			${USER_SELECT}
			ORDER BY username COLLATE NOCASE
		`
		)
		.all() as unknown as UserRow[]
	return rows.map(rowToUser)
}

export interface Presenter {
	id: string
	displayName: string
	/** null = site default CPS */
	scriptCps: number | null
}

/** Active presenters, for the rundown presenter picker and reading-time CPS. */
export function listPresenters(): Presenter[] {
	return listUsers()
		.filter((user) => user.active && user.role === 'presenter')
		.map((user) => ({ id: user.id, displayName: user.displayName, scriptCps: user.scriptCps ?? null }))
		.sort((a, b) => a.displayName.localeCompare(b.displayName))
}

/** A presenter's CPS; undefined when the id is not an active presenter or has no CPS set. */
export function getPresenterScriptCps(userId: string | null | undefined): number | undefined {
	if (!userId) return undefined
	const row = db
		.prepare(`SELECT script_cps FROM users WHERE id = ? AND role = 'presenter' AND active = 1`)
		.get(userId) as { script_cps?: number | null } | undefined
	return typeof row?.script_cps === 'number' ? row.script_cps : undefined
}

export class DuplicateUsernameError extends Error {
	constructor() {
		super('Username already exists')
		this.name = 'DuplicateUsernameError'
	}
}

/**
 * Check if an error is a SQLite unique constraint violation.
 */
function isUniqueConstraintError(err: unknown): boolean {
	if (!(err instanceof Error)) {
		return false
	}
	const code = (err as { code?: string }).code
	return (
		code === 'SQLITE_CONSTRAINT_UNIQUE' ||
		err.message.includes('UNIQUE constraint failed')
	)
}

/**
 * Create a new user. Throws DuplicateUsernameError if username already exists.
 */
export function createUser(payload: {
	username: string
	password: string
	displayName: string
	role: UserRole
}): AuthUser {
	const id = uuid()
	try {
		db.prepare(
			`
			INSERT INTO users (id, username, password_hash, display_name, role, active)
			VALUES (?, ?, ?, ?, ?, 1)
		`
		).run(
			id,
			payload.username,
			hashPassword(payload.password),
			payload.displayName,
			payload.role
		)
	} catch (err) {
		if (isUniqueConstraintError(err)) {
			throw new DuplicateUsernameError()
		}
		throw err
	}
	return rowToUser(
		db
			.prepare(
				`
				${USER_SELECT} WHERE id = ?
			`
			)
			.get(id) as unknown as UserRow
	)
}

/**
 * Update user profile settings (script CPS / story excerpt). Returns null if user not found.
 */
export function updateUserProfile(
	userId: string,
	updates: {
		scriptCps?: number | null
		scriptRowTextMode?: ScriptRowTextMode | null
		scriptRowTextScale?: number | null
		theme?: UserTheme | null
	}
): AuthUser | null {
	const existing = db.prepare(`${USER_SELECT} WHERE id = ?`).get(userId) as UserRow | undefined
	if (!existing) {
		return null
	}

	let scriptCps = existing.script_cps ?? null
	if (updates.scriptCps !== undefined) {
		if (updates.scriptCps === null) {
			scriptCps = null
		} else if (
			typeof updates.scriptCps === 'number' &&
			Number.isFinite(updates.scriptCps) &&
			updates.scriptCps > 0
		) {
			scriptCps = normalizeScriptCps(updates.scriptCps)
		} else {
			return null
		}
	}

	let scriptRowTextMode: string | null = existing.script_row_text_mode ?? null
	if (updates.scriptRowTextMode !== undefined) {
		if (updates.scriptRowTextMode === null || isScriptRowTextMode(updates.scriptRowTextMode)) {
			scriptRowTextMode = updates.scriptRowTextMode
		} else {
			return null
		}
	}

	let scriptRowTextScale: number | null = existing.script_row_text_scale ?? null
	if (updates.scriptRowTextScale !== undefined) {
		if (updates.scriptRowTextScale === null || isScriptRowTextScale(updates.scriptRowTextScale)) {
			scriptRowTextScale = updates.scriptRowTextScale
		} else {
			return null
		}
	}

	let theme: string | null = existing.theme ?? null
	if (updates.theme !== undefined) {
		if (updates.theme === null || updates.theme === 'dark' || updates.theme === 'light') {
			theme = updates.theme
		} else {
			return null
		}
	}

	db.prepare(
		`UPDATE users SET script_cps = ?, script_row_text_mode = ?, script_row_text_scale = ?, theme = ? WHERE id = ?`
	).run(scriptCps, scriptRowTextMode, scriptRowTextScale, theme, userId)

	return rowToUser(
		db.prepare(`${USER_SELECT} WHERE id = ?`).get(userId) as unknown as UserRow
	)
}

/**
 * Update user account (admin operation). Returns null if user not found.
 */
export function updateUser(
	id: string,
	updates: {
		displayName?: string
		role?: UserRole
		password?: string
		active?: boolean
	}
): AuthUser | null {
	const existing = db
		.prepare(`${USER_SELECT} WHERE id = ?`)
		.get(id) as UserRow | undefined
	if (!existing) {
		return null
	}

	const displayName = updates.displayName ?? existing.display_name
	const role = updates.role ?? existing.role
	const active = updates.active === undefined ? existing.active : updates.active ? 1 : 0
	const passwordHash = updates.password ? hashPassword(updates.password) : existing.password_hash

	db.prepare(
		`
		UPDATE users
		SET display_name = ?, role = ?, active = ?, password_hash = ?
		WHERE id = ?
	`
	).run(displayName, role, active, passwordHash, id)

	return rowToUser(db.prepare(`${USER_SELECT} WHERE id = ?`).get(id) as unknown as UserRow)
}

export function recordEntityEdit(
	entityType: string,
	entityId: string,
	user: SessionUser | undefined
): void {
	const displayName = user?.displayName ?? 'Unknown'
	const userId = user?.id ?? null
	db.prepare(
		`
		INSERT INTO entity_edits (entity_type, entity_id, user_id, display_name, edited_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(entity_type, entity_id) DO UPDATE SET
			user_id = excluded.user_id,
			display_name = excluded.display_name,
			edited_at = excluded.edited_at
	`
	).run(entityType, entityId, userId, displayName, Date.now())
}

export function getEntityEdit(
	entityType: string,
	entityId: string
): { displayName: string; editedAt: number } | null {
	const row = db
		.prepare(
			`
			SELECT display_name, edited_at
			FROM entity_edits
			WHERE entity_type = ? AND entity_id = ?
		`
		)
		.get(entityType, entityId) as { display_name: string; edited_at: number } | undefined
	if (!row) {
		return null
	}
	return { displayName: row.display_name, editedAt: row.edited_at }
}

export function getEntityEditsForRundown(
	rundownId: string
): Record<string, { displayName: string; editedAt: number }> {
	const rows = db
		.prepare(
			`
			SELECT e.entity_id, e.display_name, e.edited_at
			FROM entity_edits e
			JOIN parts p ON p.id = e.entity_id
			WHERE e.entity_type = 'part' AND p.rundownId = ?
		`
		)
		.all(rundownId) as Array<{ entity_id: string; display_name: string; edited_at: number }>

	const result: Record<string, { displayName: string; editedAt: number }> = {}
	for (const row of rows) {
		result[row.entity_id] = { displayName: row.display_name, editedAt: row.edited_at }
	}
	return result
}
