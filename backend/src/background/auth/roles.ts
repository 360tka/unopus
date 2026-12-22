import type { UserRole } from './types'

export const USER_ROLES: UserRole[] = ['viewer', 'editor', 'presenter', 'admin']

/** Rundown / piece mutations — viewers are read-only. */
export function canEditRundown(role: UserRole | undefined | null): boolean {
	return role === 'editor' || role === 'presenter' || role === 'admin'
}

/** Socket.IO mutation guard — returns an Error when the role cannot edit. */
export function forbidRundownMutation(role: UserRole | undefined | null): Error | undefined {
	if (canEditRundown(role)) return undefined
	return new Error('Forbidden: viewers cannot mutate rundowns')
}

export function isAdminRole(role: UserRole | undefined | null): boolean {
	return role === 'admin'
}

export function isValidUserRole(value: unknown): value is UserRole {
	return typeof value === 'string' && (USER_ROLES as string[]).includes(value)
}
