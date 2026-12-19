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

/**
 * Drop site overrides for piece type ids that no longer exist (deleted or renamed), so a
 * different type later imported under the same id doesn't inherit a stale override.
 * Synchronous so callers can run it inside their own transaction.
 */
export function dropPieceVolumeDefaults(ids: readonly string[] | 'all'): void {
	const row = db.prepare(`SELECT document FROM settings WHERE id = 'settings' LIMIT 1`).get() as
		| { document: string }
		| undefined
	if (!row) return
	const current = readPieceVolumeDefaults()
	const next = ids === 'all' ? {} : { ...current }
	if (ids !== 'all') for (const id of ids) delete next[id]
	if (Object.keys(next).length === Object.keys(current).length) return
	db.prepare(
		`UPDATE settings SET document = json_set(document, '$.pieceVolumeDefaults', json(?)) WHERE id = 'settings'`
	).run(JSON.stringify(next))
}

/** Drop overrides whose id is not in `keepIds` (e.g. after a reseed, only still-existing piece types survive). */
export function retainPieceVolumeDefaults(keepIds: ReadonlySet<string>): void {
	const stale = Object.keys(readPieceVolumeDefaults()).filter((id) => !keepIds.has(id))
	if (stale.length) dropPieceVolumeDefaults(stale)
}

/** Ids of the current Piece type manifests (throws on a DB failure so callers never treat it as "none"). */
export function readPieceManifestIds(): Set<string> {
	const rows = db.prepare(`SELECT id FROM typeManifests WHERE entityType = 'piece'`).all() as Array<{
		id: string
	}>
	return new Set(rows.map((r) => r.id))
}
