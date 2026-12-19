import { db } from './db'
import { normalizePieceVolumeDefaults } from './pieceVolumeDefaults'

/**
 * Read the stored site overrides directly (avoids a settings ↔ pieces import cycle).
 * An absent settings row or key means "no policy" (`{}`); a DB read or JSON parse failure
 * throws so piece creation errors out instead of silently using the wrong default.
 */
export function readPieceVolumeDefaults(): Record<string, number> {
	const row = db.prepare(`SELECT document FROM settings WHERE id = 'settings' LIMIT 1`).get() as
		| { document: string }
		| undefined
	if (!row) return {}
	return normalizePieceVolumeDefaults(
		(JSON.parse(row.document) as { pieceVolumeDefaults?: unknown }).pieceVolumeDefaults
	)
}
