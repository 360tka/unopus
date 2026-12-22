import {
	DBSegment,
	IpcOperationType,
	MutationSegmentCreate,
	MutationSegmentDelete,
	MutationSegmentRead,
	MutationSegmentUpdate,
	MutatedSegment,
	Segment,
	MutationReorder,
	MutationSegmentCopy,
	MutationSegmentCopyResult,
	MutationSegmentCloneFromRundownToRundown,
	MutationSegmentsRead,
	MutationRundownCopyResult,
	Part,
	Piece,
	TypeManifestEntity
} from '../interfaces'
import { db } from '../db'
import { v4 as uuid } from 'uuid'
import { coreHandler } from '../coreHandler'
import { getMutatedPartsFromSegment } from './parts'
import { mutations as rundownMutations, sendRundownDiffToCore } from './rundowns'
import { enqueueCoreSend } from './coreWriteQueue'
import { mutations as partMutations } from './parts'
import { mutations as pieceMutations } from './pieces'
import { spliceReorder } from '../util'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import { mutations as typeManifestMutations, resolveManifestId } from './typeManifests'
import {
	findTypeManifest,
	getPartIngestType
} from '../manifestMaterialize'

async function mutateSegment(segment: Segment): Promise<MutatedSegment> {
	return {
		externalId: segment.id,
		name: segment.name,
		rank: segment.rank,
		payload: {
			...segment.payload,
			name: segment.name,
			rank: segment.rank,
			type: segment.segmentType
		},
		parts: await getMutatedPartsFromSegment(segment.id)
	}
}

/** Returns the error when the cleanup itself failed. */
function deleteFailedPresetSegment(segmentId: string): Error | undefined {
	try {
		db.exec('BEGIN TRANSACTION')
		db.prepare('DELETE FROM pieces WHERE segmentId = ?').run(segmentId)
		db.prepare('DELETE FROM parts WHERE segmentId = ?').run(segmentId)
		db.prepare('DELETE FROM segments WHERE id = ?').run(segmentId)
		db.exec('COMMIT')
	} catch (error) {
		try {
			db.exec('ROLLBACK')
		} catch {}
		console.error('Failed to clean up partial preset segment', segmentId, error)
		return error as Error
	}
}

// Segments whose last Core send failed, per rundown, revisioned so a success
// can never clear a NEWER failure's marker. In-memory best-effort convergence:
// any later successful send in the same rundown flushes the rest — full-state
// diffs make each resend self-healing. Not durable across restarts; re-ingest
// remains the manual fallback.
const staleCoreSegments = new Map<string, Map<string, number>>()
let staleSegmentRevisionCounter = 0

// Source segment → destination segments that must be published first, each
// stamped with the registration sequence. Created at move cutover: no state of
// the source may reach Core until every destination carries its story, or a
// story vanishes from air. A source can owe several destinations when multiple
// stories leave it before the first one publishes. The sequence numbers exist
// because a successful publish only covers obligations registered before its
// payload was built — a dependency created while the write was in flight must
// survive that success.
const segmentPublishDependencies = new Map<string, Map<string, number>>()
// The source's rundown captured at registration: membership checks must not
// depend on reading the source itself, because a failed read is exactly the
// case the guard exists for — and it must fail closed only for its own
// rundown, never for unrelated ones.
const dependencySourceRundowns = new Map<string, string>()
let dependencySeqCounter = 0

export function deferSegmentUntilPublished(
	sourceSegmentId: string,
	destinationSegmentId: string,
	sourceRundownId: string
): number {
	if (sourceSegmentId === destinationSegmentId) return 0
	const destinations = segmentPublishDependencies.get(sourceSegmentId) ?? new Map<string, number>()
	// Always advance: a second story moving along the same edge while the first
	// publish is in flight must not be covered by that publish's acknowledgement.
	destinations.set(destinationSegmentId, ++dependencySeqCounter)
	segmentPublishDependencies.set(sourceSegmentId, destinations)
	dependencySourceRundowns.set(sourceSegmentId, sourceRundownId)
	return destinations.get(destinationSegmentId)!
}

// Whether a false publish result means "held back by a move dependency" (the
// caller should warn) rather than "nothing was owed" (floated/no-op — silent).
export function segmentPublishIsDeferred(segmentId: string): boolean {
	return segmentPublishDependencies.has(segmentId)
}

export function currentDependencySeq(): number {
	return dependencySeqCounter
}

// Undo a registration whose move never committed — only the exact obligation
// instance (by sequence), so overlapping registrations survive.
export function releaseDependencyObligation(sourceSegmentId: string, destinationSegmentId: string, seq: number): boolean {
	const destinations = segmentPublishDependencies.get(sourceSegmentId)
	if (!destinations || destinations.get(destinationSegmentId) !== seq) return false
	destinations.delete(destinationSegmentId)
	if (!destinations.size) {
		segmentPublishDependencies.delete(sourceSegmentId)
		dependencySourceRundowns.delete(sourceSegmentId)
		// The source may hold a deferred publish that was waiting on exactly this
		// obligation — the caller must wake it or it sits stale until unrelated
		// activity happens to flush it.
		return true
	}
	return false
}

// A full-rundown publish carries every segment of that rundown — obligations
// whose source AND destination both live in it are satisfied atomically. But a
// source inside the publish whose destination lives elsewhere would have its
// post-move state published while the story never arrived: the whole publish
// must wait rather than omit the story from air.
export function rundownPublishMustDefer(rundownId: string): boolean {
	for (const [source, destinations] of segmentPublishDependencies) {
		// Membership comes from the registration-time capture: a failed read must
		// fail closed for the source's own rundown only, and a source registered
		// elsewhere can never block this rundown no matter what its probe says.
		if (dependencySourceRundowns.get(source) !== rundownId) continue
		const sourceProbe = probeSegmentRaw(source)
		// An unreadable source proves nothing — publishing could still omit its
		// moved story, so the publish must wait rather than gamble.
		if (sourceProbe.state === 'error') return true
		if (sourceProbe.state !== 'ok' || sourceProbe.segment.rundownId !== rundownId) continue
		for (const destination of destinations.keys()) {
			const destProbe = probeSegmentRaw(destination)
			if (destProbe.state !== 'ok' || destProbe.segment.rundownId !== rundownId) return true
		}
	}
	return false
}

