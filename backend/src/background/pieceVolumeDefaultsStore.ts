import { db } from './db'
import { normalizePieceVolumeDefaults } from './pieceVolumeDefaults'

/** Read the stored site overrides directly (avoids a settings ↔ pieces import cycle). */
export function readPieceVolumeDefaults(): Record<string, number> {
	try {
		const row = db.prepare(`SELECT document FROM settings WHERE id = 'settings' LIMIT 1`).get() as
			| { document: string }
			| undefined
		if (!row) return {}
		return normalizePieceVolumeDefaults(
			(JSON.parse(row.document) as { pieceVolumeDefaults?: unknown }).pieceVolumeDefaults
		)
	} catch {
		return {}
	}
}
