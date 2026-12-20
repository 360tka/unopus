import {
	DBPart,
	IpcOperationType,
	MutationPartCreate,
	MutationPartDelete,
	MutationPartRead,
	MutationPartUpdate,
	MutatedPart,
	Part,
	MutationPartMove,
	MutationReorder,
	MutationRundownDelete,
	MutationPartCopy,
	MutationPartCopyResult,
	MutationPartCloneFromSegmentToSegment,
	TypeManifestEntity,
	type DefaultPieceTemplate,
	type TypeManifest
} from '../interfaces'
import { needsVolumeOverrides } from '../pieceVolumeDefaults'
import { readPieceVolumeDefaults } from '../pieceVolumeDefaultsStore'
import { mutations as typeManifestMutations, resolveManifestId } from './typeManifests'
import {
	findTypeManifest,
	getPartIngestType,
	pieceNameFromManifest
} from '../manifestMaterialize'
import { db } from '../db'
import { v4 as uuid } from 'uuid'
import { coreHandler } from '../coreHandler'
import { getMutatedPiecesFromPart } from './pieces'
import { mutations as rundownMutations } from './rundowns'
import { enqueueCoreSend } from './coreWriteQueue'
import {
	mutations as segmentsMutations,
	sendSegmentDiffToCore,
	markSegmentStale,
	deferSegmentUntilPublished,
	moveWouldCreateDependencyCycle,
	releaseDependencyObligation,
	segmentPublishIsDeferred,
	wakeReleasedSources
} from './segments'
import { spliceReorder } from '../util'
import { mutations as piecesMutations } from './pieces'
import { Server, Socket } from 'socket.io'
import { recordEntityEdit } from '../auth/authStore'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import type { SessionUser } from '../auth/types'
import {
	resolveEffectiveIluDurationMode,
	resolvePartOnAirDuration,
	resolvePieceOnAirDuration
} from '../storyDuration'
import { syncStoryDurationsForPart, broadcastStoryDurationSync } from '../storyDurationSync'
import { readApplicationSettingsSync } from '../settingsResolver'
import { resolveAutoNextForExport, resolveForcedAutoNext } from '../forcedAutoNext'
import { encodeJsonMergePatchClears } from '../jsonMergePatch'

function partExcludedFromSofie(part: Part): boolean {
	return Boolean(part.float || part.skip)
}

type PartMutationOptions = {
	editorScriptCps?: number | null
	/** Relocation only: the part document arrives with its saved timing — never recalculate it. */
	skipDurationSync?: boolean
}

async function mutatePart(part: Part): Promise<MutatedPart> {
	const { result: partTypeManifests } = await typeManifestMutations.read({
		entityType: TypeManifestEntity.Part
	})
	const partManifestList = Array.isArray(partTypeManifests) ? partTypeManifests : []
	const partManifest = findTypeManifest(partManifestList, part.partType)
	const ingestType = getPartIngestType(part, partManifest)

	const settings = readApplicationSettingsSync()
	const rawPieces = await getMutatedPiecesFromPart(part.id)
	const durationPieces = rawPieces.map((piece) => ({
		duration: piece.duration ?? undefined,
		pieceType: piece.objectType,
		skip: Boolean(piece.skip),
		payload: piece.attributes
	}))
	const durationMode = resolveEffectiveIluDurationMode(
		part.durationMode,
		settings?.iluDurationMode
	)
	// Always resolve (do not short-circuit on stored duration): script-driven
	// parts prefer CPS and AUTO SYN prefers linked media over stale On air.
	// No fallback to raw part.duration — resolver already returns valid stored
	// values and must leave zero/negative durations as undefined for Sofie.
	const effectivePartDuration = part.skip
		? undefined
		: resolvePartOnAirDuration(
				{
					duration: part.duration ?? undefined,
					script: part.script,
					partType: part.partType,
					skip: part.skip,
					durationMode: part.durationMode
				},
				durationPieces,
				{ scriptCps: settings?.scriptCps, defaultDurationMode: settings?.iluDurationMode }
			)

	const pieces = rawPieces
		.filter((piece) => !piece.skip)
		.map((piece) => ({
			...piece,
			duration:
				resolvePieceOnAirDuration(
					{
						duration: piece.duration ?? undefined,
						pieceType: piece.objectType,
						skip: piece.skip,
						payload: piece.attributes
					},
					effectivePartDuration
				) ?? (piece.duration ?? undefined)
		}))

	const { result: pieceTypeManifests } = await typeManifestMutations.read({
		entityType: TypeManifestEntity.Piece
	})
	const pieceManifestList = Array.isArray(pieceTypeManifests) ? pieceTypeManifests : []
	const forcedAutoNext = resolveForcedAutoNext(
		[...partManifestList, ...pieceManifestList],
		part,
		rawPieces
			.filter((piece) => !piece.skip)
			.map((piece) => ({ pieceType: piece.objectType, skip: piece.skip })),
		effectivePartDuration
	).forced
	const wantsAutoNext = resolveAutoNextForExport({
		partType: part.partType,
		durationMode,
		forcedAutoNext,
		pieceTypes: rawPieces.filter((piece) => !piece.skip).map((piece) => piece.objectType),
		skip: part.skip,
		float: part.float
	})

	// Drop any stored/imported autoNext so manual / until-next-take cannot leak it
	// (AUTO off always means no autoNext, even when duration is set).
	const payloadWithoutAutoNext = { ...(part.payload ?? {}) }
	delete payloadWithoutAutoNext.autoNext

	return {
		externalId: part.id,
		name: part.name,
		rank: part.rank,
		payload: {
			...payloadWithoutAutoNext,
			segmentId: part.segmentId,
			externalId: part.id,
			rank: part.rank,
			name: part.name,
			type: ingestType,
			float: part.float || Boolean(part.skip),
			skip: Boolean(part.skip),
			editorChecked: Boolean(part.editorChecked),
			...(wantsAutoNext ? { autoNext: true } : {}),
			script: part.script,
			duration: effectivePartDuration,

			pieces
		}
	}
}