// After a successful full-rundown publish: release every obligation whose
// destination lives in that rundown (the story is now on air there), bounded
// by the preparation sequence. Returns released sources for waking.
export function clearDependenciesForRundown(rundownId: string, seqAtPreparation: number): string[] {
	const released = new Set<string>()
	for (const [source, destinations] of [...segmentPublishDependencies]) {
		for (const [destination, seq] of [...destinations]) {
			if (seq > seqAtPreparation) continue
			const destProbe = probeSegmentRaw(destination)
			if (destProbe.state !== 'ok' || destProbe.segment.rundownId !== rundownId) continue
			destinations.delete(destination)
		}
		if (!destinations.size) {
			segmentPublishDependencies.delete(source)
			dependencySourceRundowns.delete(source)
			released.add(source)
		}
	}
	return [...released]
}

// True when publishing `destinationSegmentId` can never release `sourceSegmentId`
// because a chain of obligations already leads back — a swap during an outage
// has no publish order that keeps both stories on air, so the move causing it
// must be refused before it commits.
export function moveWouldCreateDependencyCycle(sourceSegmentId: string, destinationSegmentId: string): boolean {
	const visited = new Set<string>()
	const queue = [destinationSegmentId]
	while (queue.length) {
		const current = queue.pop()!
		if (current === sourceSegmentId) return true
		if (visited.has(current)) continue
		visited.add(current)
		for (const next of segmentPublishDependencies.get(current)?.keys() ?? []) queue.push(next)
	}
	return false
}

// Clear obligations toward a destination that a successful publish covers:
// those registered before the payload was built (seqAtPreparation). With no
// sequence bound, everything toward it is covered — used where publication is
// vacuous (unsynced rundown). Returns the sources fully released, so their
// rundowns can be woken even when they are not the publishing rundown.
export function clearDependenciesFor(publishedSegmentId: string, seqAtPreparation?: number): string[] {
	const released: string[] = []
	for (const [source, destinations] of [...segmentPublishDependencies]) {
		for (const [destination, seq] of [...destinations]) {
			if (destination !== publishedSegmentId) continue
			if (seqAtPreparation !== undefined && seq > seqAtPreparation) continue
			destinations.delete(destination)
		}
		if (!destinations.size) {
			segmentPublishDependencies.delete(source)
			dependencySourceRundowns.delete(source)
			released.push(source)
		}
	}
	return released
}

export function markSegmentStale(rundownId: string, segmentId: string): void {
	let entries = staleCoreSegments.get(rundownId)
	if (!entries) {
		entries = new Map()
		staleCoreSegments.set(rundownId, entries)
	}
	entries.set(segmentId, ++staleSegmentRevisionCounter)
}

type SegmentProbe =
	| { state: 'missing' }
	| { state: 'error' }
	| { state: 'ok'; segment: Segment; documentText: string }

// Distinguish a segment SQLite confirms missing from an operational read/parse
// failure — only confirmed absence may ever become a Core delete.
function probeSegmentRaw(segmentId: string): SegmentProbe {
	try {
		const row = db.prepare('SELECT * FROM segments WHERE id = ? LIMIT 1').get(segmentId) as
			| (DBSegment & { document: string })
			| undefined
		if (!row) return { state: 'missing' }
		return {
			state: 'ok',
			segment: {
				...JSON.parse(row.document),
				id: row.id,
				rundownId: row.rundownId,
				playlistId: row.playlistId
			},
			documentText: row.document
		}
	} catch (error) {
		console.error('Failed to read segment for Core resync', segmentId, error)
		return { state: 'error' }
	}
}

// Rundown-level publishes deferred behind cross-rundown move dependencies:
// re-attempted exactly when the blocking obligations clear.
// Value = update-only (presenter follow-up). Any ordinary save marking the same rundown
// wins, so its create recovery is kept.
const pendingRundownRepublish = new Map<string, boolean>()
export function markRundownRepublishPending(rundownId: string, updateOnly = false): void {
	pendingRundownRepublish.set(rundownId, (pendingRundownRepublish.get(rundownId) ?? true) && updateOnly)
}
export function clearRundownRepublishPending(rundownId: string): void {
	pendingRundownRepublish.delete(rundownId)
}

// A release can belong to a different rundown than the one that just published
// (cross-rundown moves). Wake whatever rundown each released source lives in so
// its queued retirement is retried instead of waiting for unrelated activity.
export async function wakeReleasedSources(released: string[]): Promise<void> {
	const rundowns = new Set<string>()
	for (const sourceId of released) {
		const probe = probeSegmentRaw(sourceId)
		if (probe.state === 'ok') rundowns.add(probe.segment.rundownId)
		// An unreadable or missing probe must not strand the retry: the stale map
		// itself records which rundown is still waiting on this segment.
		for (const [rundownId, entries] of staleCoreSegments) {
			if (entries.has(sourceId)) rundowns.add(rundownId)
		}
	}
	for (const rundownId of rundowns) await flushStaleSegments(rundownId, '')
	// Dependencies just cleared — republish any rundown whose full update was
	// held back while they were pending. Best-effort: failure leaves the next
	// operator edit to carry the metadata; the stories are already safe.
	// Snapshot ids only: an earlier republish below can await, and an ordinary save may
	// upgrade a later entry's mode meanwhile — read the live mode right before consuming it.
	for (const rundownId of [...pendingRundownRepublish.keys()]) {
		const updateOnly = pendingRundownRepublish.get(rundownId)
		if (updateOnly === undefined) continue
		pendingRundownRepublish.delete(rundownId)
		try {
			const { result, error: readError } = await rundownMutations.read({ id: rundownId })
			if (!result && readError) {
				// The read itself failed — nothing is proven about the rundown, so
				// the republish stays pending for the next wake.
				markRundownRepublishPending(rundownId, updateOnly)
				continue
			}
			if (result && !Array.isArray(result) && result.sync && !result.isTemplate) {
				await sendRundownDiffToCore(result, result, { updateOnly })
			}
		} catch (error) {
			console.error('Deferred rundown republish failed', rundownId, error)
			// Not delivered — stay pending so the next wake retries instead of the
			// rundown metadata going stale until an unrelated successful publish.
			markRundownRepublishPending(rundownId, updateOnly)
		}
	}
}

