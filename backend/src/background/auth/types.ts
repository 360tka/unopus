import type { ScriptRowTextMode } from '../scriptExcerptPreference'

/** `presenter` = Editor rights + listed as a rundown presenter (their CPS sets reading time). */
export type UserRole = 'viewer' | 'editor' | 'presenter' | 'admin'

export type UserTheme = 'dark' | 'light'

export interface AuthUser {
	id: string
	username: string
	displayName: string
	role: UserRole
	active: boolean
	/** Reading speed; used only for presenters, as the CPS of rundowns they present. null = site default. */
	scriptCps?: number | null
	/**
	 * Personal story-row script text mode ('none' | 'excerpt' | 'full').
	 * null = use ApplicationSettings.showPartScriptExcerpt (built-in default 'excerpt').
	 */
	scriptRowTextMode?: ScriptRowTextMode | null
	/** Personal story-row script text scale (1–2); null/invalid = standard size. */
	scriptRowTextScale?: number | null
	/** Personal dark/light theme; null = follow browser-local default. */
	theme?: UserTheme | null
}

export interface SessionUser extends AuthUser {}

export interface PublicUser extends AuthUser {}
