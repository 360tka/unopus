import fs from 'node:fs/promises'
import { isSameMediaVersion, subtitleCues, subtitleSourceForPiece } from '../subtitleCues'
import {
	DBPiece,
	IpcOperationType,
	MutatedPiece,
	MutationPieceCloneFromParToPart,
	MutationPieceCopy,
	MutationPieceCreate,
	MutationPieceDelete,
	MutationPieceRead,
	MutationPieceUpdate,
	MutationReorder,
	Piece,
	TypeManifestEntity
} from '../interfaces'
import { db } from '../db'
import { v4 as uuid } from 'uuid'
import { sendPartUpdateToCore } from './parts'
import { mutations as partsMutations } from './parts'
import { syncStoryDurationsForPart, broadcastStoryDurationSync } from '../storyDurationSync'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import type { SessionUser } from '../auth/types'
import { forbidRundownMutation } from '../auth/roles'
import { mutations as typeManifestMutations, resolveManifestId } from './typeManifests'
import { needsVolumeOverrides, payloadDefaultsForManifest } from '../pieceVolumeDefaults'
import { readPieceVolumeDefaults } from '../pieceVolumeDefaultsStore'
import { resolveSourceEnabled, trimSourceText } from '../sourcePayload'
import { spliceReorder, resolveReorderTargetIndex } from '../util'
import { encodeJsonMergePatchClears } from '../jsonMergePatch'
import { probeRelativeMediaDurationSeconds, resolveMediaAbsolutePath } from '../media'

export function comparePieceOrder(a: Piece, b: Piece): number {
	const rankA = typeof a.rank === 'number' ? a.rank : Number.MAX_SAFE_INTEGER
	const rankB = typeof b.rank === 'number' ? b.rank : Number.MAX_SAFE_INTEGER
	if (rankA !== rankB) return rankA - rankB

	const startA = a.start ?? 0
	const startB = b.start ?? 0
	if (startA !== startB) return startA - startB

	return a.id.localeCompare(b.id)
}

function getNextPieceRank(partId: string): number {
	const rows = db
		.prepare(`SELECT id, document FROM pieces WHERE partId = ?`)
		.all(partId) as Array<{ id: string; document: string }>

	const pieces = rows.map((row) => {
		const document = JSON.parse(row.document) as Omit<Piece, 'id'>
		return { ...document, id: row.id } as Piece
	})

	const hasExplicitRank = pieces.some((piece) => typeof piece.rank === 'number')

	// Unranked legacy pieces sort at Number.MAX_SAFE_INTEGER. A finite append rank
	// (e.g. rows.length) would appear *before* them — materialize 0..n-1 first.
	if (!hasExplicitRank && pieces.length > 0) {
		const ordered = [...pieces].sort(comparePieceOrder)
		const updateStmt = db.prepare(`
			UPDATE pieces
			SET document = (SELECT json_patch(pieces.document, json(?)) FROM pieces WHERE id = ?)
			WHERE id = ?;
		`)
		ordered.forEach((piece, index) => {
			updateStmt.run(JSON.stringify({ rank: index }), piece.id, piece.id)
		})
		return ordered.length
	}

	let maxRank = -1
	for (const piece of pieces) {
		if (typeof piece.rank === 'number') {
			maxRank = Math.max(maxRank, piece.rank)
		}
	}

	return maxRank + 1
}