async function flushStaleSegments(rundownId: string, exceptSegmentId: string): Promise<void> {
	const entries = staleCoreSegments.get(rundownId)
	if (!entries) return
	// Nothing may be republished into a rundown that sync has since turned off —
	// its removal from Core is the current truth.
	const { result: rd } = await rundownMutations.read({ id: rundownId })
	if (rd && !Array.isArray(rd) && rd.sync === false) {
		staleCoreSegments.delete(rundownId)
		return
	}
	for (const [segmentId, revision] of [...entries]) {
		if (segmentId === exceptSegmentId) continue
		// The scan snapshot is revision-checked: re-marked entries are left for a
		// later pass. Entries stay in the map during the attempt — only a success
		// clears exactly the revision it delivered, so newer failure markers survive.
		if (entries.get(segmentId) !== revision) continue
		try {
			const probe = probeSegmentRaw(segmentId)
			if (probe.state === 'error') {
				// Operational read failure — nothing is proven. Keep the entry and
				// move on: dependencies are explicit, so independent entries must not
				// starve behind one unreadable segment.
				continue
			}
			if (probe.state === 'ok' && probe.segment.rundownId === rundownId && !probe.segment.float) {
				// Child state is read inside the serialized task — the replay always
				// carries the newest truth at the moment it is written.
				const currentSegment = probe.segment
				let seqAtPreparation = 0
				const replaySent = await enqueueCoreSend(async () => {
					// Re-checked at execution time: a dependency registered while this
					// replay waited in the queue must still hold the write back.
					if (segmentPublishDependencies.has(segmentId)) return false
					// Revalidated at execution time: the scan probe is stale the moment
					// it is taken — a deletion committed while this replay waited must
					// not be undone by recreating the segment in Core.
					const now = probeSegmentRaw(segmentId)
					// Ownership is part of identity but lives outside the document
					// text: a same-id recreation in another rundown with identical
					// content must never receive this rundown's replay.
					if (
						now.state !== 'ok' ||
						now.documentText !== probe.documentText ||
						now.segment.rundownId !== rundownId
					) {
						markSegmentStale(rundownId, segmentId)
						return false
					}
					// Sync may have been turned off while this replay queued — nothing
					// may be republished into a rundown Core no longer carries.
					const { result: parent } = await rundownMutations.read({ id: rundownId })
					if (!parent || Array.isArray(parent) || !parent.sync) return false
					seqAtPreparation = dependencySeqCounter
					const mutated = await mutateSegment(currentSegment)
					try {
						await coreHandler.core.coreMethods.dataSegmentUpdate(rundownId, mutated)
					} catch (updateError) {
						// Core rejects updates for segments it never received (e.g. the
						// original unfloat-create failed) — publish it as a create instead.
						await coreHandler.core.coreMethods.dataSegmentCreate(rundownId, mutated).catch(() => {
							throw updateError
						})
					}
					return true
				})
				if (!replaySent) continue
				if (entries.get(segmentId) === revision) entries.delete(segmentId)
				const released = clearDependenciesFor(segmentId, seqAtPreparation)
				if (released.length) await wakeReleasedSources(released)
				continue
			} else {
				// Confirmed missing, floated, or re-homed under another rundown — Core
				// should not carry it here. Never send its content across rundowns.
				const seqAtPreparation = currentDependencySeq()
				const deleteSent = await enqueueCoreSend(async () => {
					// Destruction is revalidated at execution time: a replacement segment
					// created under the same id while this retry waited must not be
					// deleted — it belongs to a new lifecycle.
					const now = probeSegmentRaw(segmentId)
					// An unreadable probe proves nothing — skip rather than destroy,
					// the stale marker keeps the retry alive.
					if (now.state === 'error') return false
					if (now.state === 'ok' && now.segment.rundownId === rundownId && !now.segment.float) return false
					// Sync may have been turned off while this retry queued — the
					// rundown's removal from Core is the current truth.
					const { result: parent } = await rundownMutations.read({ id: rundownId })
					if (!parent || Array.isArray(parent) || !parent.sync) return false
					await coreHandler.core.coreMethods.dataSegmentDelete(rundownId, segmentId)
					return true
				})
				if (!deleteSent) {
					markSegmentStale(rundownId, segmentId)
					continue
				}
				// A destination that no longer publishes can never satisfy obligations
				// toward it — the story it owed is gone or intentionally off air, so
				// the sources it held back may publish again. The bound keeps
				// obligations registered after this retry started — they belong to a
				// newer lifecycle this delete never covered.
				const released = clearDependenciesFor(segmentId, seqAtPreparation)
				if (released.length) await wakeReleasedSources(released)
			}
			if (entries.get(segmentId) === revision) entries.delete(segmentId)
		} catch (error) {
			console.error('Failed to resync stale segment', segmentId, error)
			markSegmentStale(rundownId, segmentId)
			// Keep going: ordering is enforced by explicit dependencies, so an
			// independent entry must not starve behind one failing segment.
			continue
		}
	}
	// Delete only if this exact map is still registered — a later failure may have
	// installed a fresh one while the flush was in flight.
	if (!entries.size && staleCoreSegments.get(rundownId) === entries) staleCoreSegments.delete(rundownId)
}

