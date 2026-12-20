import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import type { Server, Socket } from 'socket.io'
import { db } from '../db.js'
import { TYPE_MANIFESTS } from '../manifest.js'
import { TypeManifestEntity, type Part, type Piece } from '../interfaces.js'
import { mutations as segmentMutations, registerSegmentsHandlers } from './segments.js'
import { registerPiecesHandlers } from './pieces.js'
import { mutations as typeManifestMutations } from './typeManifests.js'

function seedRundown(id: string): void {
	db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
		id,
		JSON.stringify({
			id,
			playlistId: null,
			name: 'Preset test rundown',
			sync: false,
			isTemplate: false,
			payload: {}
		})
	)
}

function partsForSegment(segmentId: string): Part[] {
	const rows = db
		.prepare(`SELECT id, document FROM parts WHERE segmentId = ?`)
		.all(segmentId) as Array<{ id: string; document: string }>
	return rows
		.map((row) => ({ ...JSON.parse(row.document), id: row.id }) as Part)
		.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
}

function piecesForPart(partId: string): Piece[] {
	const rows = db
		.prepare(`SELECT id, document FROM pieces WHERE partId = ?`)
		.all(partId) as Array<{ id: string; document: string }>
	return rows
		.map((row) => ({ ...JSON.parse(row.document), id: row.id }) as Piece)
		.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
}