export const mutations = {
	async create(
		payload: MutationPieceCreate,
		options: { preserveAbsentVolume?: boolean } = {}
	): Promise<{ result?: Piece; error?: Error }> {
		const { result: pieceTypeManifests } = await typeManifestMutations.read({
			entityType: TypeManifestEntity.Piece
		})

		const pieceTypeManifestList = Array.isArray(pieceTypeManifests) ? pieceTypeManifests : []

		const defaultPieceType = pieceTypeManifestList[0]?.id
		if (!defaultPieceType) {
			return { error: new Error('No piece type manifests exist') }
		}
		const payloadHasType = payload.pieceType && payload.pieceType !== ''

		let resolvedPieceType = defaultPieceType
		if (payloadHasType) {
			const matchedPieceType = resolveManifestId(String(payload.pieceType), pieceTypeManifestList)
			if (!matchedPieceType) {
				return { error: new Error(`Invalid piece type: ${payload.pieceType}`) }
			}
			resolvedPieceType = matchedPieceType
		}

		if (!payload.rundownId || !payload.segmentId || !payload.partId)
			return { error: new Error('Missing rundown id, segment id or part id') }

		const id = payload.id || uuid()

		try {
			db.exec('BEGIN')

			const pieceManifest = pieceTypeManifestList.find((m) => m.id === resolvedPieceType)
			// Copies/relocations keep the source's absent volume: only the manifest's own
			// defaults apply (no site override, no hard fallback), as before site defaults existed.
			let payloadFromDefaults: Record<string, string | number | boolean>
			if (options.preserveAbsentVolume) {
				payloadFromDefaults = {}
				for (const field of pieceManifest?.payload ?? []) {
					if (field.default !== undefined) payloadFromDefaults[field.id] = field.default
				}
			} else {
				// Settings are read only when the default is actually needed.
				payloadFromDefaults = payloadDefaultsForManifest(
					pieceManifest,
					needsVolumeOverrides(pieceManifest, payload.payload) ? readPieceVolumeDefaults() : undefined
				)
			}
			const callerPayload = payload.payload ?? {}
			const definedCallerPayload: Record<string, string | number | boolean> = {}
			for (const [key, value] of Object.entries(callerPayload)) {
				if (value !== undefined) {
					definedCallerPayload[key] = value as string | number | boolean
				}
			}
			const mergedPayload = {
				...payloadFromDefaults,
				...definedCallerPayload
			}

			const document: Partial<MutationPieceCreate> = {
				...payload,
				pieceType: payloadHasType ? resolvedPieceType : defaultPieceType,
				payload: mergedPayload,
				start: payload.start ?? 0,
				// Rank materialization for legacy parts must share this transaction so a
				// failed INSERT cannot leave rewritten ranks behind.
				rank: payload.rank ?? getNextPieceRank(payload.partId)
			}
			delete document.playlistId
			delete document.rundownId
			delete document.segmentId
			delete document.partId

			const stmt = db.prepare(`
				INSERT INTO pieces (id,playlistId,rundownId,segmentId,partId,document)
				VALUES (?,?,?,?,?,json(?));
			`)

			const result = stmt.run(
				id,
				payload.playlistId || null,
				payload.rundownId,
				payload.segmentId,
				payload.partId,
				JSON.stringify(document)
			)
			if (result.changes === 0) throw new Error('No rows were inserted')

			db.exec('COMMIT')
			return this.readOne(id)
		} catch (e) {
			try {
				db.exec('ROLLBACK')
			} catch {
				// ignore when no transaction is open
			}
			console.error(e)
			return { error: e as Error }
		}
	},
	/**
	 * Copy an existing Piece.
	 *
	 * This function creates a new `Piece` record by duplicating the data of an existing one.
	 * If a `partId` is provided, the cloned piece will be created inside that target part.
	 * If no `partId` is given, the cloned piece will be created within the same part
	 * as the source piece.
	 *
	 * @async
	 * @param {Object} payload - The clone parameters.
	 * @param {string} payload.id - The ID of the source piece to clone.
	 * @param {string} [payload.partId] - Optional target part ID where the cloned piece should be placed.
	 * @returns {Promise<{ result?: Piece; error?: Error }>}
	 * Returns an object containing either the newly cloned `Piece` (`result`)
	 * or an `Error` (`error`) if the operation fails.
	 */
	async createPieceCopy(payload: MutationPieceCopy) {
		{
			let returnedError: unknown | Error | undefined
			let result: Piece | undefined

			const { result: sourcePiece, error: pieceReadError } = await mutations.readOne(payload.id)

			try {
				if (pieceReadError || !sourcePiece) returnedError = pieceReadError
				else {
					let targetPartId = payload.partId || sourcePiece.partId
					let targetPlaylistId = sourcePiece.playlistId
					let targetRundownId = sourcePiece.rundownId
					let targetSegmentId = sourcePiece.segmentId

					// If a partId was passed, read its metadata for the new piece
					if (payload.partId && payload.partId !== sourcePiece.partId) {
						const { result: targetPart, error: partError } = await partsMutations.readOne(
							payload.partId
						)
						if (partError || !targetPart) throw partError || new Error('Target part not found')

						targetPlaylistId = targetPart.playlistId
						targetRundownId = targetPart.rundownId
						targetSegmentId = targetPart.segmentId
					}

					const { result: newPiece, error: createError } = await mutations.create(
						{
							...sourcePiece,
							playlistId: targetPlaylistId,
							rundownId: targetRundownId,
							segmentId: targetSegmentId,
							partId: targetPartId,
							name: `${sourcePiece.name}${!payload.preserveName ? ' Copy' : ''}`,
							id: undefined,
							rank: undefined
						},
						{ preserveAbsentVolume: true }
					)

					if (createError) returnedError = createError
					else result = newPiece
				}
			} catch (e) {
				returnedError = e
			}

			return { result: !returnedError ? result : undefined, error: returnedError }
		}
	},
	async readOne(id: string): Promise<{ result?: Piece; error?: Error }> {
		try {
			const stmt = db.prepare(`
						SELECT *
						FROM pieces
						WHERE id = ?
						LIMIT 1;
					`)

			const document = stmt.get(id) as DBPiece | undefined
			if (!document) {
				return { error: new Error(`Piece with id ${id} not found`) }
			}

			return {
				result: {
					...JSON.parse(document.document),
					id: document.id,
					playlistId: document.playlistId,
					rundownId: document.rundownId,
					segmentId: document.segmentId,
					partId: document.partId
				}
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async read(
		payload: Partial<MutationPieceRead>
	): Promise<{ result?: Piece | Piece[]; error?: Error }> {
		if (payload && payload.id) {
			return this.readOne(payload.id)
		}

		let query = `
			SELECT *
			FROM pieces
		`
		const args: string[] = []
		const conditions: string[] = []
		if (payload.id) {
			conditions.push(`id = ?`)
			args.push(payload.id)
		}
		if (payload.rundownId) {
			conditions.push(`rundownId = ?`)
			args.push(payload.rundownId)
		}
		if (payload.segmentId) {
			conditions.push(`segmentId = ?`)
			args.push(payload.segmentId)
		}
		if (payload.partId) {
			conditions.push(`partId = ?`)
			args.push(payload.partId)
		}

		if (conditions.length > 0) {
			query += `\nWHERE ${conditions.join(' AND ')}`
		}

		try {
			const stmt = db.prepare(query)

			const documents = stmt.all(...args) as unknown as DBPiece[]

			return {
				result: documents
					.map((d) => ({
						...JSON.parse(d.document),
						id: d.id,
						playlistId: d.playlistId,
						rundownId: d.rundownId,
						segmentId: d.segmentId,
						partId: d.partId
					}))
					.sort(comparePieceOrder)
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async update(payload: MutationPieceUpdate): Promise<{ result?: Piece; error?: Error }> {
		const existing = await this.readOne(payload.id)
		if (existing.error || !existing.result) {
			return { error: existing.error ?? new Error(`Piece with id ${payload.id} not found`) }
		}

		const update = encodeJsonMergePatchClears(
			{
				...payload,
				payload: undefined,
				id: null,
				playlistId: null,
				rundownId: null,
				segmentId: null,
				partId: null
			} as Record<string, unknown>,
			['duration', 'start']
		)

		try {
			let sql: string
			let args: (string | null)[]

			if (payload.payload !== undefined) {
				// Atomically deep-merge incoming payload fields into the stored payload
				// so concurrent partial updates cannot overwrite each other's fields.
				sql = `
					UPDATE pieces
					SET playlistId = ?,
					    document = json_set(
					        (SELECT json_patch(pieces.document, json(?)) FROM pieces WHERE id = ?),
					        '$.payload',
					        json_patch(
					            COALESCE(json_extract(pieces.document, '$.payload'), '{}'),
					            json(?)
					        )
					    )
					WHERE id = ?;
				`
				args = [
					payload.playlistId || null,
					JSON.stringify(update),
					payload.id,
					JSON.stringify(payload.payload),
					payload.id
				]
			} else {
				sql = `
					UPDATE pieces
					SET playlistId = ?, document = (SELECT json_patch(pieces.document, json(?)) FROM pieces WHERE id = ?)
					WHERE id = ?;
				`
				args = [
					payload.playlistId || null,
					JSON.stringify(update),
					payload.id,
					payload.id
				]
			}

			const stmt = db.prepare(sql)
			const result = stmt.run(...args)
			if (result.changes === 0) {
				return { error: new Error(`Piece with id ${payload.id} not found`) }
			}

			return this.readOne(payload.id)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async reorder({
		element,
		sourceIndex,
		targetIndex
	}: MutationReorder<MutationPieceUpdate>): Promise<{ result?: Piece[]; error?: Error }> {
		if (
			!element ||
			typeof element.id !== 'string' ||
			element.id === '' ||
			typeof element.partId !== 'string' ||
			element.partId === '' ||
			!Number.isInteger(sourceIndex) ||
			!Number.isInteger(targetIndex)
		) {
			return { error: new Error('Invalid piece reorder payload') }
		}

		try {
			const { result, error } = await this.read({
				partId: element.partId
			})

			if (error) throw error
			if (result && (!('length' in result) || result.length < 2)) {
				throw new Error('An error occurred when getting pieces from the database during reorder.')
			}

			const piecesInOrder = [...(result as Piece[])].sort(comparePieceOrder)
			const resolvedSourceIndex = piecesInOrder.findIndex((piece) => piece.id === element.id)
			if (resolvedSourceIndex === -1) {
				throw new Error(`Piece with id ${element.id} not found during reorder`)
			}

			const resolvedTargetIndex = resolveReorderTargetIndex(
				resolvedSourceIndex,
				sourceIndex,
				targetIndex,
				piecesInOrder.length
			)
			const reorderedPieces = spliceReorder(piecesInOrder, resolvedSourceIndex, resolvedTargetIndex)

			db.exec('BEGIN;')
			try {
				const updateStmt = db.prepare(`
				UPDATE pieces
				SET playlistId = ?, document = (SELECT json_patch(pieces.document, json(?)) FROM pieces WHERE id = ?)
				WHERE id = ?;
			`)

				reorderedPieces.forEach((piece, index) => {
					updateStmt.run(
						piece.playlistId || null,
						JSON.stringify({ rank: index }),
						piece.id,
						piece.id
					)
				})

				db.exec('COMMIT;')
			} catch (transactionError) {
				console.error(transactionError)
				db.exec('ROLLBACK;')
				throw transactionError
			}

			const { result: updatedPieces, error: updatedPiecesError } = await this.read({
				partId: element.partId
			})

			if (updatedPiecesError) throw updatedPiecesError
			if (!updatedPieces || !Array.isArray(updatedPieces)) {
				throw new Error('Failed to read pieces after reorder.')
			}

			return { result: updatedPieces }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async delete(payload: MutationPieceDelete): Promise<{ error?: Error }> {
		try {
			const stmt = db.prepare(`
				DELETE FROM pieces
				WHERE id = ?;
			`)

			stmt.run(payload.id)
			return {}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async cloneFromPartToPart({
		fromPartId,
		toPartId
	}: MutationPieceCloneFromParToPart): Promise<{ result?: Piece[]; error?: Error }> {
		try {
			const { result: fromPart } = await partsMutations.readOne(fromPartId)
			const { result: toPart } = await partsMutations.readOne(toPartId)

			if (!fromPart || !toPart) {
				throw new Error('Either the source or target Part was not found')
			}

			// A failed read must never look like an empty story — callers gate
			// destructive actions (source deletion in move) on this result.
			const { result: sourcePiecesResult, error: sourcePiecesError } = await mutations.read({
				partId: fromPartId
			})
			if (sourcePiecesError) throw sourcePiecesError
			const sourcePieces = Array.isArray(sourcePiecesResult)
				? sourcePiecesResult
				: sourcePiecesResult
					? [sourcePiecesResult]
					: []
			if (sourcePieces) {
				return {
					result: (
						await Promise.all(
							sourcePieces.map(async (piece) => {
								return await mutations.createPieceCopy({
									id: piece.id,
									partId: toPart.id,
									preserveName: true
								})
							})
						)
					).map((p) => {
						if (p.error) throw p.error
						return p.result as Piece
					})
				}
			} else {
				throw new Error(`Couldn't find source pieces`)
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	}
}

export function registerPiecesHandlers(socket: Socket, io: Server) {
	socket.on('pieces', async (action, payload, callback) => {
		if (action !== IpcOperationType.Read) {
			const denied = forbidRundownMutation((socket as AuthenticatedSocket).data.user?.role)
			if (denied) {
				callback(denied)
				return
			}
		}
		switch (action) {
			case IpcOperationType.Create:
				{
					const editor = (socket as AuthenticatedSocket).data.user
					const { result, error } = await handleCreatePiece(payload, io, editor)
					// A raw Error JSON-serializes to `{}`, which the editor cannot tell apart from a Piece.
					callback(
						result ?? {
							error: error instanceof Error ? error.message : String(error ?? 'Piece create failed')
						}
					)
				}
				break
			case IpcOperationType.Copy:
				{
					const { result, error } = await handleCopyPiece(payload)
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
					const editor = (socket as AuthenticatedSocket).data.user
					const { result, error } = await handleUpdatePiece(payload, io, editor)
					callback(result || error)
				}
				break
			case IpcOperationType.Reorder:
				{
					const { result, error } = await handleReorderPieces(payload, io)
					callback(result || error)
				}
				break
			case IpcOperationType.Delete:
				{
					const { result, error, committed } = await handleDeletePiece(payload)
					if (committed) io.emit('pieces:update', { action: 'update', pieces: [] })
					callback(result || error)
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}

async function handleCreatePiece(payload: MutationPieceCreate, io?: Server, editor?: SessionUser) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: createError } = await mutations.create(payload)

		if (createError) returnedError = createError

		if (result) {
			try {
				await syncStoryDurationsForPart(result.partId)
				if (io) broadcastStoryDurationSync(io, result.partId)
			} catch (error) {
				console.error('Failed to sync story durations for part', result.partId, error)
				returnedError = error instanceof Error ? error : new Error(String(error))
			}
			if (!returnedError) {
				try {
					await sendPartUpdateToCore(result.partId)
				} catch (error) {
					console.error(error)
					returnedError = error instanceof Error ? error : new Error(String(error))
				}
			}
		}

		const { result: syncedPiece } =
			result && !returnedError ? await mutations.readOne(result.id) : { result: undefined }

		return { result: syncedPiece ?? result, error: returnedError }
	}
}

async function handleCopyPiece(payload: MutationPieceCopy) {
	let returnedError: unknown | Error | undefined

	const { result, error: cloneError } = await mutations.createPieceCopy(payload)

	if (cloneError) returnedError = cloneError

	if (result) {
		try {
			await sendPartUpdateToCore(result.partId)
		} catch (error) {
			console.error(error)
			returnedError = error
		}
	}

	return { result, error: returnedError }
}

async function handleUpdatePiece(payload: MutationPieceUpdate, io?: Server, editor?: SessionUser) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: updateError } = await mutations.update(payload)

		if (updateError) returnedError = updateError

		if (result) {
			try {
				await syncStoryDurationsForPart(result.partId)
				if (io) broadcastStoryDurationSync(io, result.partId)
			} catch (error) {
				console.error('Failed to sync story durations for part', result.partId, error)
				returnedError = error instanceof Error ? error : new Error(String(error))
			}
			if (!returnedError) {
				try {
					await sendPartUpdateToCore(result.partId)
				} catch (error) {
					console.error(error)
					returnedError = error instanceof Error ? error : new Error(String(error))
				}
			}
		}

		const { result: syncedPiece } =
			result && !returnedError ? await mutations.readOne(result.id) : { result: undefined }

		return { result: syncedPiece ?? result, error: returnedError }
	}
}

async function handleReorderPieces(payload: MutationReorder<MutationPieceUpdate>, io?: Server) {
	let returnedError: unknown | Error | undefined

	const { result: reorderedPieces, error: reorderError } = await mutations.reorder(payload)

	if (reorderError) returnedError = reorderError

	if (!reorderError && Array.isArray(reorderedPieces)) {
		if (io) {
			io.emit('pieces:update', { action: 'update', pieces: reorderedPieces })
		}

		try {
			await sendPartUpdateToCore(reorderedPieces[0].partId)
		} catch (error) {
			console.error(error)
			returnedError = error instanceof Error ? error : new Error(String(error))
		}
	}

	return { result: returnedError === undefined ? reorderedPieces : undefined, error: returnedError }
}

async function handleDeletePiece(payload: MutationPieceDelete) {
	{
		let returnedError: unknown | Error | undefined

		const { result: document } = await mutations.read({ id: payload.id })
		const { error: deleteError } = await mutations.delete(payload)

		if (deleteError) returnedError = deleteError

		if (!deleteError && document && !Array.isArray(document)) {
			try {
				await sendPartUpdateToCore(document.partId)
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}

		return {
			result: returnedError === undefined ? true : undefined,
			error: returnedError,
			// The local deletion is what the UI must reflect — a projection failure
			// after commit must not suppress the invalidation.
			committed: deleteError === undefined
		}
	}
}

export async function handleCloneSetPiece(payload: MutationPieceCloneFromParToPart) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: cloneError } = await mutations.cloneFromPartToPart(payload)

		if (cloneError) returnedError = cloneError

		if (result) {
			try {
				await sendPartUpdateToCore(payload.toPartId)
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}

		return { result, error: returnedError }
	}
}

function normalizeGraphicAttributesForExport(
	payload: Piece['payload'] | undefined
): Record<string, unknown> {
	const attributes: Record<string, unknown> = { ...(payload ?? {}) }

	const sourceText = trimSourceText(attributes.source)
	const sourceEnabled = resolveSourceEnabled(attributes.sourceEnabled, sourceText)

	delete attributes.sourceEnabled

	// Only send a non-empty source when the toggle is on (avoids an empty on-air pill).
	if (!sourceEnabled || !sourceText) {
		delete attributes.source
	} else {
		attributes.source = sourceText
	}

	return attributes
}

/** Default cover-frame cut (ms) — matches blueprints `WIPE_CUT_POINT_MS`. */
const DEFAULT_WIPE_CUT_POINT_MS = 380

/**
 * Editorial wipe cut point from RE payload `cutPoint` (ms), else the blueprints default.
 * Always export an explicit number so Sofie ingest / blueprints never fall back silently.
 */
function resolveWipeCutPointMsForExport(payload: Piece['payload'] | undefined): number {
	const raw = payload?.cutPoint
	if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
		return Math.floor(raw)
	}
	if (typeof raw === 'string' && raw.trim() !== '') {
		const parsed = Number(raw)
		if (Number.isFinite(parsed) && parsed >= 0) {
			return Math.floor(parsed)
		}
	}
	return DEFAULT_WIPE_CUT_POINT_MS
}

const EXPORT_CLIP_PAYLOAD_KEYS = ['fileName', 'iluFile'] as const
/** Overall ceiling for export-time media probes (includes the fs.stat before ffprobe). */
const EXPORT_PROBE_TIMEOUT_MS = 8_000

/**
 * Export the probed source length, never a stale payload copy. NAS media is the
 * source of truth for media; when the file cannot be probed, omit the length so
 * blueprints cannot freeze at the wrong frame.
 */
export async function mutatePieceForExportWithProbedSourceDuration(
	piece: Piece,
	probeDurationSeconds: (
		relativePath: string
	) => Promise<number | undefined> = probeRelativeMediaDurationSeconds
): Promise<MutatedPiece> {
	const clipPath = EXPORT_CLIP_PAYLOAD_KEYS.map((key) => piece.payload?.[key]).find(
		(value): value is string => typeof value === 'string' && value.trim() !== ''
	)?.trim()

	if (!clipPath) {
		return mutatePieceForExport(piece)
	}

	// Bound the whole probe: a stalled NAS mount can leave fs.stat pending
	// forever, which would otherwise block part exports from reaching Sofie.
	const seconds = await Promise.race([
		probeDurationSeconds(clipPath).catch(() => undefined),
		new Promise<undefined>((resolve) => {
			const timer = setTimeout(() => resolve(undefined), EXPORT_PROBE_TIMEOUT_MS)
			timer.unref?.()
		})
	])
	const payload = { ...(piece.payload ?? {}) }
	if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
		payload.sourceDuration = Math.round(seconds * 1000)
	} else {
		delete payload.sourceDuration
	}
	return mutatePieceForExport({ ...piece, payload })
}

export function mutatePieceForExport(piece: Piece): MutatedPiece {
	const objectTime = piece.start ?? 0
	const attributes: MutatedPiece['attributes'] = {
		...normalizeGraphicAttributesForExport(piece.payload),
		adlib: false,
		skip: Boolean(piece.skip),
		editorChecked: Boolean(piece.editorChecked)
	}

	// Word timings are editor-only (cue placement); keep them out of every Core ingest.
	delete attributes.transcript

	if (piece.pieceType === 'headline') {
		delete attributes.iluPrerendered
		delete attributes.bypass
		delete attributes.sourceEnabled
		delete attributes.source
	}

	if (piece.pieceType === 'wipe') {
		attributes.cutPoint = resolveWipeCutPointMsForExport(piece.payload)
	}

	return {
		id: piece.id,
		name: piece.name,
		objectType: piece.pieceType,
		objectTime,
		duration: piece.duration ?? undefined,
		clipName: undefined,
		skip: Boolean(piece.skip),
		attributes,
		position: undefined
	}
}

/**
 * gfx/subtitles plays the playing clip's translated lines in time with its speech. Optional:
 * any failure (bad saved data, unreachable NAS, re-cut file) omits the cues, never the story.
 */
async function subtitleCuesJson(
	piece: Piece,
	pieces: Piece[],
	exported: Promise<MutatedPiece[]>
): Promise<string | undefined> {
	try {
		const source = subtitleSourceForPiece(piece, pieces)
		if (!source) return undefined
		// Runs alongside the duration probes (not after them), so a stalled NAS costs one timeout.
		const current = await Promise.race([
			fs.stat(resolveMediaAbsolutePath(source.path)).catch(() => undefined),
			new Promise<undefined>((resolve) => {
				const timer = setTimeout(() => resolve(undefined), EXPORT_PROBE_TIMEOUT_MS)
				timer.unref?.()
			})
		])
		if (!isSameMediaVersion(source, current)) return undefined
		// The probed length the clip itself exports, so cue cut-off matches playback — only when it was
		// probed from the transcribed file (the probe prefers fileName over e.g. a transcribed iluFile).
		const probedPath = EXPORT_CLIP_PAYLOAD_KEYS.map((key) => source.piece.payload?.[key]).find(
			(value): value is string => typeof value === 'string' && value.trim() !== ''
		)?.trim()
		const sourceDuration =
			probedPath === source.path ? (await exported)[pieces.indexOf(source.piece)].attributes.sourceDuration : undefined
		const cues = subtitleCues(piece, source, sourceDuration)
		return cues.length ? JSON.stringify(cues) : undefined
	} catch (error) {
		console.warn(`Subtitle cues for piece ${piece.id} skipped:`, error)
		return undefined
	}
}

export async function getMutatedPiecesFromPart(partId: string): Promise<MutatedPiece[]> {
	// Same contract as the segment/part reads above it: a failed read must never
	// become an empty piece list inside a full-state publish — recovery would
	// acknowledge a story missing its pieces.
	const { result: pieces, error } = await mutations.read({ partId: partId })
	if (error) throw error

	if (pieces && Array.isArray(pieces)) {
		// Keep skipped pieces so duration / script-mode math can see `skip` (Sofie export filters later).
		const exported = Promise.all(pieces.map((piece) => mutatePieceForExportWithProbedSourceDuration(piece)))
		// Awaited (and rethrown) below; this only stops a rejection during a pending cue stat from crashing Node.
		exported.catch(() => undefined)
		const cues = await Promise.all(
			pieces.map((piece) => (piece.pieceType === 'subtitles' && !piece.skip ? subtitleCuesJson(piece, pieces, exported) : undefined))
		)
		const mutated = await exported
		cues.forEach((json, index) => {
			if (json) mutated[index].attributes.cues = json
		})
		return mutated
	}

	return []
}