export async function sendSegmentDiffToCore(oldSegment: Segment, newSegment: Segment): Promise<boolean> {
	const rd = await rundownMutations.read({ id: newSegment.rundownId })
	if (rd.result && !Array.isArray(rd.result) && rd.result.sync === false) {
		// Nothing is owed to Core for an unsynced rundown — report as published so
		// callers behave exactly as before, and drop any publication dependencies:
		// they are vacuous while nothing is delivered, and a later sync-on performs
		// a full rundown publish anyway.
		const released = clearDependenciesFor(newSegment.id)
		if (released.length) await wakeReleasedSources(released)
		return true
	}

	// Only content-carrying writes defer behind move dependencies. A floated target
	// state publishes nothing at all — either a no-op (float→float) or an explicit
	// retirement the operator must always see honored — so neither may be held back.
	const carriesContent = !newSegment.float
	// Fast-path check — the authoritative one runs inside the queued task below.
	if (carriesContent && segmentPublishDependencies.has(newSegment.id)) {
		// A source whose move destination has not published yet must not go out at
		// all — even for unrelated direct edits, the full-state write would omit the
		// moved story. Defer it; recovery delivers once the dependency clears.
		markSegmentStale(newSegment.rundownId, newSegment.id)
		return false
	}

	// Capture the retry revision before sending: a failure re-marked while this
	// send is in flight carries state this send does not — its marker must survive.
	const revisionBeforeSend = staleCoreSegments.get(newSegment.rundownId)?.get(newSegment.id)

	type SendOutcome = 'sent' | 'deferred' | 'noop'
	let outcome: SendOutcome
	let seqAtPreparation = 0
	try {
		outcome = await enqueueCoreSend<SendOutcome>(async () => {
			// Re-checked at execution time: a move can register its dependency while
			// this write is still waiting in the queue — the write must not publish
			// a source state that omits the moved story. Retirement is exempt: the
			// operator's decision to take the segment off air is always honored.
			if (carriesContent && segmentPublishDependencies.has(newSegment.id)) return 'deferred'
			// Ownership is part of identity: a same-id recreation in another rundown
			// while this write queued must never receive this rundown's payload —
			// mutateSegment reads child rows by segment id alone. The stale marker
			// sends the scan back to probe fresh truth (delete branch for a rehomed
			// or deleted segment, update branch for a legitimate replacement).
			const ownershipProbe = probeSegmentRaw(newSegment.id)
			if (ownershipProbe.state !== 'ok' || ownershipProbe.segment.rundownId !== newSegment.rundownId) {
				markSegmentStale(newSegment.rundownId, newSegment.id)
				return 'noop'
			}
			// Registration is post-commit, so anything stamped before this point is
			// already inside the payload this task is about to build.
			seqAtPreparation = dependencySeqCounter
			if (oldSegment.float && !newSegment.float) {
				await coreHandler.core.coreMethods.dataSegmentCreate(
					newSegment.rundownId,
					await mutateSegment(newSegment)
				)
				return 'sent'
			}
			if (!oldSegment.float && newSegment.float) {
				await coreHandler.core.coreMethods.dataSegmentDelete(newSegment.rundownId, newSegment.id)
				return 'sent'
			}
			if (!oldSegment.float && !newSegment.float) {
				await coreHandler.core.coreMethods.dataSegmentUpdate(
					newSegment.rundownId,
					await mutateSegment(newSegment)
				)
				return 'sent'
			}
			return 'noop'
		})
	} catch (error) {
		markSegmentStale(newSegment.rundownId, newSegment.id)
		throw error
	}

	if (outcome === 'deferred') {
		markSegmentStale(newSegment.rundownId, newSegment.id)
		return false
	}
	const sent = outcome === 'sent'

	// A float→float diff sends nothing and proves nothing about connectivity —
	// in particular it must not clear a pending retry for this segment.
	if (!sent) return false

	// This send converged one segment — use the working connection to heal any
	// others still diverged in this rundown (e.g. a story moved on after an
	// earlier move could not retire its original segment).
	if (sent) {
		// Content publishes release only obligations they provably carry; the delete
		// transition releases unconditionally because the destination can never
		// satisfy them (same rule as the replay path).
		const released = clearDependenciesFor(newSegment.id, seqAtPreparation)
		if (released.length) await wakeReleasedSources(released)
	}
	const entries = staleCoreSegments.get(newSegment.rundownId)
	if (entries) {
		// Clear only when the marker is still exactly the one this send could cover —
		// unchanged since before the send (including never marked).
		if (entries.get(newSegment.id) === revisionBeforeSend) entries.delete(newSegment.id)
		await flushStaleSegments(newSegment.rundownId, newSegment.id)
	}
	return sent
}