async function sendPartDiffToCore(oldPart: Part, newPart: Part) {
	const rd = await rundownMutations.read({ id: newPart.rundownId })
	if (rd.result && !Array.isArray(rd.result) && rd.result.sync === false) {
		return
	}
	const segment = await segmentsMutations.read({ id: newPart.segmentId })
	if (segment.result && !Array.isArray(segment.result) && segment.result.float === true) {
		return
	}

	const wasExcluded = partExcludedFromSofie(oldPart)
	const isExcluded = partExcludedFromSofie(newPart)
	// Serialized with every other Core write; the payload is built inside the
	// queued task so it carries the committed truth at execution time, not at
	// call time — a full-segment replay can never overwrite this with older state.
	// Fire-and-forget per historical behavior, but failures are observed: a
	// rejected write marks the owning segment stale so recovery republishes the
	// full state, and the rejection never floats unhandled.
	const observeFailure = (promise: Promise<unknown>) =>
		promise.catch((error) => {
			console.error('Part write to Core failed — segment marked for recovery', error)
			markSegmentStale(newPart.rundownId, newPart.segmentId)
		})
	// Publication payloads are built from state re-read inside the queued task:
	// a captured row can be stale by the time the write executes, and a part
	// deleted or excluded while the write queued must not be recreated in Core.
	const publishCurrentPart = async () => {
		const { result: current, error: readError } = await mutations.readOne(newPart.id)
		// readOne errors both when the row is gone and when the read itself fails.
		// A missing row after a committed edit means the part was deleted — quiet
		// no-op. Anything else proves nothing, so it must surface: observeFailure
		// marks the segment stale and recovery republishes the truth.
		if (!current) {
			if (readError && !/not found/i.test(readError.message)) throw readError
			return
		}
		if (current.float || current.skip) return
		await coreHandler.core.coreMethods.dataPartUpdate(current.rundownId, current.segmentId, await mutatePart(current))
	}
	if (wasExcluded && !isExcluded) {
		// Restored from float/skip — push a fresh update into Sofie.
		void observeFailure(enqueueCoreSend(publishCurrentPart))
	} else if (!wasExcluded && isExcluded) {
		void observeFailure(
			enqueueCoreSend(() =>
				coreHandler.core.coreMethods.dataPartDelete(newPart.rundownId, newPart.segmentId, newPart.id)
			)
		)
	} else if (!wasExcluded && !isExcluded) {
		void observeFailure(enqueueCoreSend(publishCurrentPart))
	}
}

