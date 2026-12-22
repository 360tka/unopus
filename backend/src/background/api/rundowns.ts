import { broadcastStoryDurationSync, syncStoryDurationsForPart } from '../storyDurationSync.js'
import {
	DBRundown,
	IpcOperationType,
	MutationRundownCreate,
	MutationRundownDelete,
	MutationRundownRead,
	MutationRundownUpdate,
	MutatedRundown,
	Rundown,
	MutationRundownCopyResult,
	MutationRundownCopy
} from '../interfaces'
import { db } from '../db'
import { v4 as uuid } from 'uuid'
import { enqueueCoreSend } from './coreWriteQueue'
import {
	rundownPublishMustDefer,
	clearDependenciesFor,
	clearDependenciesForRundown,
	markRundownRepublishPending,
	clearRundownRepublishPending,
	currentDependencySeq,
	wakeReleasedSources
} from './segments'
import { coreHandler } from '../coreHandler'
import { getMutatedSegmentsFromRundown } from './segments'
import { mutations as partMutations } from './parts'
import { mutations as piecesMutations } from './pieces'
import { mutations as segmentsMutations } from './segments'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import { isValidIanaTimeZone, retimeTimestampToDate } from '../dailyGenerationTime'
import { normalizeRundownMediaFolderPath } from '../rundownMediaFolder.js'
import { getRundownClipsFolderPath, rebaseDatedClipPath } from '../media.js'


export async function mutateRundown(rundown: Rundown): Promise<MutatedRundown> {
	return {
		externalId: rundown.id,
		name: rundown.name,
		type: 'sofie-rundown-editor', // ?
		segments: await getMutatedSegmentsFromRundown(rundown.id),
		payload: {
			...(rundown.payload || {}),
			name: rundown.name,
			expectedStart: rundown.expectedStartTime,
			expectedEnd: rundown.expectedEndTime
		}
	}
}

/**
 * `updateOnly`: a follow-up refresh (presenter resync) — never falls back to create, so a
 * rundown Core removed or never received is not resurrected; a pending first sync creates it.
 */
export async function sendRundownDiffToCore(
	oldDocument: Rundown,
	newDocument: Rundown,
	options?: { updateOnly?: boolean }
) {
	const wasSynced = oldDocument.sync && !oldDocument.isTemplate
	const willSync = newDocument.sync && !newDocument.isTemplate

	if (wasSynced && !willSync) {
		// The rundown was synced, but now it should NOT be synced (so we delete it from core)
		// Obligations registered after this point belong to a newer lifecycle and
		// must survive this retirement.
		const seqAtPreparation = currentDependencySeq()
		let deleteResult
		try {
			deleteResult = await enqueueCoreSend(() => coreHandler.core.coreMethods.dataRundownDelete(oldDocument.id))
		} finally {
			// A destination in this rundown can never publish now — obligations toward
			// it are unsatisfiable regardless of whether the Core delete landed, and
			// the sources they hold must not stay blocked waiting for a publish that
			// will never come.
			const released = clearDependenciesForRundown(oldDocument.id, seqAtPreparation)
			if (released.length) await wakeReleasedSources(released)
		}
		return deleteResult
	} else if (!wasSynced && willSync) {
		// The rundown was not synced, but now it should be synced (so we create it in core)
		// The payload is built inside the queued task — execution-time truth.
		const released = await enqueueCoreSend(async () => {
			if (rundownPublishMustDefer(newDocument.id)) {
				// A source segment in this rundown is waiting on a destination elsewhere —
				// publishing now would omit the moved story from air entirely.
				markRundownRepublishPending(newDocument.id)
				return { result: undefined, released: [] as string[] }
			}
			const seqAtPreparation = currentDependencySeq()
			let result
			try {
				result = await coreHandler.core.coreMethods.dataRundownCreate(await mutateRundown(newDocument))
			} catch (error) {
				// Saved locally but never delivered — stay pending so the next wake
				// republishes instead of the rundown existing only on one side.
				markRundownRepublishPending(newDocument.id)
				throw error
			}
			return { result, released: clearDependenciesForRundown(newDocument.id, seqAtPreparation) }
		})
		// The wake enqueues its own work — awaiting it inside the task would deadlock
		// the chain behind itself. It runs only after this task has left the queue.
		if (released.released.length) await wakeReleasedSources(released.released)
		return released.result
	} else if (wasSynced && willSync) {
		// The rundown was synced and still should be synced (so we send an update to core)
		const released = await enqueueCoreSend(async () => {
			if (rundownPublishMustDefer(newDocument.id)) {
				markRundownRepublishPending(newDocument.id, options?.updateOnly)
				return { result: undefined, released: [] as string[] }
			}
			const seqAtPreparation = currentDependencySeq()
			const mutated = await mutateRundown(newDocument)
			let result
			try {
				result = await coreHandler.core.coreMethods.dataRundownUpdate(mutated)
			} catch (updateError) {
				if (options?.updateOnly) throw updateError
				// Core rejects updates for rundowns it never received — a first sync
				// deferred behind a move dependency wakes into exactly this path, and
				// without the fallback it would fail forever. Mirrors the segment-level
				// update/create pattern.
				try {
					result = await coreHandler.core.coreMethods.dataRundownCreate(mutated)
				} catch {
					markRundownRepublishPending(newDocument.id, options?.updateOnly)
					throw updateError
				}
			}
			return { result, released: clearDependenciesForRundown(newDocument.id, seqAtPreparation) }
		})
		if (released.released.length) await wakeReleasedSources(released.released)
		return released.result
	}
}

