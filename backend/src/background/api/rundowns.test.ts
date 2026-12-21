import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { db } from '../db.js'
import type { Rundown } from '../interfaces.js'
import { mutations, rebaseTemplateClipsToRundownDay } from './rundowns.js'

function rundownDocument(id: string): Rundown {
	return {
		id,
		playlistId: null,
		name: 'Test rundown',
		sync: false,
		isTemplate: false,
		payload: {}
	}
}

describe('generated rundown idempotency key updates', () => {
	it('rejects changing or clearing an existing generation key', async () => {
		const id = `test-generated-rundown-key-immutable-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), idempotencyKey })
		)
		try {
			for (const replacement of [`${id}-other`, '', undefined, null]) {
				const rejected = await mutations.update({
					...rundownDocument(id),
					idempotencyKey: replacement
				} as Rundown)
				assert.equal(rejected.result, undefined)
				assert.match(rejected.error?.message ?? '', /idempotency key cannot be changed/i)
			}

			const { result } = await mutations.readOne(id)
			assert.equal(result?.idempotencyKey, idempotencyKey)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('allows normal edits with the key omitted or unchanged', async () => {
		const id = `test-generated-rundown-key-normal-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), idempotencyKey })
		)
		try {
			const omitted = await mutations.update({ ...rundownDocument(id), name: 'Renamed once' })
			assert.equal(omitted.error, undefined)
			assert.equal(omitted.result?.name, 'Renamed once')
			assert.equal(omitted.result?.idempotencyKey, idempotencyKey)

			const unchanged = await mutations.update({
				...rundownDocument(id),
				name: 'Renamed twice',
				idempotencyKey
			})
			assert.equal(unchanged.error, undefined)
			assert.equal(unchanged.result?.name, 'Renamed twice')
			assert.equal(unchanged.result?.idempotencyKey, idempotencyKey)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('allows only one initial generation key assignment when updates overlap', async () => {
		const id = `test-generated-rundown-key-race-${Date.now()}`
		const firstKey = `${id}-first`
		const secondKey = `${id}-second`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify(rundownDocument(id))
		)
		try {
			const results = await Promise.all([
				mutations.update({ ...rundownDocument(id), idempotencyKey: firstKey }),
				mutations.update({ ...rundownDocument(id), idempotencyKey: secondKey })
			])
			const succeeded = results.filter((result) => !result.error)
			const rejected = results.filter((result) => result.error)
			assert.equal(succeeded.length, 1)
			assert.equal(rejected.length, 1)
			assert.match(rejected[0].error?.message ?? '', /idempotency key cannot be changed/i)

			const expectedKey = succeeded[0].result?.idempotencyKey
			const { result } = await mutations.readOne(id)
			assert.equal(result?.idempotencyKey, expectedKey)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('allows stamping a missing generation key', async () => {
		const id = `test-generated-rundown-key-stamp-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify(rundownDocument(id))
		)
		try {
			const stamped = await mutations.update({ ...rundownDocument(id), idempotencyKey })
			assert.equal(stamped.error, undefined)
			assert.equal(stamped.result?.idempotencyKey, idempotencyKey)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('allows stamping a nonempty key over an empty stored key', async () => {
		const id = `test-generated-rundown-empty-key-stamp-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), idempotencyKey: '' })
		)
		try {
			const stamped = await mutations.update({ ...rundownDocument(id), idempotencyKey })
			assert.equal(stamped.error, undefined)
			assert.equal(stamped.result?.idempotencyKey, idempotencyKey)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})
})

