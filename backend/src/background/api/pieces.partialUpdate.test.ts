import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { db } from '../db.js'
import type { Piece } from '../interfaces.js'
import { mutations } from './pieces.js'

const RUNDOWN = 'partial-update-rundown'
const SEGMENT = 'partial-update-segment'
const PART = 'partial-update-part'

function cleanup(): void {
	db.prepare(`DELETE FROM pieces WHERE partId = ?`).run(PART)
	db.prepare(`DELETE FROM parts WHERE id = ?`).run(PART)
	db.prepare(`DELETE FROM segments WHERE id = ?`).run(SEGMENT)
	db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(RUNDOWN)
}

describe('mutations.update with a partial patch (cue move, transcript insert)', () => {
	beforeEach(() => {
		cleanup()
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			RUNDOWN,
			JSON.stringify({ id: RUNDOWN, playlistId: null, name: 'r', sync: false, payload: {} })
		)
		db.prepare(
			`INSERT INTO segments (id, playlistId, rundownId, document) VALUES (?, NULL, ?, json(?))`
		).run(SEGMENT, RUNDOWN, JSON.stringify({ id: SEGMENT, rundownId: RUNDOWN, name: 's', rank: 0 }))
		db.prepare(
			`INSERT INTO parts (id, playlistId, rundownId, segmentId, document) VALUES (?, NULL, ?, ?, json(?))`
		).run(PART, RUNDOWN, SEGMENT, JSON.stringify({ id: PART, rundownId: RUNDOWN, segmentId: SEGMENT, name: 'p', rank: 0 }))
	})
	afterEach(cleanup)

	it('changes only the supplied keys and keeps name, duration and other payload fields', async () => {
		const pieceId = 'partial-update-piece'
		db.prepare(
			`INSERT INTO pieces (id, playlistId, rundownId, segmentId, partId, document) VALUES (?, NULL, ?, ?, ?, json(?))`
		).run(
			pieceId,
			RUNDOWN,
			SEGMENT,
			PART,
			JSON.stringify({
				id: pieceId,
				rundownId: RUNDOWN,
				segmentId: SEGMENT,
				partId: PART,
				name: 'L3D: Peter Novák',
				pieceType: 'l3d-syn',
				rank: 0,
				start: 1,
				duration: 5,
				payload: { headline: 'Peter Novák', scriptOffset: 3 }
			})
		)
		const ids = { id: pieceId, playlistId: null, rundownId: RUNDOWN, segmentId: SEGMENT, partId: PART }

		const { result: moved } = await mutations.update({
			...ids,
			start: 12.4,
			payload: { scriptOffset: 40 }
		} as unknown as Piece)
		assert.equal(moved?.start, 12.4)
		assert.equal(moved?.duration, 5)
		assert.equal(moved?.name, 'L3D: Peter Novák')
		assert.equal(moved?.pieceType, 'l3d-syn')
		assert.deepEqual(moved?.payload, { headline: 'Peter Novák', scriptOffset: 40 })

		const { result: withTranscript } = await mutations.update({
			...ids,
			payload: { transcript: '{"path":"a.mov","words":[]}' }
		} as unknown as Piece)
		assert.equal(withTranscript?.start, 12.4)
		assert.equal(withTranscript?.payload.headline, 'Peter Novák')
		assert.equal(withTranscript?.payload.transcript, '{"path":"a.mov","words":[]}')
	})
})