export const mutations = {
	async create(payload: MutationRundownCreate): Promise<{ result?: Rundown; error?: Error }> {
		const id = payload.id || uuid()
		let mediaFolderPath: string | undefined
		try {
			mediaFolderPath = normalizeRundownMediaFolderPath(payload.mediaFolderPath)
		} catch (error) {
			return { error: error instanceof Error ? error : new Error(String(error)) }
		}
		const document: Partial<MutationRundownCreate> = {
			...payload,
			mediaFolderPath,
			sync: false
		}
		if (mediaFolderPath === undefined) delete document.mediaFolderPath
		delete document.id
		delete document.playlistId

		try {
			const stmt = db.prepare(`
				INSERT INTO rundowns (id,playlistId,document)
				VALUES (?,?,json(?));
			`)

			const result = stmt.run(id, payload.playlistId || null, JSON.stringify(document))
			if (result.changes === 0) throw new Error('No rows were inserted')

			return this.readOne(id)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	/**
	 * Copy an existing Rundown.
	 *
	 * This function creates a new `Rundown` record by duplicating the data of an existing one.
	 *
	 * @async
	 * @param {Object} payload - The clone parameters.
	 * @param {string} payload.id - The ID of the source part to clone.
	 * @returns {Promise<{ result?: MutationRundownCopyResult; error?: Error }>}
	 * Returns an object containing either the newly cloned `Rundown`, it's `Segment`s, `Part`s and `Piece`s (`result`)
	 * or an `Error` (`error`) if the operation fails.
	 */
	async createRundownCopy(payload: MutationRundownCopy) {
		{
			let returnedError: unknown | Error | undefined
			let result: MutationRundownCopyResult | undefined

			const { result: sourceRundown, error: rundownReadError } = await mutations.readOne(payload.id)

			if (rundownReadError || !sourceRundown) returnedError = rundownReadError
			else {
				let createdCopyId: string | undefined
				try {
					if (payload.targetDate !== undefined && !isValidYyyyMmDd(payload.targetDate)) {
						throw new Error(`Invalid targetDate "${payload.targetDate}"`)
					}
					const trimmedZone = payload.targetTimeZone?.trim()
					if (trimmedZone !== undefined && trimmedZone !== '' && !isValidIanaTimeZone(trimmedZone)) {
						throw new Error(`Invalid targetTimeZone "${payload.targetTimeZone}"`)
					}
					const targetTimeZone = trimmedZone || undefined

					const now = new Date()
					const targetDate =
						payload.targetDate ??
						`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
							now.getDate()
						).padStart(2, '0')}`
					const createArgs = {
						...sourceRundown,
						name: getNewRundownName(sourceRundown, {
							preserveName: false,
							fromTemplate: sourceRundown.isTemplate,
							targetDate
						}),
						isTemplate: sourceRundown.isTemplate && (payload.preserveTemplate ?? false),
						id: undefined,
						attemptId: payload.attemptId,
						idempotencyKey: payload.idempotencyKey
					}
					if (!payload.attemptId) delete createArgs.attemptId
					if (!payload.idempotencyKey) delete createArgs.idempotencyKey

					if (sourceRundown.isTemplate) {
						// Template-generated rundowns always use the broadcast-date clips folder.
						delete createArgs.mediaFolderPath
						// Generating from a template lands on the generation date (server-local
						// today for manual copies), keeping the template's time-of-day.
						if (sourceRundown.expectedStartTime !== undefined) {
							createArgs.expectedStartTime = retimeTimestampToDate(
								sourceRundown.expectedStartTime,
								targetDate,
								targetTimeZone
							)
						}
						if (sourceRundown.expectedEndTime !== undefined) {
							// Preserve the template's duration rather than dumping the end on
							// the same date — a show ending after midnight keeps ending next day.
							createArgs.expectedEndTime =
								sourceRundown.expectedStartTime !== undefined &&
								createArgs.expectedStartTime !== undefined
									? createArgs.expectedStartTime +
										(sourceRundown.expectedEndTime - sourceRundown.expectedStartTime)
									: retimeTimestampToDate(
											sourceRundown.expectedEndTime,
											targetDate,
											targetTimeZone
										)
						}
					}

					const { result: newRundown, error: createError } = await mutations.create(createArgs)

					if (!newRundown) {
						console.error(createError)
						throw new Error('Could not create new Rundown while copying.')
					}
					createdCopyId = newRundown.id
					const copiedSegments = await segmentsMutations.cloneFromRundownToRundown({
						fromRundownId: sourceRundown.id,
						toRundownId: newRundown.id
					})

					if (copiedSegments.error) {
						throw new Error('Copying the segments into the rundown failed')
					}

					// Generating a show from a template moves its clips to the show's day; duplicating
					// a template (copy stays a template) keeps its reference clips as they are.
					if (sourceRundown.isTemplate && !createArgs.isTemplate) {
						await rebaseTemplateClipsToRundownDay(newRundown.id)
					}

					const { result: partsResult, error: partsResultReadError } = await partMutations.read({
						rundownId: newRundown.id
					})
					const { result: piecesResult, error: piecesResultReadError } = await piecesMutations.read(
						{
							segmentId: newRundown.id
						}
					)

					if (createError || piecesResultReadError || partsResultReadError)
						returnedError = createError || piecesResultReadError || partsResultReadError
					else
						result =
							copiedSegments.result && partsResult && piecesResult && newRundown
								? {
										rundown: newRundown,
										segments: copiedSegments.result,
										parts: Array.isArray(partsResult) ? partsResult : [partsResult],
										pieces: Array.isArray(piecesResult) ? piecesResult : [piecesResult]
									}
								: undefined
				} catch (e) {
					returnedError = e
				}

				if (returnedError && createdCopyId) {
					// A read or clone failure mid-copy must not leave a partial copy
					// behind — the operator was told it failed. Best-effort: the
					// rundown delete cascades to every copied segment, part, piece.
					try {
						await mutations.delete({ id: createdCopyId })
					} catch (cleanupError) {
						console.error('Failed to roll back partial rundown copy', cleanupError)
					}
				}
			}
			return { result: !returnedError ? result : undefined, error: returnedError }
		}
	},
	async readOne(id: string): Promise<{ result?: Rundown; error?: Error }> {
		try {
			const stmt = db.prepare(`
					SELECT *
					FROM rundowns
					WHERE id = ?
					LIMIT 1;
				`)

			const document = stmt.get(id) as DBRundown | undefined
			if (!document) {
				return { error: new Error(`Rundown with id ${id} not found`) }
			}

			return {
				result: {
					...JSON.parse(document.document),
					id: document.id,
					playlistId: document.playlistId
				}
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async read(
		payload: Partial<MutationRundownRead>
	): Promise<{ result?: Rundown | Rundown[]; error?: Error }> {
		if (payload && payload.id) {
			return this.readOne(payload.id)
		} else {
			try {
				const stmt = db.prepare(`
							SELECT *
							FROM rundowns
						`)

				const documents = stmt.all() as unknown as DBRundown[]

				return {
					result: documents.map((d) => ({
						...JSON.parse(d.document),
						id: d.id,
						playlistId: d.playlistId
					}))
				}
			} catch (e) {
				console.error(e)
				return { error: e as Error }
			}
		}
	},
	async update(payload: MutationRundownUpdate): Promise<{ result?: Rundown; error?: Error }> {
		const { result: existingRundown, error: existingReadError } = await this.readOne(payload.id)
		if (existingReadError || !existingRundown) {
			return { error: existingReadError ?? new Error(`Rundown with id ${payload.id} not found`) }
		}
		if (payload.isTemplate && !existingRundown.isTemplate && existingRundown.idempotencyKey) {
			return { error: new Error('A generated rundown cannot be set as a template') }
		}
		const hasIdempotencyKey = Object.prototype.hasOwnProperty.call(payload, 'idempotencyKey')
		if (
			existingRundown.idempotencyKey &&
			hasIdempotencyKey &&
			payload.idempotencyKey !== existingRundown.idempotencyKey
		) {
			return { error: new Error('A generated rundown idempotency key cannot be changed') }
		}

		let normalizedMediaFolderPath: string | undefined
		try {
			normalizedMediaFolderPath = normalizeRundownMediaFolderPath(payload.mediaFolderPath)
		} catch (error) {
			return { error: error instanceof Error ? error : new Error(String(error)) }
		}
		const hasMediaFolderPath = Object.prototype.hasOwnProperty.call(payload, 'mediaFolderPath')
		const update = {
			...payload,
			// null is a JSON merge-patch delete; an omitted property must stay omitted.
			...(hasMediaFolderPath ? { mediaFolderPath: normalizedMediaFolderPath ?? null } : {}),
			id: null,
			playlistId: null
		}

		try {
			const idempotencyKeyGuard = hasIdempotencyKey
				? `AND (
					json_extract(rundowns.document, '$.idempotencyKey') IS NULL
					OR json_extract(rundowns.document, '$.idempotencyKey') = ''
					OR json_extract(rundowns.document, '$.idempotencyKey') = ?
				)`
				: ''
			const templateGuard = payload.isTemplate
				? `AND (
					json_extract(rundowns.document, '$.isTemplate') = 1
					OR json_extract(rundowns.document, '$.idempotencyKey') IS NULL
					OR json_extract(rundowns.document, '$.idempotencyKey') = ''
				)`
				: ''
			const stmt = db.prepare(`
				UPDATE rundowns
				SET playlistId = ?, document = (SELECT json_patch(rundowns.document, json(?)) FROM rundowns WHERE id = ?)
				WHERE id = ?
				${idempotencyKeyGuard}
				${templateGuard};
			`)

			const params = [payload.playlistId || null, JSON.stringify(update), payload.id, payload.id]
			if (hasIdempotencyKey) params.push(payload.idempotencyKey ?? null)
			const result = stmt.run(...params)
			if (result.changes === 0) {
				const { result: currentRundown } = await this.readOne(payload.id)
				if (
					currentRundown?.idempotencyKey &&
					hasIdempotencyKey &&
					payload.idempotencyKey !== currentRundown.idempotencyKey
				) {
					return { error: new Error('A generated rundown idempotency key cannot be changed') }
				}
				if (payload.isTemplate && currentRundown?.idempotencyKey && !currentRundown.isTemplate) {
					return { error: new Error('A generated rundown cannot be set as a template') }
				}
				throw new Error('No rows were updated')
			}

			return this.readOne(payload.id)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async delete(payload: MutationRundownDelete): Promise<{ error?: Error }> {
		// Only roll back a transaction this call actually opened: rolling back when
		// BEGIN failed would end a transaction owned by someone else, and a failed
		// delete left unrolled poisons every later write on this connection.
		let transactionOpen = false
		try {
			db.exec('BEGIN TRANSACTION')
			transactionOpen = true

			db.prepare('DELETE FROM pieces WHERE rundownId = ?').run(payload.id)
			db.prepare('DELETE FROM parts WHERE rundownId = ?').run(payload.id)
			db.prepare('DELETE FROM segments WHERE rundownId = ?').run(payload.id)
			// Clear daily-generation reservations pointing at this rundown so the
			// template is treated as not-generated for the day again.
			db.prepare('DELETE FROM dailyGenerations WHERE rundownId = ?').run(payload.id)
			db.prepare('DELETE FROM rundowns WHERE id = ?').run(payload.id)

			db.exec('COMMIT')
			transactionOpen = false

			return {}
		} catch (e) {
			console.error(e)
			if (transactionOpen) {
				try {
					db.exec('ROLLBACK')
				} catch (rollbackError) {
					console.error(rollbackError)
				}
			}
			return { error: e as Error }
		}
	}
}

export function registerRundownsHandlers(socket: Socket, io: Server) {
	socket.on('rundowns', async (action, payload, callback) => {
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
					const { result, error } = await handleCreateRundown(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Copy:
				{
					const { result, error } = await handleCopyRundown(payload)
					io.emit('segments:update', {
						action: 'update',
						pieces: result?.segments
					})
					io.emit('parts:update', {
						action: 'update',
						pieces: result?.parts
					})
					io.emit('pieces:update', {
						action: 'update',
						pieces: result?.pieces
					})
					callback(result?.rundown || error)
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
					const { result, error } = await handleUpdateRundown(payload, io)
					// Errors must be serialized explicitly: Error.message is not enumerable.
					callback({
						result,
						error:
							error === undefined
								? undefined
								: error instanceof Error
									? error.message
									: String(error)
					})
				}
				break
			case IpcOperationType.Delete:
				{
					const { committed, error } = await handleDeleteRundown(payload)
					// Errors must be serialized explicitly: Error.message is not enumerable.
					callback({
						result: committed,
						error:
							error === undefined
								? undefined
								: error instanceof Error
									? error.message
									: String(error)
					})
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}

async function handleCreateRundown(payload: MutationRundownCreate) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: createError } = await mutations.create(payload)

		if (createError) returnedError = createError

		if (result && result.sync) {
			try {
				await enqueueCoreSend(async () => coreHandler.core.coreMethods.dataRundownCreate(await mutateRundown(result)))
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}

		return { result, error: returnedError }
	}
}
async function handleCopyRundown(payload: MutationRundownCopy) {
	let returnedError: unknown | Error | undefined

	const { result, error: cloneError } = await mutations.createRundownCopy(payload)

	if (cloneError) returnedError = cloneError

	return { result, error: returnedError }
}
async function handleUpdateRundown(payload: MutationRundownUpdate, io?: Server) {
	{
		let returnedError: unknown | Error | undefined

		const { result: document } = await mutations.read({ id: payload.id })
		const { result, error: updateError } = await mutations.update(payload)

		if (updateError) returnedError = updateError

		// Publish the save right away, from the snapshot it just wrote — the same ordering as
		// any other save, so sync on/off and deletes reconcile exactly as before.
		if (document && 'id' in document && result) {
			try {
				await sendRundownDiffToCore(document, result)
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}

		// New presenter = new CPS: recompute stored script times, then push them to Core.
		// Any save that carries presenterId also recomputes, so re-saving retries a failed resync.
		if (
			document &&
			'id' in document &&
			result &&
			((document.presenterId ?? null) !== (result.presenterId ?? null) ||
				Object.prototype.hasOwnProperty.call(payload, 'presenterId'))
		) {
			try {
				await resyncRundownStoryDurations(result.id, io)
			} catch (error) {
				// Other parts may have committed new durations — still publish them below.
				console.error('Failed to resync story durations after presenter change', error)
				returnedError = error
			}
			try {
				// The resync took a while: send the rundown as it is now. (current, current) can
				// only update a still-synced rundown — never create or delete; a rundown that
				// was deleted or unsynced meanwhile is left to the save/delete that did it.
				const { result: current, error: readError } = await mutations.readOne(result.id)
				if (current) await sendRundownDiffToCore(current, current, { updateOnly: true })
				else if (readError && !/not found/i.test(readError.message)) throw readError
			} catch (error) {
				console.error('Failed to publish resynced durations', error)
				returnedError ??= error
			}
		}

		// Other tabs keep rundown docs in their store — push the saved one (presenter, times, name).
		// Re-read: a later save may have landed while this one waited on resync / Core.
		// The sender gets the same latest copy, falling back to its own save if the re-read fails.
		const latest = result ? ((await mutations.readOne(result.id)).result ?? result) : undefined
		if (latest && io) io.emit('rundowns:update', latest)

		return { result: latest, error: returnedError }
	}
}
async function handleDeleteRundown(payload: MutationRundownDelete) {
	{
		const { result: document, error: readError } = await mutations.read({ id: payload.id })
		// Without the document there is no sync state, no captured segment list, no
		// obligation cleanup — committing the delete now would strand obligations
		// and skip Core removal silently. Refuse; the operator can retry.
		if (!document && readError) {
			return { committed: false, error: readError instanceof Error ? readError : new Error(String(readError)) }
		}
		// Captured before the rows go: obligations toward this rundown's segments
		// become unsatisfiable the moment the delete commits, and the segments
		// themselves are no longer there to identify them afterward.
		let segmentRows: { id: string }[] = []
		if (document && 'id' in document) {
			try {
				segmentRows = db.prepare('SELECT id FROM segments WHERE rundownId = ?').all(payload.id) as {
					id: string
				}[]
			} catch (error) {
				// Without the segment list the obligation cleanup cannot run — the
				// delete must not proceed half-protected. Report it in the shape the
				// socket listener acknowledges.
				console.error(error)
				return { committed: false, error: error instanceof Error ? error : new Error(String(error)) }
			}
		}
		// Captured before the rows go: registrations arriving after this point can
		// only belong to a recreated lifecycle and must survive the cleanup.
		const seqAtPreparation = currentDependencySeq()
		const { error: deleteError } = await mutations.delete(payload)

		let coreError: unknown | Error | undefined
		if (document && 'id' in document && !deleteError && document.sync) {
			try {
				await enqueueCoreSend(() => coreHandler.core.coreMethods.dataRundownDelete(document.id))
			} catch (error) {
				console.error(error)
				coreError = error
			}
		}

		if (!deleteError) clearRundownRepublishPending(payload.id)
		if (!deleteError && segmentRows.length) {
			// Regardless of the Core outcome: no segment in this rundown can ever
			// publish again, so the sources they held back must be released and woken.
			const released = segmentRows.flatMap((row) => clearDependenciesFor(row.id, seqAtPreparation))
			if (released.length) await wakeReleasedSources([...new Set(released)])
		}

		// `committed` tracks the database delete only: once the rows are gone the
		// client must drop the entry even when the Core delete failed, otherwise the
		// store keeps a zombie the backend no longer knows about.
		return { committed: deleteError === undefined, error: deleteError ?? coreError }
	}
}

/**
 * A template's clip paths still point at the date folder they were picked from.
 * Move them to the generated rundown's own clips folder (same filename), so
 * fixed-name clips (HEADLINE1–3) wait for today's file instead of showing
 * yesterday's as ready.
 */
export async function rebaseTemplateClipsToRundownDay(rundownId: string): Promise<void> {
	const dayFolder = getRundownClipsFolderPath(rundownId)
	const { result, error } = await piecesMutations.read({ rundownId })
	if (error) throw error
	const pieces = Array.isArray(result) ? result : result ? [result] : []
	for (const piece of pieces) {
		const changed: Record<string, string> = {}
		for (const [key, value] of Object.entries(piece.payload ?? {})) {
			const rebased = rebaseDatedClipPath(value, dayFolder)
			if (rebased !== undefined && rebased !== value) changed[key] = rebased
		}
		if (Object.keys(changed).length === 0) continue
		const { error: updateError } = await piecesMutations.update({ ...piece, payload: changed })
		if (updateError) throw updateError
	}
}

/** Recompute and broadcast stored story/piece durations for every part of a rundown. */
async function resyncRundownStoryDurations(rundownId: string, io?: Server): Promise<void> {
	const partIds = db.prepare(`SELECT id FROM parts WHERE rundownId = ?`).all(rundownId) as Array<{ id: string }>
	let firstError: unknown
	// Keep going past a failing part so one bad story doesn't strand the rest on the old CPS.
	for (const { id } of partIds) {
		try {
			await syncStoryDurationsForPart(id)
			if (io) broadcastStoryDurationSync(io, id)
		} catch (error) {
			firstError ??= error
		}
	}
	if (firstError) throw firstError
}

/**
 * A presenter's reading speed (or role) changed: recompute every rundown they
 * present and resend it to Core so on-air times match the editor.
 */
export async function resyncRundownsForPresenter(userId: string, io?: Server): Promise<void> {
	// The id lives in its own column — stored documents don't carry it.
	const rows = db
		.prepare(`SELECT id FROM rundowns WHERE json_extract(document, '$.presenterId') = ?`)
		.all(userId) as Array<{ id: string }>
	for (const { id } of rows) {
		try {
			await resyncRundownStoryDurations(id, io)
		} catch (error) {
			// Other parts may have committed new durations — still publish them below.
			console.error(`Failed to resync rundown ${id} after presenter change`, error)
		}
		try {
			// Re-read after the resync: sync may have been switched off meanwhile, and a
			// stale "synced" snapshot would push the rundown back into Core.
			const { result: current } = await mutations.readOne(id)
			if (current) await sendRundownDiffToCore(current, current, { updateOnly: true })
		} catch (error) {
			console.error(`Failed to publish resynced rundown ${id}`, error)
		}
	}
}

/** True when `value` is a real calendar date in strict YYYY-MM-DD form. */
function isValidYyyyMmDd(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const parsed = new Date(`${value}T00:00:00Z`)
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function getNewRundownName(
	sourceRundown: Rundown,
	payload: { preserveName?: boolean; fromTemplate?: boolean; targetDate?: string }
) {
	if (payload.fromTemplate) {
		// From template → append date (dd.mm.yy), sliced from the YYYY-MM-DD
		// generation date so daily clones name the day in dailyCloneTimezone.
		const date =
			payload.targetDate ??
			(() => {
				const now = new Date()
				return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
					now.getDate()
				).padStart(2, '0')}`
			})()
		return `${sourceRundown.name} ${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(2, 4)}`
	}

	if (!payload.preserveName) {
		// Not preserving name → append ' Copy'
		return `${sourceRundown.name} Copy`
	}

	// Preserve original name
	return sourceRundown.name
}