describe('generated rundown template updates', () => {
	it('rejects setting a generated rundown as a template', async () => {
		const id = `test-generated-rundown-template-${Date.now()}`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), idempotencyKey: 'test-generation-key' })
		)
		try {
			const rejected = await mutations.update({ ...rundownDocument(id), isTemplate: true })
			assert.equal(rejected.result, undefined)
			assert.match(rejected.error?.message ?? '', /generated rundown cannot be set as a template/i)

			const { result } = await mutations.readOne(id)
			assert.equal(result?.isTemplate, false)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('atomically rejects a template conversion racing the generation key stamp', async () => {
		const id = `test-generated-rundown-template-race-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify(rundownDocument(id))
		)
		try {
			const [stamped, templateUpdate] = await Promise.all([
				mutations.update({ ...rundownDocument(id), idempotencyKey }),
				mutations.update({ ...rundownDocument(id), isTemplate: true })
			])
			assert.equal(stamped.error, undefined)
			assert.equal(templateUpdate.result, undefined)
			assert.match(templateUpdate.error?.message ?? '', /generated rundown cannot be set as a template/i)

			const { result } = await mutations.readOne(id)
			assert.equal(result?.idempotencyKey, idempotencyKey)
			assert.equal(result?.isTemplate, false)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('preserves edits and template removal for a legacy keyed template', async () => {
		const id = `test-generated-rundown-legacy-template-${Date.now()}`
		const idempotencyKey = `${id}-key`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), isTemplate: true, idempotencyKey })
		)
		try {
			const edited = await mutations.update({
				...rundownDocument(id),
				name: 'Legacy template renamed',
				isTemplate: true,
				idempotencyKey
			})
			assert.equal(edited.error, undefined)
			assert.equal(edited.result?.name, 'Legacy template renamed')

			const removed = await mutations.update({
				...rundownDocument(id),
				isTemplate: false,
				idempotencyKey
			})
			assert.equal(removed.error, undefined)
			assert.equal(removed.result?.isTemplate, false)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})
})

describe('rundown mediaFolderPath updates', () => {
	it('preserves the override when the property is omitted and clears it when supplied empty', async () => {
		const id = `test-rundown-media-patch-${Date.now()}`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), mediaFolderPath: '26_PROJEKTY/016_Spravy_360s/0915' })
		)
		try {
			const omitted = await mutations.update(rundownDocument(id))
			assert.equal(omitted.error, undefined)
			assert.equal(omitted.result?.mediaFolderPath, '26_PROJEKTY/016_Spravy_360s/0915')

			const cleared = await mutations.update({ ...rundownDocument(id), mediaFolderPath: '   ' })
			assert.equal(cleared.error, undefined)
			assert.equal(cleared.result?.mediaFolderPath, undefined)
		} finally {
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})
})

describe('rundown delete transactions', () => {
	it('rolls back earlier row deletes when a later statement fails', async () => {
		const id = `test-rundown-delete-rollback-${Date.now()}`
		const segmentId = `${id}-segment`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify(rundownDocument(id))
		)
		db.prepare(`INSERT INTO segments (id, playlistId, rundownId, document) VALUES (?, NULL, ?, json('{}'))`).run(
			segmentId,
			id
		)
		// Abort only the final rundowns DELETE so the earlier segment delete has
		// already executed inside the transaction and must be rolled back.
		db.exec(
			`CREATE TEMP TRIGGER fail_test_rundown_delete BEFORE DELETE ON rundowns BEGIN SELECT RAISE(ABORT, 'forced test failure'); END`
		)
		try {
			const result = await mutations.delete({ id })
			assert.ok(result.error, 'delete must report the forced failure')
			assert.ok(
				db.prepare(`SELECT id FROM segments WHERE id = ?`).get(segmentId),
				'segment delete must be rolled back with the transaction'
			)
			assert.ok(
				db.prepare(`SELECT id FROM rundowns WHERE id = ?`).get(id),
				'rundown row must survive the aborted transaction'
			)
			// No transaction may be left open: a fresh BEGIN must succeed.
			db.exec('BEGIN')
			db.exec('ROLLBACK')
		} finally {
			db.exec(`DROP TRIGGER IF EXISTS fail_test_rundown_delete`)
			db.prepare(`DELETE FROM segments WHERE id = ?`).run(segmentId)
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})

	it('does not roll back a transaction owned by someone else when BEGIN fails', async () => {
		const id = `test-rundown-delete-begin-${Date.now()}`
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify(rundownDocument(id))
		)
		db.exec('BEGIN')
		try {
			const result = await mutations.delete({ id })
			assert.ok(result.error, 'nested BEGIN must fail')
		} finally {
			// The outer transaction must still be active — a misguided rollback
			// inside mutations.delete would have closed it and this would throw.
			db.exec('ROLLBACK')
		}
		assert.ok(
			db.prepare(`SELECT id FROM rundowns WHERE id = ?`).get(id),
			'nothing may be deleted when BEGIN failed'
		)
		db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
	})
})

describe('rebaseTemplateClipsToRundownDay', () => {
	it('moves dated clip paths to the rundown day folder and keeps persistent media', async () => {
		const id = `test-template-rebase-${Date.now()}`
		const segmentId = `${id}-segment`
		const partId = `${id}-part`
		const pieceId = `${id}-piece`
		// Generated copy: 2026-12-22 18:30 Europe/Bratislava, no folder override.
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			id,
			JSON.stringify({ ...rundownDocument(id), expectedStartTime: Date.UTC(2026, 11, 22, 17, 30) })
		)
		db.prepare(`INSERT INTO segments (id, playlistId, rundownId, document) VALUES (?, NULL, ?, json('{}'))`).run(
			segmentId,
			id
		)
		db.prepare(
			`INSERT INTO parts (id, playlistId, rundownId, segmentId, document) VALUES (?, NULL, ?, ?, json('{}'))`
		).run(partId, id, segmentId)
		db.prepare(
			`INSERT INTO pieces (id, playlistId, segmentId, rundownId, partId, document) VALUES (?, NULL, ?, ?, ?, json(?))`
		).run(
			pieceId,
			segmentId,
			id,
			partId,
			JSON.stringify({
				name: 'HEADLINE1.mov',
				pieceType: 'headline',
				payload: {
					iluFile: '26_PROJEKTY/016_Spravy_360s/1217/HEADLINE1.mov',
					fileName: 'loops/bg_loop.mov',
					volume: 0.1
				}
			})
		)
		try {
			await rebaseTemplateClipsToRundownDay(id)
			const row = db.prepare(`SELECT document FROM pieces WHERE id = ?`).get(pieceId) as { document: string }
			const doc = JSON.parse(row.document)
			assert.deepEqual(doc.payload, {
				iluFile: '26_PROJEKTY/016_Spravy_360s/1222/HEADLINE1.mov',
				fileName: 'loops/bg_loop.mov',
				volume: 0.1
			})
			assert.equal(doc.name, 'HEADLINE1.mov')
		} finally {
			db.prepare(`DELETE FROM pieces WHERE id = ?`).run(pieceId)
			db.prepare(`DELETE FROM parts WHERE id = ?`).run(partId)
			db.prepare(`DELETE FROM segments WHERE id = ?`).run(segmentId)
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(id)
		}
	})
})