export const mutations = {
	async create(
		payload: MutationPartCreate,
		options?: PartMutationOptions
	): Promise<{ result?: Part; error?: Error }> {
		const { result: partTypeManifests } = await typeManifestMutations.read({
			entityType: TypeManifestEntity.Part
		})

		const partTypeManifestList = Array.isArray(partTypeManifests) ? partTypeManifests : []

		const defaultPartType = partTypeManifestList[0]?.id
		if (!defaultPartType) {
			return { error: new Error('No part type manifests exist') }
		}
		const payloadHasType = payload.partType && payload.partType !== ''

		let resolvedPartType = defaultPartType
		if (payloadHasType) {
			const matchedPartType = resolveManifestId(String(payload.partType), partTypeManifestList)
			if (!matchedPartType) {
				return { error: new Error(`Invalid part type: ${payload.partType}`) }
			}
			resolvedPartType = matchedPartType
		}

		const partManifest = findTypeManifest(partTypeManifestList, resolvedPartType)
		const ingestType = getPartIngestType(
			{ partType: resolvedPartType } as Part,
			partManifest
		)

		const segmentParts: Part | Part[] | undefined = (
			await mutations.read({ segmentId: payload.segmentId })
		).result

		const partsLength: number = Array.isArray(segmentParts)
			? segmentParts.length
			: segmentParts
				? 1
				: 0

		const id = payload.id || uuid()
		const document: Partial<MutationPartCreate> = {
			...payload,
			partType: payloadHasType ? resolvedPartType : defaultPartType,
			payload: {
				...payload.payload,
				type: ingestType
			},
			rank: payload.rank ?? partsLength
		}
		delete document.playlistId
		delete document.rundownId
		delete document.segmentId
		delete document.presetPieces

		if (!payload.rundownId || !payload.segmentId)
			return { error: new Error('Missing rundown or segment id') }

		// Resolve preset pieces and check the site volume overrides are readable before any write,
		// so a fault fails the create instead of leaving a partial part.
		let presetTemplates: DefaultPieceTemplate[] | undefined
		let pieceManifestList: TypeManifest[] = []
		if (payload.fromPreset) {
			presetTemplates =
				payload.presetPieces !== undefined ?
					payload.presetPieces
				:	findTypeManifest(partTypeManifestList, document.partType as string)?.defaultPieces
			if (presetTemplates?.length) {
				const { result: pieceTypeManifests, error: pieceManifestError } =
					await typeManifestMutations.read({ entityType: TypeManifestEntity.Piece })
				if (pieceManifestError) return { error: pieceManifestError }
				pieceManifestList = Array.isArray(pieceTypeManifests) ? pieceTypeManifests : []
				// An empty pieceType is fine: piece create resolves it to the default type.
				const unknown = presetTemplates.find(
					(t) => !t.optional && t.pieceType && !findTypeManifest(pieceManifestList, t.pieceType)
				)
				if (unknown) return { error: new Error(`Invalid piece type: ${unknown.pieceType}`) }
				try {
					if (
						presetTemplates.some(
							(t) =>
								!t.optional &&
								needsVolumeOverrides(findTypeManifest(pieceManifestList, t.pieceType), t.payload)
						)
					) {
						readPieceVolumeDefaults()
					}
				} catch (e) {
					console.error(e)
					return { error: e as Error }
				}
			}
		}

		try {
			const stmt = db.prepare(`
				INSERT INTO parts (id,playlistId,rundownId,segmentId,document)
				VALUES (?,?,?,?,json(?));
			`)

			const result = stmt.run(
				id,
				payload.playlistId || null,
				payload.rundownId,
				payload.segmentId,
				JSON.stringify(document)
			)
			if (result.changes === 0) throw new Error('No rows were inserted')

			const { result: part, error: readError } = await this.readOne(id)
			if (readError || !part) return { error: readError ?? new Error('Failed to read part') }

			if (payload.fromPreset) {
				const templates = presetTemplates

				if (templates?.length) {
					for (const template of templates) {
						if (template.optional) continue

						const pieceManifest = findTypeManifest(pieceManifestList, template.pieceType)
						const resolvedPieceType = pieceManifest?.id ?? template.pieceType

						const { result: createdPiece, error: pieceError } = await piecesMutations.create({
							playlistId: part.playlistId,
							rundownId: part.rundownId,
							segmentId: part.segmentId,
							partId: part.id,
							name: template.name ?? pieceNameFromManifest(pieceManifest, 'New piece'),
							pieceType: resolvedPieceType,
							// Only the template's own values: piece create derives the defaults itself.
							payload: { ...(template.payload ?? {}) },
							start: 0
						})
						if (pieceError || !createdPiece) {
							// Don't leave a half-built preset: remove the part and the pieces made so far.
							const { error: cleanupError } = await this.delete({ id: part.id })
							// An overlapping projection may already have published it; let recovery reconcile Core.
							markSegmentStale(part.rundownId, part.segmentId)
							const error =
								pieceError ?? new Error(`Failed to materialize preset piece: ${template.pieceType}`)
							if (!cleanupError) return { error }
							return {
								error: new Error(
									`${error.message}. The incomplete part could not be removed (${cleanupError.message}); delete it before retrying.`
								)
							}
						}
					}
				}
			}

			if (!options?.skipDurationSync) {
				try {
					await syncStoryDurationsForPart(part.id, {
						editorScriptCps: options?.editorScriptCps
					})
				} catch (error) {
					console.error('Failed to sync story durations for new part', part.id, error)
					return { error: error instanceof Error ? error : new Error(String(error)) }
				}
			}

			const { result: syncedPart } = await this.readOne(part.id)
			return { result: syncedPart ?? part }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	/**
	 * Copy an existing Part.
	 *
	 * This function creates a new `Part` record by duplicating the data of an existing one.
	 * If a `segmentId` is provided, the cloned part will be created inside that target segment.
	 * If no `segmentId` is given, the cloned part will be created within the same segment
	 * as the source part.
	 *
	 * @async
	 * @param {Object} payload - The clone parameters.
	 * @param {string} payload.id - The ID of the source part to clone.
	 * @param {string} [payload.segmentId] - Optional target segment ID where the cloned part should be placed.
	 * @returns {Promise<{ result?: MutationPartCopyResult; error?: Error }>}
	 * Returns an object containing either the newly cloned `Part` and it's newly cloned `Piece`s (`result`)
	 * or an `Error` (`error`) if the operation fails.
	 */
	async createPartCopy(payload: MutationPartCopy, options?: PartMutationOptions) {
		{
			let returnedError: unknown | Error | undefined
			let result: MutationPartCopyResult | undefined

			const { result: sourcePart, error: partReadError } = await mutations.readOne(payload.id)

			if (partReadError || !sourcePart) returnedError = partReadError
			else {
				let targetSegmentId = payload.segmentId || sourcePart.segmentId
				let targetPlaylistId = sourcePart.playlistId
				let targetRundownId = sourcePart.rundownId

				try {
					// If a segmentId was passed, read its metadata for the new part
					if (payload.segmentId && payload.segmentId !== sourcePart.segmentId) {
						const { result: targetSegment, error: partError } = await segmentsMutations.readOne(
							payload.segmentId
						)
						if (partError || !targetSegment)
							throw partError || new Error('Target segment not found')

						targetPlaylistId = targetSegment.playlistId
						targetRundownId = targetSegment.rundownId
					}

					const { result: newPart, error: createError } = await mutations.create(
						{
							...sourcePart,
							playlistId: targetPlaylistId,
							rundownId: targetRundownId,
							segmentId: targetSegmentId,
							name: `${sourcePart.name}${!payload.preserveName ? ' Copy' : ''}`,
							id: undefined,
							presetPieces: []
						},
						options
					)

					if (!newPart) {
						console.error(createError)
						throw new Error('Could not create new part while copying.')
					}
					const copiedPieces = await piecesMutations.cloneFromPartToPart({
						fromPartId: sourcePart.id,
						toPartId: newPart.id
					})

					if (copiedPieces.error) {
						// The destination is already committed — remove it rather than
						// leave a piece-less copy behind; retrying then starts clean.
						// The original error always wins, but a failed cleanup must be visible.
						const originalError = copiedPieces.error
						console.error(originalError)
						try {
							const { error: cleanupError } = await mutations.delete({ id: newPart.id })
							if (cleanupError) {
								console.error('Failed to clean up incomplete copied part', newPart.id, cleanupError)
							}
							// A projection overlapping the copy may already have published
							// the partial destination — recovery must reconcile whatever
							// Core saw, same as the move rollback.
							markSegmentStale(newPart.rundownId, newPart.segmentId)
						} catch (cleanupError) {
							console.error('Failed to clean up incomplete copied part', newPart.id, cleanupError)
						}
						throw originalError
					}

					try {
						await syncStoryDurationsForPart(newPart.id, {
							editorScriptCps: options?.editorScriptCps
						})
					} catch (error) {
						console.error('Failed to sync story durations for copied part', newPart.id, error)
						throw error instanceof Error ? error : new Error(String(error))
					}

					const { result: newPartResult, error: _resultReadError } = await mutations.readOne(
						newPart.id
					)

					if (createError) returnedError = createError
					else
						result =
							copiedPieces.result && newPartResult
								? { part: newPartResult, pieces: copiedPieces.result }
								: undefined
				} catch (e) {
					returnedError = e
				}
			}

			return { result: !returnedError ? result : undefined, error: returnedError }
		}
	},
	// TODO: add an optional argument to keep the original name
	async cloneFromSegmentToSegment({
		fromSegmentId,
		toSegmentId
	}: MutationPartCloneFromSegmentToSegment): Promise<{ result?: Part[]; error?: Error }> {
		try {
			const { result: fromSegment } = await segmentsMutations.readOne(fromSegmentId)
			const { result: toSegment } = await segmentsMutations.readOne(toSegmentId)

			if (!fromSegment || !toSegment) {
				throw new Error('Either the source or target Part was not found')
			}

			const { result: sourcePartsResult } = await mutations.read({ segmentId: fromSegmentId })
			const sourceParts = Array.isArray(sourcePartsResult)
				? sourcePartsResult
				: sourcePartsResult
					? [sourcePartsResult]
					: []
			if (sourceParts) {
				return {
					result: (
						await Promise.all(
							sourceParts.map(async (part) => {
								return await mutations.createPartCopy({
									id: part.id,
									segmentId: toSegment.id,
									rundownId: toSegment.rundownId,
									preserveName: true
								})
							})
						)
					).map((p) => {
						if (p.error) throw p.error
						return p.result?.part as Part
					})
				}
			} else {
				throw new Error(`Couldn't find source parts`)
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async move(
		sourcePart: Part,
		targetPart: Part,
		targetIndex: number,
		sourceRevision: { partDocument: string; pieceDocuments: string[] }
	): Promise<{ result?: Part; error?: Error }> {
		try {
			const { result: targetPartsResult } = await mutations.read({
				segmentId: targetPart.segmentId
			})

			const targetParts = Array.isArray(targetPartsResult)
				? targetPartsResult
				: targetPartsResult
					? [targetPartsResult]
					: []

			const sortedTargetParts = [...targetParts].sort((a, b) => a.rank - b.rank)

			const prev = sortedTargetParts[targetIndex - 1]
			const next = sortedTargetParts[targetIndex]

			let rank: number

			if (prev && next) rank = (prev.rank + next.rank) / 2
			else if (prev) rank = prev.rank + 1
			else if (next) rank = next.rank / 2
			else rank = 1

			const addNewPart = await mutations.create({
				...sourcePart,
				rundownId: targetPart.rundownId,
				playlistId: targetPart.playlistId,
				segmentId: targetPart.segmentId,
				rank,
				script: sourcePart.script,
				partType: sourcePart.partType,
				duration: sourcePart.duration,
				durationMode: sourcePart.durationMode,
				id: uuid(),
				// Preserve saved custom payload fields — create still normalizes the
				// ingest type on top, and an empty source payload behaves as before.
				payload: { ...(sourcePart.payload ?? {}) },
				presetPieces: []
			},
			{ skipDurationSync: true })

			if (!addNewPart.result) {
				throw new Error('Could not create new part while cloning.')
			}

			const cloneResult = await piecesMutations.cloneFromPartToPart({
				fromPartId: sourcePart.id,
				toPartId: addNewPart.result.id
			})

			// Never delete the source when the move could not complete — best-effort
			// cleanup of the piece-less (or partially filled) new part instead.
			const cleanupNewPart = async () => {
				try {
					const { error: cleanupError } = await mutations.delete({ id: addNewPart.result!.id })
					if (cleanupError) console.error('Failed to clean up incomplete moved part', cleanupError)
					// A projection overlapping the move may already have published the
					// tentative copy. The rollback removes it locally but cannot unpublish
					// — mark the destination so recovery reconciles whatever Core saw.
					markSegmentStale(addNewPart.result!.rundownId, addNewPart.result!.segmentId)
				} catch (cleanupError) {
					console.error('Failed to clean up incomplete moved part', cleanupError)
				}
			}

			if (cloneResult.error) {
				console.error(cloneResult.error)
				await cleanupNewPart()
				throw new Error('Copying the pieces into the moved part failed')
			}

			// No duration resync here: move is a pure relocation. The cloned pieces
			// carry the exact timing the saving editor left behind — recalculating
			// at the moving editor's reading rate could overwrite it, and the edit
			// path already maintains the script-timing invariant on every edit.
			// Atomic cutover: validate the complete saved revision (part and pieces)
			// and delete the source in one uninterruptible step. A concurrent save at
			// any point during relocation conflicts — refusing is safe because the
			// destination is rolled back and the editor reloads local truth.
			const { error: deleteError, conflict } = await mutations.deleteIfRevisionUnchanged({
				id: sourcePart.id,
				expectedPartDocument: sourceRevision.partDocument,
				expectedPieceDocuments: sourceRevision.pieceDocuments
			})
			if (conflict) {
				await cleanupNewPart()
				throw new Error('The source part was edited while moving — please retry')
			}
			if (deleteError) {
				// The source survived — roll back the destination copy so exactly one
				// copy of the story remains, and report the move as refused.
				console.error(deleteError)
				await cleanupNewPart()
				throw deleteError
			}

			// Return the part captured at creation — the cutover already committed.
			// Re-reading here could fail operationally and misreport a committed move
			// as refused, inviting a retry that duplicates the story.
			return { result: addNewPart.result }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async readOne(id: string): Promise<{ result?: Part; error?: Error }> {
		try {
			const stmt = db.prepare(`
					SELECT *
					FROM parts
					WHERE id = ?
					LIMIT 1;
				`)

			const document = stmt.get(id) as DBPart | undefined
			if (!document) {
				return { error: new Error(`Part with id ${id} not found`) }
			}

			return {
				result: {
					...JSON.parse(document.document),
					id: document.id,
					playlistId: document.playlistId,
					rundownId: document.rundownId,
					segmentId: document.segmentId
				}
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async read(
		payload: Partial<MutationPartRead>
	): Promise<{ result?: Part | Part[]; error?: Error }> {
		if (payload && payload.id) {
			return this.readOne(payload.id)
		}

		let query = `
    SELECT *
    FROM parts
  `
		const args: (string | number)[] = []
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
		if (payload.rank !== null && payload.rank !== undefined) {
			conditions.push(`JSON_EXTRACT(document, '$.rank') = ?`)
			args.push(payload.rank)
		}

		if (conditions.length > 0) {
			query += `\nWHERE ${conditions.join(' AND ')}` // Join conditions with AND
		}

		try {
			const stmt = db.prepare(query)

			const documents = stmt.all(...args) as unknown as DBPart[]

			return {
				result: documents.map((d) => ({
					...JSON.parse(d.document),
					id: d.id,
					playlistId: d.playlistId,
					rundownId: d.rundownId,
					segmentId: d.segmentId
				}))
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async update(payload: MutationPartUpdate): Promise<{ result?: Part; error?: Error }> {
		const update = encodeJsonMergePatchClears(
			{
				...payload,
				id: null,
				playlistId: null,
				rundownId: null,
				segmentId: null
			} as Record<string, unknown>,
			['duration', 'durationMode']
		)

		try {
			const stmt = db.prepare(`
				UPDATE parts
				SET playlistId = ?, segmentId = ?, document = (SELECT json_patch(parts.document, json(?)) FROM parts WHERE id = ?)
				WHERE id = ?;
			`)

			const result = stmt.run(
				payload.playlistId || null,
				payload.segmentId || null,
				JSON.stringify(update),
				payload.id,
				payload.id
			)
			if (result.changes === 0) {
				throw new Error('No rows were updated')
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
	}: MutationReorder<MutationPartUpdate>): Promise<{ result?: Part | Part[]; error?: Error }> {
		try {
			const { result, error } = await this.read({
				segmentId: element.segmentId,
				rundownId: element.rundownId
			})

			if (error) throw error
			if (result && (!('length' in result) || result?.length < 2))
				throw new Error('An error occurred when getting parts from the database during reorder.')

			const safeTargetIndex: number = Math.max(
				0,
				Math.min((result as Part[]).length - 1, targetIndex)
			)

			const partsInRankOrder = (result as Part[]).sort((partA, partB) => partA.rank - partB.rank)
			const reorderedParts = spliceReorder(partsInRankOrder, sourceIndex, safeTargetIndex)

			db.exec('BEGIN;')
			try {
				const updateStmt = db.prepare(`
				UPDATE parts
				SET playlistId = ?, segmentId = ?, document = (SELECT json_patch(parts.document, json(?)) FROM parts WHERE id = ?)
				WHERE id = ?;
			`)

				reorderedParts.forEach((part, index) => {
					updateStmt.run(
						part.playlistId || null,
						part.segmentId || null,
						// update rank based on array order
						JSON.stringify({ ...part, rank: index }),
						part.id,
						part.id
					)
				})

				db.exec('COMMIT;')
			} catch (transactionError) {
				console.error(transactionError)
				db.exec('ROLLBACK;')
				throw transactionError
			}

			const { result: updatedParts, error: updatedPartserror } = await this.read({
				segmentId: element.segmentId,
				rundownId: element.rundownId
			})

			if (updatedPartserror) throw updatedPartserror

			return { result: updatedParts }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	// Validate the source revision (part + pieces) and delete it atomically.
	// node:sqlite is synchronous, so a single await-free function cannot
	// interleave with another writer — the revision check and the delete are
	// effectively one atomic step. Full-document comparison covers name, timing,
	// and every piece, not just selected fields.
	async deleteIfRevisionUnchanged(payload: {
		id: string
		expectedPartDocument: string
		expectedPieceDocuments: string[]
	}): Promise<{ error?: Error; conflict?: boolean }> {
		try {
			db.exec('BEGIN TRANSACTION')
			try {
				// Raw-text comparison: both sides are the stored document strings, so
				// serialization order or formatting can never cause a false conflict.
				const partRow = db.prepare('SELECT document FROM parts WHERE id = ?').get(payload.id) as
					| { document: string }
					| undefined
				const partUnchanged = partRow && partRow.document === payload.expectedPartDocument

				// Both lists are captured with the same ORDER BY id query — already in
				// a deterministic id order, so element-wise comparison needs no sort.
				const pieceRows = db
					.prepare('SELECT document FROM pieces WHERE partId = ? ORDER BY id')
					.all(payload.id) as { document: string }[]
				const currentPieces = pieceRows.map((row) => row.document)
				const expectedPieces = payload.expectedPieceDocuments
				const piecesUnchanged =
					currentPieces.length === expectedPieces.length &&
					currentPieces.every((document, index) => document === expectedPieces[index])

				if (!partUnchanged || !piecesUnchanged) {
					db.exec('ROLLBACK')
					return { conflict: true }
				}

				db.prepare('DELETE FROM pieces WHERE partId = ?').run(payload.id)
				db.prepare('DELETE FROM parts WHERE id = ?').run(payload.id)
				db.exec('COMMIT')
				return {}
			} catch (transactionError) {
				try {
					db.exec('ROLLBACK')
				} catch {
					// ignore rollback errors when no transaction is open
				}
				throw transactionError
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async delete(payload: MutationPartDelete): Promise<{ error?: Error }> {
		try {
			db.exec('BEGIN TRANSACTION')

			db.prepare('DELETE FROM pieces WHERE partId = ?').run(payload.id)
			db.prepare('DELETE FROM parts WHERE id = ?').run(payload.id)

			db.exec('COMMIT')

			return {}
		} catch (e) {
			console.error(e)
			try {
				db.exec('ROLLBACK')
			} catch {
				// ignore rollback errors when no transaction is open
			}
			return { error: e as Error }
		}
	}
}

export function registerPartsHandlers(socket: Socket, io: Server) {
	socket.on('parts', async (action, payload, callback) => {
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
					const { result, error, materialized } = await handlePartCreate(payload, io, editor)
					if (materialized && result) {
						const piecesResult = await piecesMutations.read({ rundownId: result.rundownId })
						io.emit('pieces:update', {
							action: 'update',
							pieces: piecesResult.result
						})
					}
					// Same contract as copy and move: a raw Error JSON-serializes to `{}`.
					callback(
						result ?? {
							error: error instanceof Error ? error.message : String(error ?? 'Part create failed')
						}
					)
				}
				break
			case IpcOperationType.Copy:
				{
					const editor = (socket as AuthenticatedSocket).data.user
					const { result, error } = await handleCopyPart(payload, editor)
					io.emit('pieces:update', {
						action: 'update',
						pieces: result?.pieces
					})
					// Same contract as move: a raw Error JSON-serializes to `{}`, which the
					// editor cannot tell apart from a copied Part.
					callback(
						result?.part ?? {
							error: error instanceof Error ? error.message : String(error ?? 'Part copy failed'),
						}
					)
				}
				break
			case IpcOperationType.Move:
				{
					const { result, error } = await handlePartMove(payload)
					// Errors must reach the editor in a distinguishable shape — a raw Error
					// JSON-serializes to `{}`, which the editor cannot tell apart from a Part.
					callback(
						result ?? {
							error: error instanceof Error ? error.message : String(error ?? 'Part move failed'),
						}
					)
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
					const { result, error } = await handlePartUpdate(
						payload,
						(socket as AuthenticatedSocket).data.user,
						io
					)
					callback(result || error)
				}
				break
			case IpcOperationType.Reorder:
				{
					const { result, error } = await handlePartReorder(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Delete:
				{
					const { result, error } = await handlePartDelete(payload, io)
					callback(result || error)
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}

async function handlePartCreate(payload: MutationPartCreate, io?: Server, editor?: SessionUser) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: createError } = await mutations.create(payload, {
			editorScriptCps: editor?.scriptCps
		})

		if (createError) returnedError = createError

		if (result && !returnedError && io) {
			broadcastStoryDurationSync(io, result.id)
		}

		if (result && !partExcludedFromSofie(result)) {
			const { result: rundown } = await rundownMutations.read({ id: result.rundownId })
			if (rundown && !Array.isArray(rundown) && rundown.sync) {
				try {
					await enqueueCoreSend(async () => {
						const { result: syncedPart } = await mutations.readOne(result.id)
						const partForExport = syncedPart ?? result
						await coreHandler.core.coreMethods.dataPartCreate(
							result.rundownId,
							result.segmentId,
							await mutatePart(partForExport)
						)
					})
				} catch (error) {
					console.error(error)
					markSegmentStale(result.rundownId, result.segmentId)
					returnedError = error
				}
			}
		}

		return { result, error: returnedError, materialized: payload.fromPreset === true }
	}
}
async function handleCopyPart(payload: MutationPartCopy, editor?: SessionUser) {
	let returnedError: unknown | Error | undefined

	const { result, error: cloneError } = await mutations.createPartCopy(payload, {
		editorScriptCps: editor?.scriptCps
	})

	if (cloneError) returnedError = cloneError

	if (result) {
		try {
			const { result: targetSegment } = await segmentsMutations.readOne(result.part.segmentId)

			if (targetSegment) {
				const published = await sendSegmentDiffToCore(targetSegment, targetSegment)
				if (!published && segmentPublishIsDeferred(targetSegment.id)) {
					// The copy is committed locally and queued behind a move dependency —
					// not a failure, but air state lags: warn without un-committing.
					// An intentional no-op (floated segment) stays silent.
					result.part = {
						...result.part,
						coreSyncWarning:
							'Part copied, but publishing to Sofie Core is deferred behind an earlier move — the on-air rundown may be out of date until the next successful sync.',
					} as typeof result.part
				}
			} else throw new Error('Cannot find the target segment to send to Core while copying part.')
		} catch (error) {
			console.error(error)
			returnedError = error
		}
	}

	return { result, error: returnedError }
}
async function handlePartUpdate(
	payload: MutationPartUpdate,
	editor: AuthenticatedSocket['data']['user'],
	io?: Server
) {
	{
		let returnedError: unknown | Error | undefined

		const { result: document } = await mutations.read({ id: payload.id })
		const { result, error: updateError } = await mutations.update(payload)

		if (updateError) returnedError = updateError

		if (result) {
			try {
				await syncStoryDurationsForPart(result.id, {
					editorScriptCps: editor?.scriptCps
				})
				if (io) broadcastStoryDurationSync(io, result.id)
			} catch (error) {
				console.error('Failed to sync story durations for part', result.id, error)
				returnedError = error instanceof Error ? error : new Error(String(error))
			}
		}

		const { result: syncedPart } =
			result && !returnedError ? await mutations.readOne(result.id) : { result: undefined }

		if (document && 'id' in document && syncedPart && !returnedError) {
			try {
				recordEntityEdit('part', syncedPart.id, editor)
			} catch (error) {
				console.error('Failed to record entity edit for part', syncedPart.id, error)
			}
			try {
				await sendPartDiffToCore(document, syncedPart)
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}

		return { result: syncedPart ?? result, error: returnedError }
	}
}
async function handlePartMove(payload: MutationPartMove) {
	// TODO: Maybe this should be handled inside Sofie?
	let returnedError: unknown | Error | undefined
	let returnedResult: Part | undefined

	try {
		const { sourcePart, targetPart, targetIndex } = payload
		// Read the source atomically — node:sqlite is synchronous, so this one
		// await-free block cannot interleave with another writer. The parsed
		// document the destination is built from and the raw revision the cutover
		// validates against are therefore the same saved version; any save after
		// this instant conflicts at cutover and the move is refused.
		const sourceRevision = (() => {
			const row = db.prepare('SELECT * FROM parts WHERE id = ? LIMIT 1').get(sourcePart.id) as DBPart | undefined
			if (!row) return undefined
			const pieceRows = db
				.prepare('SELECT document FROM pieces WHERE partId = ? ORDER BY id')
				.all(sourcePart.id) as { document: string }[]
			return {
				document: {
					...JSON.parse(row.document),
					id: row.id,
					playlistId: row.playlistId,
					rundownId: row.rundownId,
					segmentId: row.segmentId
				} as Part,
				partDocument: row.document,
				pieceDocuments: pieceRows.map((pieceRow) => pieceRow.document)
			}
		})()
		if (!sourceRevision) throw new Error(`Part with id ${sourcePart.id} not found`)
		const document = sourceRevision.document
		const { result: target, error: targetError } = await mutations.readOne(targetPart.id)
		if (targetError) throw targetError

		if (document && target) {
			let { result: sourceSegment } = await segmentsMutations.readOne(document.segmentId)
			let { result: targetSegment } = await segmentsMutations.readOne(target.segmentId)

			// A move whose destination is itself waiting on this source would close a
			// dependency cycle — a swap mid-outage has no publish order that keeps
			// both stories on air. Refuse before committing; the operator retries
			// once recovery has published the first move.
			// Gated on the same condition as registration below: a move into a floated
			// destination never registers a dependency, so no cycle can exist either —
			// rejecting it would be a false positive.
			if (
				sourceSegment &&
				targetSegment &&
				sourceSegment.id !== targetSegment.id &&
				!targetSegment.float &&
				moveWouldCreateDependencyCycle(document.segmentId, target.segmentId)
			) {
				throw new Error('Cannot move here while the rundown is resynchronizing — please retry shortly')
			}
			// The dependency is registered BEFORE the local commit: a projection of
			// the source that runs in the commit/registration gap could otherwise
			// omit the story before the destination publishes. If the move fails or
			// conflicts, exactly this registration is rolled back. A floated
			// destination never publishes — but it also never carries the story on
			// air, so retiring the source needs no protection there.
			const crossSegment =
				sourceSegment && targetSegment && sourceSegment.id !== targetSegment.id && !targetSegment.float
			const dependencySeq = crossSegment
				? deferSegmentUntilPublished(sourceSegment!.id, targetSegment!.id, sourceSegment!.rundownId)
				: 0
			// Relocate from the authoritative saved rows — the client drag payload is a
			// snapshot that can be stale (another editor may have saved timing since).
			const { result, error } = await mutations.move(document, target, targetIndex, {
				partDocument: sourceRevision.partDocument,
				pieceDocuments: sourceRevision.pieceDocuments
			})
			if (error) {
				if (dependencySeq && releaseDependencyObligation(sourceSegment!.id, targetSegment!.id, dependencySeq)) {
					// The rolled-back obligation was the source's last: anything it held
					// back can publish now instead of waiting for unrelated activity.
					// Fire-and-forget — the wake is itself recovery, a later edit
					// retries it if this one fails.
					void wakeReleasedSources([sourceSegment!.id]).catch((wakeError) => {
						console.error('Failed to wake source after move rollback', wakeError)
					})
				}
				throw error
			}

			// The move is committed in SQLite at this point — keep the result even if a
			// Core segment update below fails, so the editor navigates to the real
			// destination instead of treating the relocated part as refused.
			returnedResult = result

			if (result && sourceSegment && targetSegment) {
				// Publish the latest segment state, not what was read before the move —
				// a concurrent rename/rank change or float toggle during the move must
				// not be overwritten by stale captured metadata.
				const { result: liveSourceSegment } = await segmentsMutations.readOne(document.segmentId)
				const { result: liveTargetSegment } = await segmentsMutations.readOne(target.segmentId)
				if (liveSourceSegment) sourceSegment = liveSourceSegment
				if (liveTargetSegment) targetSegment = liveTargetSegment

				// Destination first: if the second send fails, Core keeps the story in
				// both segments — a visible duplicate the operator can resolve — rather
				// than silently absent from air.
				let sendError: unknown
				let destinationPublished = false
				if (targetSegment.float) {
					// A floated destination intentionally carries nothing on air — the
					// story is benched, not failed. Nothing is owed, so the source can
					// retire immediately; this is not a deferral.
					destinationPublished = true
				} else {
					try {
						destinationPublished = await sendSegmentDiffToCore(targetSegment, targetSegment)
					} catch (error) {
						sendError = error
					}
				}
				if (destinationPublished) {
					try {
						const sourcePublished = await sendSegmentDiffToCore(sourceSegment, sourceSegment)
						if (!sourcePublished && !sourceSegment.float && segmentPublishIsDeferred(sourceSegment.id)) {
							// Deferred behind another in-flight move — not a failure, but
							// not converged either: same operator warning, retry preserved.
							// A floated or otherwise nothing-owed source stays silent.
							markSegmentStale(sourceSegment.rundownId, sourceSegment.id)
							sendError = sendError ?? new Error('Source segment publish deferred behind an earlier move')
						}
					} catch (error) {
						sendError = sendError ?? error
					}
				} else {
					// The destination did not go out — failed, or itself deferred behind
					// an earlier move. Either way the source retirement must wait: the
					// dependency registered above keeps it queued until the destination
					// carries the story. A silent deferral still means Core is behind,
					// so the operator gets the same warning as a plain failure.
					markSegmentStale(sourceSegment.rundownId, sourceSegment.id)
					sendError = sendError ?? new Error('Destination segment publish deferred behind an earlier move')
				}
				if (sendError) throw sendError
			} else throw new Error('Cannot find segments while cloning')
		}
	} catch (e) {
		console.error(e)
		returnedError = e
	}

	if (returnedResult && returnedError) {
		// The move committed in SQLite but a later step failed (e.g. Core delivery).
		// The operator must know air state can diverge — the warning rides the ack
		// as a transient field; it is never persisted.
		return {
			result: {
				...returnedResult,
				coreSyncWarning:
					'Part moved, but updating Sofie Core failed — the on-air rundown may be out of date until the next successful sync.',
			},
			error: returnedError,
		}
	}

	return { result: returnedResult, error: returnedError }
}
async function handlePartReorder(payload: MutationReorder<MutationPartUpdate>) {
	let returnedError: unknown | Error | undefined

	const { result: sourceDocument } = await mutations.read({ id: payload.element.id })
	const { result: reorderedParts, error: reorderError } = await mutations.reorder(payload)

	if (reorderError) returnedError = reorderError

	if (
		!reorderError &&
		sourceDocument &&
		!Array.isArray(sourceDocument) &&
		Array.isArray(reorderedParts)
	) {
		const { result: rundown } = await rundownMutations.read({ id: sourceDocument.rundownId })
		if (rundown && !Array.isArray(rundown) && rundown.sync) {
			try {
				const { result: segment, error: segmentError } = await segmentsMutations.readOne(
					sourceDocument.segmentId
				)
				// We need to update the entire segment, because otherwise core also reorders the parts in some cases.
				if (segment && !segmentError) {
					await sendSegmentDiffToCore(segment, segment)
				}
			} catch (error) {
				console.error(error)
				returnedError = error
			}
		}
	}

	return { result: returnedError === undefined ? reorderedParts : undefined, error: returnedError }
}
async function handlePartDelete(payload: MutationRundownDelete, io?: Server) {
	let returnedError: unknown | Error | undefined

	const { result: document } = await mutations.read({ id: payload.id })
	const { error: deleteError } = await mutations.delete(payload)

	if (deleteError) {
		returnedError = deleteError
	} else {
		// Invalidate list stats once the row is gone, even if the Core call below fails.
		io?.emit('parts:update', { action: 'update', parts: [] })
	}

	if (!deleteError && document && !Array.isArray(document) && !partExcludedFromSofie(document)) {
		const { result: rundown } = await rundownMutations.read({ id: document.rundownId })
		if (rundown && !Array.isArray(rundown) && rundown.sync) {
			try {
				await enqueueCoreSend(() =>
					coreHandler.core.coreMethods.dataPartDelete(document.rundownId, document.segmentId, document.id)
				)
			} catch (error) {
				console.error(error)
				markSegmentStale(document.rundownId, document.segmentId)
				returnedError = error
			}
		}
	}

	return { result: returnedError === undefined, error: returnedError }
}

export async function sendPartUpdateToCore(partId: string) {
	const { result } = await mutations.read({ id: partId })

	if (result && !Array.isArray(result) && !partExcludedFromSofie(result)) {
		const rd = await rundownMutations.read({ id: result.rundownId })
		if (rd.result && !Array.isArray(rd.result) && rd.result.sync === false) {
			return
		}
		const segment = await segmentsMutations.read({ id: result.segmentId })
		if (segment.result && !Array.isArray(segment.result) && segment.result.float === true) {
			return
		}

		await enqueueCoreSend(async () => {
			try {
				await coreHandler.core.coreMethods.dataPartUpdate(result.rundownId, result.segmentId, await mutatePart(result))
			} catch (error) {
				// A projection failure must recover exactly like a delivery failure —
				// never publish an incomplete payload, never lose the edit silently.
				markSegmentStale(result.rundownId, result.segmentId)
				throw error
			}
		})
	}
}

export async function getMutatedPartsFromSegment(segmentId: string): Promise<MutatedPart[]> {
	// A failed read must never become an empty part list — full-state segment
	// sends would publish the empty projection over a populated segment.
	const { result: parts, error } = await mutations.read({ segmentId })
	if (error) throw error

	if (parts && Array.isArray(parts)) {
		// Omit skip/float parts on full rundown sync — otherwise Sofie re-creates them
		// after Reload even though live toggle correctly dataPartDelete'd them.
		const active = parts.filter((part) => !partExcludedFromSofie(part))
		return await Promise.all(active.map(mutatePart))
	}

	return []
}