describe('segment preset materialization', () => {
	it('materializes the canonical SPRÁVY segment structures', async () => {
		const rundownId = `test-preset-rundown-${Date.now()}`
		seedRundown(rundownId)
		const seededTypes: Array<{ id: string; entityType: string }> = []

		try {
			for (const manifest of TYPE_MANIFESTS) {
				const { error } = await typeManifestMutations.create(manifest)
				assert.equal(error, undefined)
				seededTypes.push({ id: manifest.id, entityType: manifest.entityType })
			}

			const created = []
			for (const segmentType of ['headlines', 'opening', 'sjv', 'sport', 'pocasie', 'zaver-avizo']) {
				const { result, error } = await segmentMutations.create({
					playlistId: null,
					rundownId,
					segmentType,
					name: segmentType,
					float: false,
					materializePreset: true,
					payload: {}
				})
				assert.equal(error, undefined)
				assert.ok(result)
				created.push(result)
			}

			const byType = new Map(created.map((segment) => [segment.segmentType, segment]))
			const expectParts = (segmentType: string) => {
				const segment = byType.get(segmentType)
				assert.ok(segment, `missing ${segmentType}`)
				return partsForSegment(segment.id)
			}
			const pieceTypes = (part: Part) => piecesForPart(part.id).map((piece) => piece.pieceType)

			const headlines = expectParts('headlines')
			assert.equal(headlines.length, 3)
			assert.deepEqual(
				headlines.map((part) => piecesForPart(part.id)[0]?.name),
				['HEADLINE1.mov', 'HEADLINE2.mov', 'HEADLINE3.mov']
			)
			assert.deepEqual(
				headlines.map((part) => piecesForPart(part.id)[0]?.payload?.iluFile),
				['clips/HEADLINE1.mov', 'clips/HEADLINE2.mov', 'clips/HEADLINE3.mov']
			)
			assert.ok(pieceTypes(headlines[0]).includes('bg-music'))
			assert.ok(!pieceTypes(headlines[1]).includes('bg-music'))
			for (const part of headlines) assert.ok(pieceTypes(part).includes('pod-headline'))

			const intro = expectParts('opening')
			assert.deepEqual(
				intro.map((part) => pieceTypes(part)),
				[
					['intro'],
					['camera', 'l3d-mod']
				]
			)

			const sjv = expectParts('sjv')
			assert.equal(sjv.length, 2)
			assert.ok(pieceTypes(sjv[0]).includes('wipe'))
			assert.ok(!pieceTypes(sjv[1]).includes('wipe'))

			const sport = expectParts('sport')
			assert.equal(sport.length, 2)
			assert.ok(pieceTypes(sport[0]).includes('wipe'))
			assert.ok(pieceTypes(sport[0]).includes('bg-music'))
			assert.ok(!pieceTypes(sport[1]).includes('wipe'))

			const weather = expectParts('pocasie')
			assert.equal(weather.length, 1)
			assert.deepEqual(pieceTypes(weather[0]), ['weather', 'wipe', 'bg-music'])
			assert.equal(
				piecesForPart(weather[0].id).find((piece) => piece.pieceType === 'bg-music')?.payload?.fileName,
				'loops/bg_music_d.wav'
			)

			const closing = expectParts('zaver-avizo')
			assert.equal(closing.length, 2)
			assert.deepEqual(pieceTypes(closing[0]), ['ilu-zaver', 'l3d-odporucanie', 'camera', 'wipe', 'bg-loop'])
			assert.deepEqual(pieceTypes(closing[1]), ['outro'])
			assert.equal(
				piecesForPart(closing[0].id).find((piece) => piece.pieceType === 'bg-loop')?.payload?.fileName,
				'loops/zaver_loop.mov'
			)
			assert.equal(piecesForPart(closing[1].id)[0]?.payload?.fileName, 'assets/outro.mov')

			const openingSegment = byType.get('opening')
			assert.ok(openingSegment)
			assert.equal('materializePreset' in openingSegment, false)

			db.prepare(`UPDATE segments SET document = json_patch(document, json(?)) WHERE id = ?`).run(
				JSON.stringify({ materializePreset: true }),
				openingSegment.id
			)
			const copied = await segmentMutations.createSegmentCopy({
				id: openingSegment.id,
				rundownId
			})
			assert.equal(copied.error, undefined)
			assert.ok(copied.result)
			const copiedParts = partsForSegment(copied.result.segment.id)
			assert.equal(copiedParts.length, intro.length)
			assert.deepEqual(
				copiedParts.map((part) => pieceTypes(part)),
				intro.map((part) => pieceTypes(part))
			)
		} finally {
			const segmentIds = (
				db.prepare(`SELECT id FROM segments WHERE rundownId = ?`).all(rundownId) as Array<{ id: string }>
			).map((row) => row.id)
			for (const segmentId of segmentIds) {
				const partIds = (
					db.prepare(`SELECT id FROM parts WHERE segmentId = ?`).all(segmentId) as Array<{ id: string }>
				).map((row) => row.id)
				for (const partId of partIds) {
					db.prepare(`DELETE FROM pieces WHERE partId = ?`).run(partId)
				}
				db.prepare(`DELETE FROM parts WHERE segmentId = ?`).run(segmentId)
			}
			db.prepare(`DELETE FROM segments WHERE rundownId = ?`).run(rundownId)
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			for (const type of seededTypes.reverse()) {
				db.prepare(`DELETE FROM typeManifests WHERE id = ? AND entityType = ?`).run(
					type.id,
					type.entityType
				)
			}
		}
	})

	it('removes the segment and partial parts when preset materialization fails', async () => {
		const suffix = `${Date.now()}-cleanup`
		const rundownId = `test-preset-rundown-${suffix}`
		const pieceTypeId = `test-piece-${suffix}`
		const partTypeId = `test-part-${suffix}`
		const segmentTypeId = `test-segment-${suffix}`
		seedRundown(rundownId)

		try {
			for (const manifest of [
				{
					id: pieceTypeId,
					entityType: TypeManifestEntity.Piece,
					name: 'Test piece',
					shortName: 'TP',
					colour: '#ffffff',
					payload: []
				},
				{
					id: partTypeId,
					entityType: TypeManifestEntity.Part,
					name: 'Test part',
					shortName: 'TP',
					colour: '#ffffff',
					defaultPieces: [{ pieceType: pieceTypeId }],
					payload: []
				},
				{
					id: segmentTypeId,
					entityType: TypeManifestEntity.Segment,
					name: 'Broken test segment',
					shortName: 'BTS',
					colour: '#ffffff',
					defaultParts: [{ partType: partTypeId }, { partType: `missing-part-${suffix}` }],
					payload: []
				}
			]) {
				const { error } = await typeManifestMutations.create(manifest)
				assert.equal(error, undefined)
			}

			const { result, error } = await segmentMutations.create({
				playlistId: null,
				rundownId,
				segmentType: segmentTypeId,
				name: 'Broken test segment',
				float: false,
				materializePreset: true,
				payload: {}
			})

			assert.equal(result, undefined)
			assert.match(error?.message ?? '', /Invalid part type/)

			for (const table of ['segments', 'parts', 'pieces'] as const) {
				const row = db
					.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE rundownId = ?`)
					.get(rundownId) as { count: number }
				assert.equal(row.count, 0, `${table} rows were left behind`)
			}

			// The socket acks carry the reason, for a segment also when its cleanup fails.
			const create = (register: typeof registerSegmentsHandlers, payload: unknown) => {
				let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
				const socket = {
					data: { user: { role: 'editor' } },
					on: (_e: string, h: typeof handler) => {
						handler = h
					}
				} as unknown as Socket
				register(socket, {} as Server)
				return new Promise<{ error?: string }>(
					(resolve) => void handler('create', payload, (r) => resolve(r as { error?: string }))
				)
			}
			const realPrepare = db.prepare.bind(db)
			const mute = mock.method(console, 'error', () => undefined)
			const prepare = mock.method(db, 'prepare', (sql: string) => {
				if (sql.startsWith('DELETE FROM pieces WHERE segmentId')) throw new Error('db locked')
				return realPrepare(sql)
			})
			const segmentAck = await create(registerSegmentsHandlers, {
				playlistId: null,
				rundownId,
				segmentType: segmentTypeId,
				name: 'Broken test segment',
				float: false,
				materializePreset: true,
				payload: {}
			})
			prepare.mock.restore()
			mute.mock.restore()
			assert.match(segmentAck.error ?? '', /Invalid part type.*could not be removed.*db locked/)

			const pieceAck = await create(registerPiecesHandlers, {
				rundownId,
				pieceType: `missing-piece-${suffix}`
			})
			assert.match(pieceAck.error ?? '', /Invalid piece type/)
		} finally {
			db.prepare(`DELETE FROM pieces WHERE rundownId = ?`).run(rundownId)
			db.prepare(`DELETE FROM parts WHERE rundownId = ?`).run(rundownId)
			db.prepare(`DELETE FROM segments WHERE rundownId = ?`).run(rundownId)
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			for (const [id, entityType] of [
				[pieceTypeId, TypeManifestEntity.Piece],
				[partTypeId, TypeManifestEntity.Part],
				[segmentTypeId, TypeManifestEntity.Segment]
			] as const) {
				db.prepare(`DELETE FROM typeManifests WHERE id = ? AND entityType = ?`).run(id, entityType)
			}
		}
	})
})
