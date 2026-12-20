import { db } from './db'
import { normalizePieceVolumeDefaults } from './pieceVolumeDefaults'
import type { PieceVolumeOverride } from './interfaces'

/**
 * Read the stored site overrides directly (avoids a settings ↔ pieces import cycle).
 * An absent settings row or key means "no policy" (`{}`); a DB read or JSON parse failure
 * throws so piece creation errors out instead of silently using the wrong default.
 */
export function readPieceVolumeDefaults(): Record<string, PieceVolumeOverride> {
	const row = db.prepare(`SELECT document FROM settings WHERE id = 'settings' LIMIT 1`).get() as
		{ document: string } | undefined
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
		{ document: string } | undefined
	if (!row) return
	const current = readPieceVolumeDefaults()
	const next = ids === 'all' ? {} : { ...current }
	if (ids !== 'all') for (const id of ids) delete next[id]
	if (Object.keys(next).length === Object.keys(current).length) return
	writePieceVolumeDefaults(next)
}

/** Replace the stored override map (no-op without a settings row). Run inside the caller's transaction. */
function writePieceVolumeDefaults(next: Record<string, PieceVolumeOverride>): void {
	db.prepare(
		`UPDATE settings SET document = json_set(document, '$.pieceVolumeDefaults', json(?)) WHERE id = 'settings'`
	).run(JSON.stringify(next))
}

/** Drop overrides whose id is not in `keepIds`. */
export function retainPieceVolumeDefaults(keepIds: ReadonlySet<string>): void {
	const stale = Object.keys(readPieceVolumeDefaults()).filter((id) => !keepIds.has(id))
	if (stale.length) dropPieceVolumeDefaults(stale)
}

/**
 * Bind overrides to the CURRENT Piece manifest instance of their id, dropping ids with no Piece
 * manifest. `onlyUnbound` binds just legacy bare-number entries (startup migration); otherwise every
 * surviving entry is rebound (Reset reseeds all types as new instances, but keeps their overrides).
 * Synchronous; call inside the caller's transaction.
 */
export function bindPieceVolumeDefaults(options?: { onlyUnbound?: boolean }): void {
	const current = readPieceVolumeDefaults()
	const instances = readPieceManifestInstances()
	const next: Record<string, PieceVolumeOverride> = {}
	for (const [id, override] of Object.entries(current)) {
		if (!instances.has(id)) continue
		const instanceId = instances.get(id)
		next[id] =
			options?.onlyUnbound && override.instanceId !== undefined
				? override
				: instanceId
					? { volume: override.volume, instanceId }
					: { volume: override.volume }
	}
	if (JSON.stringify(next) !== JSON.stringify(current)) writePieceVolumeDefaults(next)
}

/** Current Piece manifests as id → instanceId (throws on a DB failure so callers never treat it as "none"). */
export function readPieceManifestInstances(): Map<string, string | undefined> {
	const rows = db
		.prepare(
			`SELECT id, json_extract(document, '$.instanceId') AS instanceId FROM typeManifests WHERE entityType = 'piece'`
		)
		.all() as Array<{ id: string; instanceId: string | null }>
	return new Map(rows.map((r) => [r.id, r.instanceId ?? undefined]))
}

/** Ids of the current Piece type manifests. */
export function readPieceManifestIds(): Set<string> {
	return new Set(readPieceManifestInstances().keys())
}
