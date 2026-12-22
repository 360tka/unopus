import { getPresenterScriptCps } from './auth/authStore.js'
import { db } from './db.js'
import { resolveEffectiveScriptCps } from './scriptReadingTime.js'
import { readApplicationSettingsSync } from './settingsResolver.js'

/**
 * Script reading speed for a rundown: its presenter's CPS, else the site CPS.
 * Everyone (UI, stored On air, Sofie export) uses this one value, so reading
 * time depends on who reads on air, not on who is editing.
 */
export function resolveRundownScriptCps(rundownId: string): number {
	const row = db
		.prepare(`SELECT json_extract(document, '$.presenterId') AS presenterId FROM rundowns WHERE id = ?`)
		.get(rundownId) as { presenterId?: string | null } | undefined
	const settings = readApplicationSettingsSync()
	return resolveEffectiveScriptCps(getPresenterScriptCps(row?.presenterId), settings?.scriptCps)
}