export const mutations = {
	async create(payload: MutationSegmentCreate): Promise<{ result?: Segment; error?: Error }> {
		const id = payload.id || uuid()
		const { result: segmentTypeManifests } = await typeManifestMutations.read({
			entityType: TypeManifestEntity.Segment
		})

		const segmentTypeManifestList = Array.isArray(segmentTypeManifests)
			? segmentTypeManifests
			: []

		const defaultSegmentType = segmentTypeManifestList[0]?.id
		if (!defaultSegmentType) {
			return { error: new Error('No segment type manifests exist') }
		}

		const payloadHasType = payload.segmentType && payload.segmentType !== ''

		let resolvedSegmentType = defaultSegmentType
		if (payloadHasType) {
			const matchedSegmentType = resolveManifestId(
				String(payload.segmentType),
				segmentTypeManifestList
			)
			if (!matchedSegmentType) {
				return { error: new Error(`Invalid segment type: ${payload.segmentType}`) }
			}
			resolvedSegmentType = matchedSegmentType
		}
		const rundownSegments: Segment | Segment[] | undefined = (
			await mutations.read({ rundownId: payload.rundownId })
		).result

		const segmentsLength: number = Array.isArray(rundownSegments)
			? rundownSegments.length
			: rundownSegments
				? 1
				: 0

		const document: Partial<MutationSegmentCreate> = {
			isTemplate: false,
			...payload,
			segmentType: payloadHasType ? resolvedSegmentType : defaultSegmentType,
			rank: payload.rank ?? segmentsLength,
			payload: {
				...payload.payload,
				type: payloadHasType ? resolvedSegmentType : defaultSegmentType,
				name: payload.name
			}
		}
		delete document.playlistId
		delete document.rundownId
		delete document.materializePreset

		if (!payload.rundownId)
			return {
				error: new Error('Missing rundownId')
			}

		try {
			const stmt = db.prepare(`
				INSERT INTO segments (id,playlistId,rundownId,document)
				VALUES (?,?,?,json(?));
			`)

			const result = stmt.run(
				id,
				payload.playlistId || null,
				payload.rundownId,
				JSON.stringify(document)
			)
			if (result.changes === 0) throw new Error('No rows were inserted')

			const { result: segment, error: readError } = await this.readOne(id)
			if (readError || !segment) return { error: readError ?? new Error('Failed to read segment') }

			if (payload.materializePreset) {
				const segmentManifest = findTypeManifest(segmentTypeManifestList, segment.segmentType)
				const defaultParts = segmentManifest?.defaultParts ?? []

				for (let index = 0; index < defaultParts.length; index++) {
					const template = defaultParts[index]
					const { result: partTypeManifests } = await typeManifestMutations.read({
						entityType: TypeManifestEntity.Part
					})
					const partTypeManifestList = Array.isArray(partTypeManifests) ? partTypeManifests : []
					const resolvedPartType =
						resolveManifestId(template.partType, partTypeManifestList) ?? template.partType
					const partManifest = findTypeManifest(partTypeManifestList, resolvedPartType)

					const { result: createdPart, error: partError } = await partMutations.create({
						playlistId: segment.playlistId,
						rundownId: segment.rundownId,
						segmentId: segment.id,
						rank: index,
						name: template.name ?? partManifest?.buttonLabel ?? partManifest?.name ?? template.partType,
						partType: resolvedPartType,
						fromPreset: true,
						float: false,
						duration: template.duration,
						script: template.script,
						payload: {},
						presetPieces: template.defaultPieces
					})
					if (partError || !createdPart) {
						const cleanupError = deleteFailedPresetSegment(segment.id)
						const error =
							partError ?? new Error(`Failed to materialize preset part: ${template.partType}`)
						if (!cleanupError) return { error }
						return {
							error: new Error(
								`${error.message}. The incomplete segment could not be removed (${cleanupError.message}); delete it before retrying.`
							)
						}
					}
				}
			}

			return { result: segment }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	/**
	 * Copy an existing Segment.
	 *
	 * This function creates a new `Segment` record by duplicating the data of an existing one.
	 * If a `rundownId` is provided, the cloned segment will be created inside that target rundown.
	 * If no `segmentId` is given, the cloned segment will be created within the same rundown
	 * as the source segment.
	 *
	 * @async
	 * @param {Object} payload - The clone parameters.
	 * @param {string} payload.id - The ID of the source segment to clone.
	 * @param {string} [payload.rundownId] - Optional target rundown ID where the cloned segment should be placed.
	 * @returns {Promise<{ result?: MutationSegmentCopyResult; error?: Error }>}
	 * Returns an object containing either the newly cloned `Segment`, it's `Part`s and `Piece`s (`result`)
	 * or an `Error` (`error`) if the operation fails.
	 */
	async createSegmentCopy(payload: MutationSegmentCopy) {
		{
			let returnedError: unknown | Error | undefined
			let result: MutationSegmentCopyResult | undefined

			const { result: sourceSegment, error: segmentReadError } = await mutations.readOne(payload.id)

			if (segmentReadError || !sourceSegment) returnedError = segmentReadError
			else {
				let targetPlaylistId = sourceSegment.playlistId
				let targetRundownId = payload.rundownId
				let createdCopyId: string | undefined

				try {
					// If a rundownId was passed, read its metadata for the new segment
					if (payload.rundownId !== sourceSegment.rundownId) {
						const { result: targetRundown, error: rundownError } = await rundownMutations.readOne(
							payload.rundownId
						)
						if (rundownError || !targetRundown)
							throw rundownError || new Error('Target segment not found')

						targetPlaylistId = targetRundown.playlistId
					}

					const { result: newSegment, error: createError } = await mutations.create({
						...sourceSegment,
						playlistId: targetPlaylistId,
						rundownId: targetRundownId,
						name: `${sourceSegment.name}${!payload.preserveName ? ' Copy' : ''}`,
						id: undefined,
						isTemplate: false,
						materializePreset: false,
						...(payload.rank !== undefined ? { rank: payload.rank } : {})
					})

					if (!newSegment) {
						console.error(createError)
						throw new Error('Could not create new part while copying.')
					}
					createdCopyId = newSegment.id
					const copiedParts = await partMutations.cloneFromSegmentToSegment({
						fromSegmentId: sourceSegment.id,
						toSegmentId: newSegment.id
					})

					if (copiedParts.error) {
						throw new Error('Copying the parts into the segment failed')
					}

					const { result: newSegmentResult, error: _resultReadError } = await mutations.readOne(
						newSegment.id
					)
					const { result: piecesResult, error: piecesResultReadError } = await pieceMutations.read({
						segmentId: newSegment.id
					})

					if (createError || piecesResultReadError)
						returnedError = createError || piecesResultReadError
					else
						result =
							copiedParts.result && newSegmentResult && piecesResult
								? {
										segment: newSegmentResult,
										parts: copiedParts.result,
										pieces: Array.isArray(piecesResult) ? piecesResult : [piecesResult]
									}
								: undefined
				} catch (e) {
					returnedError = e
				}

				if (returnedError && createdCopyId) {
					// A piece-read or clone failure mid-copy must not leave a partial
					// destination subtree behind — the operator was told the copy
					// failed, so nothing of it may exist. Best-effort: the row delete
					// cascades to its parts and pieces.
					try {
						await mutations.delete({ id: createdCopyId })
					} catch (cleanupError) {
						console.error('Failed to roll back partial segment copy', cleanupError)
					}
				}
			}

			return { result: !returnedError ? result : undefined, error: returnedError }
		}
	},
	async readOne(id: string): Promise<{ result?: Segment; error?: Error }> {
		try {
			const stmt = db.prepare(`
				SELECT *
				FROM segments
				WHERE id = ?
				LIMIT 1;
			`)

			const document = stmt.get(id) as DBSegment | undefined
			if (!document) {
				return { error: new Error(`Segment with id ${id} not found`) }
			}

			return {
				result: {
					...JSON.parse(document.document),
					id: document.id,
					rundownId: document.rundownId,
					playlistId: document.playlistId
				}
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async readTemplateSegments() {
		try {
			const stmt = db.prepare(`
      SELECT s.*
      FROM segments s
		  JOIN rundowns r ON s.rundownId = r.id
		  WHERE json_extract(r.document, '$.isTemplate') = 1
    `)
			const segments = stmt.all() as unknown as (DBSegment & { rundownDoc: string })[]

			const normalizedSegments = segments
				.map((s) => {
					const doc = JSON.parse(s.document)

					return {
						...doc,
						id: s.id,
						rundownId: s.rundownId,
						playlistId: s.playlistId,
						isTemplate: doc.isTemplate === true
					}
				})
				.filter((s) => s.isTemplate)

			return {
				result: normalizedSegments
			}
		} catch (error) {
			console.error(error)
			return { error: error as Error }
		}
	},
	async cloneFromRundownToRundown({
		fromRundownId,
		toRundownId,
		insertRank
	}: MutationSegmentCloneFromRundownToRundown): Promise<{ result?: Segment[]; error?: Error }> {
		try {
			const { result: fromRundown } = await rundownMutations.readOne(fromRundownId)
			const { result: toRundown } = await rundownMutations.readOne(toRundownId)

			if (!fromRundown || !toRundown) {
				throw new Error('Either the source or target rundown was not found')
			}

			const { result: sourceSegmentsResult } = await mutations.read({ rundownId: fromRundownId })
			const sourceSegments = Array.isArray(sourceSegmentsResult)
				? sourceSegmentsResult
				: sourceSegmentsResult
					? [sourceSegmentsResult]
					: []

			if (sourceSegments.length === 0) {
				return { result: [] }
			}

			const sortedSourceSegments = [...sourceSegments].sort((a, b) => a.rank - b.rank)

			// Fetch target segments to determine insertion bounds
			const { result: targetSegmentsResult } = await mutations.read({ rundownId: toRundownId })
			const targetSegments = Array.isArray(targetSegmentsResult)
				? targetSegmentsResult
				: targetSegmentsResult
					? [targetSegmentsResult]
					: []

			const sortedTargetSegments = [...targetSegments].sort((a, b) => a.rank - b.rank)

			let baseRank: number
			let nextRank: number | undefined

			if (typeof insertRank === 'number') {
				baseRank = insertRank
				nextRank = sortedTargetSegments.find((s) => s.rank > insertRank)?.rank
			} else {
				const lastRank =
					sortedTargetSegments.length > 0
						? sortedTargetSegments[sortedTargetSegments.length - 1].rank
						: 0

				baseRank = lastRank
				nextRank = undefined
			}

			const count = sortedSourceSegments.length

			const step = typeof nextRank === 'number' ? (nextRank - baseRank) / (count + 1) : 1

			const createdSegments = await Promise.all(
				sortedSourceSegments.map((segment, index) =>
					mutations.createSegmentCopy({
						id: segment.id,
						rundownId: toRundown.id,
						preserveName: true,
						rank: baseRank + step * (index + 1)
					})
				)
			)

			return {
				result: createdSegments.map((r) => {
					if (r.error) throw r.error
					return r.result?.segment as Segment
				})
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},

	async read(
		payload: Partial<MutationSegmentRead>
	): Promise<{ result?: Segment | Segment[]; error?: Error }> {
		if (payload && payload.id) {
			return this.readOne(payload.id)
		} else if (payload && payload.rundownId) {
			try {
				const stmt = db.prepare(`
					SELECT *
					FROM segments
					WHERE rundownId = ?
				`)

				const documents = stmt.all(payload.rundownId) as unknown as DBSegment[]

				return {
					result: documents.map((d) => ({
						...JSON.parse(d.document),
						id: d.id,
						rundownId: d.rundownId,
						playlistId: d.playlistId
					}))
				}
			} catch (e) {
				console.error(e)
				return { error: e as Error }
			}
		} else {
			try {
				const stmt = db.prepare(`
					SELECT *
					FROM segments
				`)

				const documents = stmt.all() as unknown as DBSegment[]

				return {
					result: documents.map((d) => ({
						...JSON.parse(d.document),
						id: d.id,
						rundownId: d.rundownId,
						playlistId: d.playlistId
					}))
				}
			} catch (e) {
				console.error(e)
				return { error: e as Error }
			}
		}
	},
	async update(payload: MutationSegmentUpdate): Promise<{ result?: Segment; error?: Error }> {
		const update = {
			...payload,
			id: null,
			playlistId: null,
			rundownId: null
		}

		try {
			const stmt = db.prepare(`
				UPDATE segments
				SET playlistId = ?, document = (SELECT json_patch(segments.document, json(?)) FROM segments WHERE id = ?)
				WHERE id = ?;
			`)

			const result = stmt.run(
				payload.playlistId || null,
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
	}: MutationReorder<MutationSegmentUpdate>): Promise<{
		result?: Segment | Segment[]
		error?: Error
	}> {
		try {
			const { result, error } = await this.read({
				rundownId: element.rundownId
			})

			if (error) throw error
			if (result && (!('length' in result) || result?.length < 2))
				throw new Error('An error occurred when getting segments from the database during reorder.')

			const safeTargetIndex: number = Math.max(
				0,
				Math.min((result as Segment[]).length - 1, targetIndex)
			)

			const segmentsInRankOrder = (result as Segment[]).sort(
				(partA, partB) => partA.rank - partB.rank
			)
			const reorderedSegments = spliceReorder(segmentsInRankOrder, sourceIndex, safeTargetIndex)

			db.exec('BEGIN;')
			try {
				const updateStmt = db.prepare(`
					UPDATE segments
					SET playlistId = ?, document = (SELECT json_patch(segments.document, json(?)) FROM segments WHERE id = ?)
					WHERE id = ?;
				`)

				reorderedSegments.forEach((segment, index) => {
					updateStmt.run(
						segment.playlistId || null,
						// update rank based on array order
						JSON.stringify({ ...segment, rank: index }),
						segment.id,
						segment.id
					)
				})

				db.exec('COMMIT;')
			} catch (transactionError) {
				console.error(transactionError)
				db.exec('ROLLBACK;')
				throw transactionError
			}

			const { result: updatedSegments, error: updatedSegmentsError } = await this.read({
				rundownId: element.rundownId
			})

			if (updatedSegmentsError) throw updatedSegmentsError

			return { result: updatedSegments }
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async delete(payload: MutationSegmentDelete): Promise<{ error?: Error }> {
		// Only roll back a transaction this call actually opened: rolling back when
		// BEGIN failed would end a transaction owned by someone else, and a failed
		// delete left unrolled poisons every later write on this connection.
		let transactionOpen = false
		try {
			db.exec('BEGIN TRANSACTION')
			transactionOpen = true

			db.prepare('DELETE FROM pieces WHERE segmentId = ?').run(payload.id)
			db.prepare('DELETE FROM parts WHERE segmentId = ?').run(payload.id)
			db.prepare('DELETE FROM segments WHERE id = ?').run(payload.id)

			db.exec('COMMIT')
			transactionOpen = false

			return {}
		} catch (e) {
			if (transactionOpen) {
				try {
					db.exec('ROLLBACK')
				} catch (rollbackError) {
					console.error('Failed to roll back segment delete', rollbackError)
				}
			}
			console.error(e)
			return { error: e as Error }
		}
	}
}

export function registerSegmentsHandlers(socket: Socket, io: Server) {
	socket.on('segments', async (action, payload, callback) => {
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
					const { result, error, materialized } = await handleCreateSegment(payload)
					if (materialized && result) {
						const partsResult = await partMutations.read({ rundownId: result.rundownId })
						const piecesResult = await pieceMutations.read({ rundownId: result.rundownId })
						io.emit('parts:update', {
							action: 'update',
							parts: partsResult.result
						})
						io.emit('pieces:update', {
							action: 'update',
							pieces: piecesResult.result
						})
					}
					// A raw Error JSON-serializes to `{}`, which the editor cannot tell apart from a Segment.
					callback(
						result ?? {
							error: error instanceof Error ? error.message : String(error ?? 'Segment create failed')
						}
					)
				}
				break
			case IpcOperationType.Copy:
				{
					const { result, error } = await handleCopySegment(payload)
					io.emit('parts:update', {
						action: 'update',
						pieces: result?.parts
					})
					io.emit('pieces:update', {
						action: 'update',
						pieces: result?.pieces
					})
					callback(result?.segment || error)
				}
				break
			case IpcOperationType.CloneSet:
				{
					const { result, error } = await handleCloneSetSegment(payload)
					io.emit('parts:update', {
						action: 'update',
						pieces: result
					})
					io.emit('pieces:update', {
						action: 'update',
						pieces: result?.pieces
					})
					callback(result?.segments || error)
				}
				break
			case IpcOperationType.Read: {
				const payloadSegmentRead = payload as MutationSegmentsRead

				if ('isTemplate' in payloadSegmentRead) {
					const { result, error } = await mutations.readTemplateSegments()
					callback(result || error)
				} else {
					const { result, error } = await mutations.read(payloadSegmentRead)
					callback(result || error)
				}
				break
			}
			case IpcOperationType.Update:
				{
					const { result, error } = await handleUpdateSegment(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Reorder:
				{
					const { result, error } = await handleReorderSegments(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Delete:
				{
					const { result, error } = await handleDeleteSegment(payload)
					if (!error) io.emit('segments:update', { action: 'update', segments: [] })
					callback(result || error)
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}

async function handleCreateSegment(payload: MutationSegmentCreate) {
	{
		let returnedError: unknown | Error | undefined

		const { result, error: createError } = await mutations.create(payload)

		if (createError) returnedError = createError

		if (result && !result.float) {
			const { result: rundown } = await rundownMutations.read({ id: result.rundownId })
			if (rundown && !Array.isArray(rundown) && rundown.sync) {
				try {
					// Serialized like every other write — a create must not overtake a
					// queued delete retry for the same identity.
					await enqueueCoreSend(async () =>
						coreHandler.core.coreMethods.dataSegmentCreate(result.rundownId, await mutateSegment(result))
					)
				} catch (error) {
					console.error(error)
					// Committed locally but never delivered — the replay scan must
					// carry it, otherwise only manual intervention ever publishes it.
					markSegmentStale(result.rundownId, result.id)
					returnedError = error
				}
				if (!returnedError) {
					// The connection provably works — heal anything else diverged in
					// this rundown, same as segment diff sends do.
					await flushStaleSegments(result.rundownId, '')
				}
			}
		}

		return { result, error: returnedError, materialized: payload.materializePreset === true }
	}
}
async function handleCopySegment(payload: MutationSegmentCopy) {
	let returnedError: unknown | Error | undefined

	const { result, error: cloneError } = await mutations.createSegmentCopy(payload)

	if (cloneError) returnedError = cloneError

	if (result) {
		try {
			const { result: targetRundown } = await rundownMutations.readOne(result.segment.rundownId)

			if (targetRundown) {
				await sendRundownDiffToCore(targetRundown, targetRundown)
			} else
				throw new Error('Cannot find the target rundown to send to Core while copying segment.')
		} catch (error) {
			console.error(error)
			returnedError = error
		}
	}

	return { result, error: returnedError }
}
async function handleUpdateSegment(payload: MutationSegmentUpdate) {
	{
		let returnedError: unknown | Error | undefined

		const { result: document } = await mutations.read({ id: payload.id })
		const { result, error: updateError } = await mutations.update(payload)

		if (document && 'id' in document && result && !updateError) {
			const { result: rundown } = await rundownMutations.read({ id: result.rundownId })
			if (rundown && !Array.isArray(rundown) && rundown.sync) {
				try {
					await sendSegmentDiffToCore(document, result)
				} catch (error) {
					console.error(error)
					returnedError = error
				}
			}
		} else returnedError = updateError

		// TODO: handle core errors better
		return { result, error: returnedError }
	}
}

async function handleReorderSegments(payload: MutationReorder<MutationSegmentUpdate>) {
	{
		let returnedError: unknown | Error | undefined

		const { result: sourceDocument } = await mutations.read({ id: payload.element.id })
		const { result: reorderedSegments, error: reorderError } = await mutations.reorder(payload)

		if (
			!reorderError &&
			sourceDocument &&
			!Array.isArray(sourceDocument) &&
			Array.isArray(reorderedSegments)
		) {
			const { result: rundown, error: rundownError } = await rundownMutations.read({
				id: sourceDocument.rundownId
			})
			if (rundown && !Array.isArray(rundown) && rundown.sync) {
				try {
					if (rundown && !rundownError) {
						await sendRundownDiffToCore(rundown, rundown)
					}
				} catch (error) {
					console.error(error)
					returnedError = error
				}
			}
		} else returnedError = reorderError

		return { result: reorderedSegments, error: returnedError }
	}
}
export async function handleCloneSetSegment(
	payload: MutationSegmentCloneFromRundownToRundown
): Promise<{ result?: MutationRundownCopyResult; error?: unknown }> {
	let returnedError: unknown

	try {
		const { result: clonedSegments, error: cloneError } =
			await mutations.cloneFromRundownToRundown(payload)

		if (cloneError) throw cloneError
		if (!clonedSegments) throw new Error('Clone operation returned no segments.')

		const { result: targetRundown } = await rundownMutations.readOne(payload.toRundownId)
		if (!targetRundown) throw new Error('Cannot find the target rundown for Core sync.')

		const parts: Part[] = (
			await Promise.all(
				clonedSegments.map((segment) =>
					partMutations
						.read({ segmentId: segment.id })
						.then((res) =>
							Array.isArray(res.result) ? res.result : res.result ? [res.result] : []
						)
				)
			)
		).flat()

		const pieces: Piece[] = (
			await Promise.all(
				clonedSegments.map((segment) =>
					pieceMutations
						.read({ segmentId: segment.id })
						.then((res) =>
							Array.isArray(res.result) ? res.result : res.result ? [res.result] : []
						)
				)
			)
		).flat()

		await sendRundownDiffToCore(targetRundown, targetRundown)

		return {
			result: {
				rundown: targetRundown,
				segments: clonedSegments,
				parts,
				pieces
			}
		}
	} catch (error) {
		console.error(error)
		returnedError = error
	}

	return { error: returnedError }
}

async function handleDeleteSegment(payload: MutationSegmentDelete) {
	{
		let returnedError: unknown | Error | undefined

		const { result: document, error: readError } = await mutations.read({ id: payload.id })
		// An unreadable document means no rundown id, no Core cleanup, no obligation
		// release — a committed delete in that state is unrecoverable divergence.
		// Refuse it; the operator can retry when the read recovers.
		if (!document && readError) {
			return { error: readError instanceof Error ? readError : new Error(String(readError)) }
		}
		const { error: deleteError } = await mutations.delete(payload)

		if (deleteError) {
			// The row may still exist locally — deleting it in Core would diverge the
			// systems in the destructive direction. Report only.
			returnedError = deleteError
		} else if (document && 'id' in document) {
			// Captured immediately after the local commit: registrations arriving
			// later can only belong to a recreated segment's lifecycle and must
			// survive this deletion's cleanup.
			const seqAtPreparation = currentDependencySeq()
			const { result: rundown } = await rundownMutations.read({ id: document.rundownId })
			if (rundown && !Array.isArray(rundown) && rundown.sync) {
				try {
					// Serialized with replays: ordering between a deletion and a queued
					// recovery write is decided by commit order, not network luck.
					await enqueueCoreSend(() =>
						coreHandler.core.coreMethods.dataSegmentDelete(document.rundownId, document.id)
					)
				} catch (error) {
					console.error(error)
					// The segment is gone locally but possibly not in Core — record it so
					// the confirmed-missing replay retries the delete.
					markSegmentStale(document.rundownId, document.id)
					returnedError = error
				}
				if (!returnedError) {
					// The connection provably works — heal anything else diverged here.
					await flushStaleSegments(document.rundownId, document.id)
				}
			}
			// Retired regardless of Core eligibility or outcome: the destination no
			// longer exists locally, so no publish of it can ever satisfy the
			// obligations it owed — the sources it holds must not wait forever.
			const released = clearDependenciesFor(document.id, seqAtPreparation)
			if (released.length) await wakeReleasedSources(released)
		}

		return { result: returnedError === undefined ? true : undefined, error: returnedError }
	}
}

export async function getMutatedSegmentsFromRundown(rundownId: string): Promise<MutatedSegment[]> {
	// Same contract as the part read below: a failed read must never become an
	// empty segment list in a full-state rundown publish.
	const { result: segments, error } = await mutations.read({ rundownId })
	if (error) throw error

	if (segments && Array.isArray(segments)) {
		const active = segments.filter((segment) => !segment.float)
		return await Promise.all(active.map(mutateSegment))
	}

	return []
}
