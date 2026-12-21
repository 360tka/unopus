import type { UserRole } from '~/lib/authApi'

export const USER_ROLES: UserRole[] = ['viewer', 'editor', 'presenter', 'admin']

/** Rundown / piece mutations — viewers are read-only. */
export function canEditRundown(role: UserRole | undefined | null): boolean {
	return role === 'editor' || role === 'presenter' || role === 'admin'
}

export function isAdminRole(role: UserRole | undefined | null): boolean {
	return role === 'admin'
}

export function roleLabel(role: UserRole): string {
	switch (role) {
		case 'viewer':
			return 'Viewer'
		case 'editor':
			return 'Editor'
		case 'presenter':
			return 'Presenter'
		case 'admin':
			return 'Admin'
		default:
			return role
	}
}
