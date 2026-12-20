import {
	DBTypeManifest,
	IpcOperationType,
	MutationTypeManifestCreate,
	MutationTypeManifestDelete,
	MutationTypeManifestRead,
	MutationTypeManifestUpdate,
	TypeManifest,
	TypeManifestEntity
} from '../interfaces'
import { db } from '../db'
import { dropPieceVolumeDefaults } from '../pieceVolumeDefaultsStore'
import { v4 as uuid } from 'uuid'
import { createHash } from 'node:crypto'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import { liveSocketRole } from '../auth/authStore'

export function resolveManifestId(
	requestedId: string,
	manifests: TypeManifest[]
): string | undefined {
	const exact = manifests.find((m) => m.id === requestedId)
	if (exact) return exact.id

	const normalized = requestedId.toLowerCase()
	return manifests.find((m) => m.id.toLowerCase() === normalized)?.id
}

/** Run `fn` atomically (synchronous body, so no other statement can interleave). */
export function inTransaction(fn: () => void): void {
	db.exec('BEGIN')
	try {
		fn()
		db.exec('COMMIT')
	} catch (e) {
		db.exec('ROLLBACK')
		throw e
	}
}

/** Synchronous insert (no transaction of its own) so callers can seed inside one `inTransaction`. */
export function insertTypeManifest(payload: MutationTypeManifestCreate): string {
	const id = payload.id || uuid()
	const document: Partial<MutationTypeManifestCreate> = { ...payload, id }
	delete document.revision
	const result = db
		.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, json(?), ?);`)
		.run(id, JSON.stringify(document), payload.entityType)
	if (result.changes === 0) throw new Error('No rows were inserted')
	return id
}

/**
 * Synchronous full-replace update (no transaction of its own; call inside `inTransaction`). Throws
 * on invalid input or a missing row. Returns the row's new key.
 */
export function updateTypeManifest(payload: MutationTypeManifestUpdate): {
	id: string
	entityType: TypeManifestEntity
} {
	const update = { ...payload.update }
	delete update.revision
	const currentEntityType = payload.entityType ?? update.entityType
	if (!currentEntityType) throw new Error('Missing entityType for typeManifest update')
	const nextId = update.id ?? payload.id
	if (!nextId) throw new Error('TypeManifest id must not be empty')
	const nextEntityType = update.entityType ?? currentEntityType
	// Full replace (not json_patch) so removed fields / payload entries actually disappear.
	const document: TypeManifest = {
		...(update as TypeManifest),
		id: nextId,
		entityType: nextEntityType,
		name: update.name ?? '',
		shortName: update.shortName ?? '',
		colour: update.colour ?? '#000000',
		payload: update.payload ?? []
	}
	const result = db
		.prepare(
			`UPDATE typeManifests
			SET document = json(?), id = ?, entityType = ?
			WHERE id = ? AND entityType = ?;`
		)
		.run(JSON.stringify(document), nextId, nextEntityType, payload.id, currentEntityType)
	if (result.changes === 0) throw new Error('No rows were updated')
	// Renamed, or no longer a Piece: the old id's override must not outlive the Piece type.
	if (
		currentEntityType === TypeManifestEntity.Piece &&
		(nextId !== payload.id || nextEntityType !== TypeManifestEntity.Piece)
	) {
		dropPieceVolumeDefaults([payload.id])
	}
	return { id: nextId, entityType: nextEntityType }
}

/** Synchronous delete (+ override retirement for Pieces); call inside `inTransaction`. */
export function deleteTypeManifest(
	payload: MutationTypeManifestDelete,
	options?: { keepVolumeDefaults?: boolean }
): void {
	if (payload.expectedRevision !== undefined) {
		const row = db
			.prepare(`SELECT document FROM typeManifests WHERE id = ? AND entityType = ?;`)
			.get(payload.id, payload.entityType) as { document: string } | undefined
		if (!row || manifestRevision(row.document) !== payload.expectedRevision) {
			throw new Error(
				`TypeManifest ${payload.id} (${payload.entityType}) changed since it was loaded; reload and retry`
			)
		}
	}
	db.prepare(`DELETE FROM typeManifests WHERE id = ? AND entityType = ?;`).run(
		payload.id,
		payload.entityType
	)
	if (payload.entityType === TypeManifestEntity.Piece && !options?.keepVolumeDefaults) {
		dropPieceVolumeDefaults([payload.id])
	}
}

/** Stable identity of a stored manifest document (hash of the stored JSON text). */
function manifestRevision(documentText: string): string {
	return createHash('sha256').update(documentText).digest('hex').slice(0, 16)
}

function mapRow(document: DBTypeManifest): TypeManifest {
	return {
		...JSON.parse(document.document),
		id: document.id,
		entityType: document.entityType,
		revision: manifestRevision(document.document)
	}
}

export const mutations = {
	async create(
		payload: MutationTypeManifestCreate
	): Promise<{ result?: TypeManifest; error?: Error }> {
		try {
			const id = insertTypeManifest(payload)

			return this.readOne(id, payload.entityType)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},

	async readOne(
		id: string,
		entityType: TypeManifestEntity
	): Promise<{ result?: TypeManifest; error?: Error }> {
		try {
			const stmt = db.prepare(`
				SELECT *
				FROM typeManifests
				WHERE id = ? AND entityType = ?
				LIMIT 1;
			`)

			const document = stmt.get(id, entityType) as DBTypeManifest | undefined
			if (!document) {
				return { error: new Error(`TypeManifest with id ${id} (${entityType}) not found`) }
			}

			return { result: mapRow(document) }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},

	async read(
		payload: Partial<MutationTypeManifestRead>
	): Promise<{ result?: TypeManifest | TypeManifest[]; error?: Error }> {
		if (payload?.id && !payload.entityType) {
			return { error: new Error('Missing entityType for typeManifest read by id') }
		}
		if (payload && payload.id && payload.entityType) {
			return this.readOne(payload.id, payload.entityType)
		} else if (payload && payload.entityType) {
			try {
				const stmt = db.prepare(`
					SELECT *
					FROM typeManifests
					WHERE entityType = ?
				`)

				const documents = stmt.all(payload.entityType) as unknown as DBTypeManifest[]

				return {
					result: documents.map(mapRow)
				}
			} catch (e) {
				console.error(e)
				return { error: e as Error }
			}
		} else {
			try {
				const stmt = db.prepare(`
					SELECT *
					FROM typeManifests
				`)

				const documents = stmt.all() as unknown as DBTypeManifest[]

				return {
					result: documents.map(mapRow)
				}
			} catch (e) {
				console.error(e)
				return { error: e as Error }
			}
		}
	},

	async update(
		payload: MutationTypeManifestUpdate
	): Promise<{ result?: TypeManifest; error?: Error }> {
		try {
			let target: { id: string; entityType: TypeManifestEntity } | undefined
			inTransaction(() => {
				target = updateTypeManifest(payload)
			})
			return this.readOne(target!.id, target!.entityType)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},

	async delete(
		payload: MutationTypeManifestDelete,
		options?: { keepVolumeDefaults?: boolean }
	): Promise<{ error?: Error }> {
		try {
			inTransaction(() => deleteTypeManifest(payload, options))
			return {}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},

	async deleteByEntityType(entityType: TypeManifestEntity): Promise<{ error?: Error }> {
		try {
			const stmt = db.prepare(`
				DELETE FROM typeManifests
				WHERE entityType = ?;
			`)

			inTransaction(() => {
				stmt.run(entityType)
				if (entityType === TypeManifestEntity.Piece) dropPieceVolumeDefaults('all')
			})
			return {}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	}
}

export function registerTypeManifestsHandlers(socket: Socket, _io: Server) {
	socket.on('typeManifests', async (action, payload, callback) => {
		// Viewers are read-only; every non-read action (incl. deleteByEntityType) mutates manifests.
		if (action !== IpcOperationType.Read) {
			const denied = forbidRundownMutation(
				liveSocketRole((socket as AuthenticatedSocket).data.user)
			)
			if (denied) {
				callback(denied)
				return
			}
		}
		switch (action) {
			case IpcOperationType.Create:
				{
					const { result, error } = await mutations.create(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Read:
				{
					const { result, error } = await mutations.read(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Update:
				{
					const { result, error } = await mutations.update(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Delete:
				{
					// Socket deletes must name the manifest revision the operator reviewed, so a
					// stale tab can't delete a recreated same-id type (and its volume override).
					if (typeof payload?.expectedRevision !== 'string' || !payload.expectedRevision) {
						callback(new Error('expectedRevision is required; reload the page and retry'))
						break
					}
					const { error } = await mutations.delete(payload)
					callback(error || true)
				}
				break
			case 'deleteByEntityType':
				{
					const { error } = await mutations.deleteByEntityType(payload.entityType)
					callback(error || true)
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}
