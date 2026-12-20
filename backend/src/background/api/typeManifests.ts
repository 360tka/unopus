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

/** Stable `code` of the error thrown when a write names a manifest revision that is no longer current. */
export const STALE_MANIFEST_CODE = 'STALE_MANIFEST'

export class StaleManifestError extends Error {
	readonly code = STALE_MANIFEST_CODE
	constructor(id: string, entityType: string) {
		super(`TypeManifest ${id} (${entityType}) changed since it was loaded; reload and retry`)
	}
}

/** Throw unless the stored row still has the `expectedRevision` the caller loaded. Returns the stored document. */
function assertManifestRevision(
	id: string,
	entityType: string,
	expectedRevision: string | undefined,
	required: boolean
): string | undefined {
	const row = db
		.prepare(`SELECT document FROM typeManifests WHERE id = ? AND entityType = ?;`)
		.get(id, entityType) as { document: string } | undefined
	if (expectedRevision === undefined && !required) return row?.document
	if (!row || manifestRevision(row.document) !== expectedRevision) {
		throw new StaleManifestError(id, entityType)
	}
	return row.document
}

/** Synchronous insert (no transaction of its own) so callers can seed inside one `inTransaction`. */
export function insertTypeManifest(payload: MutationTypeManifestCreate): string {
	const id = payload.id || uuid()
	const document: Partial<MutationTypeManifestCreate> = { ...payload, id }
	delete document.revision
	// Server-owned: every newly inserted row is a new instance, whatever the client sent.
	document.instanceId = uuid()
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
	delete update.instanceId
	const currentEntityType = payload.entityType ?? update.entityType
	if (!currentEntityType) throw new Error('Missing entityType for typeManifest update')
	const nextId = update.id ?? payload.id
	if (!nextId) throw new Error('TypeManifest id must not be empty')
	const nextEntityType = update.entityType ?? currentEntityType
	// The row's instance survives edits under the same key. A rename or type change retires the old
	// key's override, so it starts a new instance: a stale form can't restore it after renaming back.
	const storedText = assertManifestRevision(
		payload.id,
		currentEntityType,
		payload.expectedRevision,
		false
	)
	if (storedText === undefined) throw new Error('No rows were updated')
	const sameKey = nextId === payload.id && nextEntityType === currentEntityType
	const storedInstanceId = (JSON.parse(storedText) as { instanceId?: string }).instanceId
	const instanceId = (sameKey && storedInstanceId) || uuid()
	// Full replace (not json_patch) so removed fields / payload entries actually disappear.
	const document: TypeManifest = {
		...(update as TypeManifest),
		id: nextId,
		entityType: nextEntityType,
		name: update.name ?? '',
		shortName: update.shortName ?? '',
		colour: update.colour ?? '#000000',
		payload: update.payload ?? [],
		instanceId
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
	assertManifestRevision(payload.id, payload.entityType, payload.expectedRevision, false)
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

/**
 * Idempotent startup migration: give every pre-instance row an `instanceId`. (Existing rows keep
 * their ids and documents otherwise; their `revision` changes once, which only matters to forms
 * loaded before the upgrade.) Synchronous; call inside a transaction.
 */
export function assignMissingInstanceIds(): void {
	const rows = db
		.prepare(
			`SELECT id, entityType FROM typeManifests WHERE json_extract(document, '$.instanceId') IS NULL`
		)
		.all() as Array<{ id: string; entityType: string }>
	const stmt = db.prepare(
		`UPDATE typeManifests SET document = json_set(document, '$.instanceId', ?) WHERE id = ? AND entityType = ?`
	)
	for (const row of rows) stmt.run(uuid(), row.id, row.entityType)
}

/** Errors do not survive socket.io serialization: send message + stable code as a plain object. */
function wireError(error: Error): { message: string; code?: string } {
	const code = (error as { code?: unknown }).code
	return typeof code === 'string' ? { message: error.message, code } : { message: error.message }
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
					// Updates must name the revision the operator loaded (see Delete below).
					if (typeof payload?.expectedRevision !== 'string' || !payload.expectedRevision) {
						callback(
							wireError(new Error('expectedRevision is required; reload the page and retry'))
						)
						break
					}
					const { result, error } = await mutations.update(payload)
					callback(result || (error && wireError(error)))
				}
				break
			case IpcOperationType.Delete:
				{
					// Socket deletes must name the manifest revision the operator reviewed, so a
					// stale tab can't delete a recreated same-id type (and its volume override).
					if (typeof payload?.expectedRevision !== 'string' || !payload.expectedRevision) {
						callback(
							wireError(new Error('expectedRevision is required; reload the page and retry'))
						)
						break
					}
					const { error } = await mutations.delete(payload)
					callback(error ? wireError(error) : true)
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
