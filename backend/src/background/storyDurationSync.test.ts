import assert from 'node:assert/strict'
import { describe, it, after, afterEach, beforeEach } from 'node:test'
import sqlite from 'node:sqlite'
import { db } from './db.js'
import { isPositiveDurationSeconds } from './storyDuration.js'
import {
	UNSET_DURATION_SQL,
	setStoryDurationSyncBeforeLocked,
	syncStoryDurationsForPart
} from './storyDurationSync.js'
import { createUser, updateUserProfile } from './auth/authStore.js'
import { resyncRundownsForPresenter } from './api/rundowns.js'

describe('UNSET_DURATION_SQL', () => {
	it('matches isPositiveDurationSeconds for JSON duration shapes', () => {
		const mem = new sqlite.DatabaseSync(':memory:')
		mem.exec('CREATE TABLE docs (id TEXT PRIMARY KEY, document JSON NOT NULL)')
		const insert = mem.prepare('INSERT INTO docs (id, document) VALUES (?, ?)')

		const cases: Array<{ id: string; document: Record<string, unknown> }> = [
			{ id: 'missing', document: {} },
			{ id: 'null', document: { duration: null } },
			{ id: 'zero', document: { duration: 0 } },
			{ id: 'neg', document: { duration: -2 } },
			{ id: 'pos-int', document: { duration: 8 } },
			{ id: 'pos-real', document: { duration: 8.5 } },
			{ id: 'str', document: { duration: '8' } },
			{ id: 'true', document: { duration: true } },
			{ id: 'false', document: { duration: false } }
		]

		for (const row of cases) {
			insert.run(row.id, JSON.stringify(row.document))
		}

		const select = mem.prepare(`SELECT ${UNSET_DURATION_SQL} AS unset FROM docs WHERE id = ?`)

		for (const row of cases) {
			const sqlUnset = Boolean(select.get(row.id)?.unset)
			const jsUnset = !isPositiveDurationSeconds(row.document.duration as number | undefined | null)
			assert.equal(sqlUnset, jsUnset, `${row.id}: SQL unset=${sqlUnset} JS unset=${jsUnset}`)
		}
	})
})

describe('syncStoryDurationsForPart', () => {
	const partId = 'story-duration-sync-test-part'
	const pieceId = 'story-duration-sync-test-piece'
	const rundownId = 'story-duration-sync-test-rundown'
	const segmentId = 'story-duration-sync-test-segment'

	function seedFixture(): void {
		db.prepare(
			`INSERT OR REPLACE INTO rundowns (id, playlistId, document) VALUES (?, NULL, ?)`
		).run(rundownId, JSON.stringify({ name: 'sync-test' }))
		db.prepare(
			`INSERT OR REPLACE INTO segments (id, playlistId, rundownId, document) VALUES (?, NULL, ?, ?)`
		).run(segmentId, rundownId, JSON.stringify({ name: 'sync-test-seg', rank: 0 }))
		// 30 chars @ default 15 CPS → 2s script duration; force onto headline
		db.prepare(
			`INSERT OR REPLACE INTO parts (id, playlistId, rundownId, segmentId, document) VALUES (?, NULL, ?, ?, ?)`
		).run(
			partId,
			rundownId,
			segmentId,
			JSON.stringify({
				name: 'sync-test-part',
				rank: 0,
				partType: 'ilu',
				script: 'a'.repeat(30),
				duration: 99
			})
		)
		db.prepare(
			`INSERT OR REPLACE INTO pieces (id, playlistId, rundownId, segmentId, partId, document) VALUES (?, NULL, ?, ?, ?, ?)`
		).run(
			pieceId,
			rundownId,
			segmentId,
			partId,
			JSON.stringify({ name: 'il', pieceType: 'headline', duration: '8', rank: 0 })
		)
	}

	function readPieceDuration(): unknown {
		const row = db.prepare(`SELECT document FROM pieces WHERE id = ?`).get(pieceId) as {
			document: string
		}
		return (JSON.parse(row.document) as { duration?: unknown }).duration
	}

	beforeEach(() => {
		seedFixture()
	})

	afterEach(() => {
		setStoryDurationSyncBeforeLocked(undefined)
	})

	after(() => {
		db.prepare(`DELETE FROM pieces WHERE id = ?`).run(pieceId)
		db.prepare(`DELETE FROM parts WHERE id = ?`).run(partId)
		db.prepare(`DELETE FROM segments WHERE id = ?`).run(segmentId)
		db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
	})

	it('force-repairs JSON string headline duration from ILU script reading time', async () => {
		await syncStoryDurationsForPart(partId)
		assert.equal(readPieceDuration(), 2)
	})

	it("re-times a rundown when its presenter's reading speed changes", async () => {
		const presenter = createUser({
			username: `sync-presenter-${Date.now()}`,
			password: 'test-password',
			displayName: 'Sync Presenter',
			role: 'presenter'
		})
		updateUserProfile(presenter.id, { scriptCps: 10 })
		db.prepare(`UPDATE rundowns SET document = ? WHERE id = ?`).run(
			// Real stored documents carry no id — it lives in its own column.
			JSON.stringify({ name: 'sync-test', presenterId: presenter.id }),
			rundownId
		)
		await syncStoryDurationsForPart(partId)
		assert.equal(readPieceDuration(), 3) // 30 chars @ 10 CPS

		updateUserProfile(presenter.id, { scriptCps: 30 })
		await resyncRundownsForPresenter(presenter.id)
		assert.equal(readPieceDuration(), 1) // 30 chars @ 30 CPS
	})

	it('fills an empty video On air from the probed source length', async () => {
		const videoId = 'story-duration-sync-test-video'
		db.prepare(
			`INSERT OR REPLACE INTO pieces (id, playlistId, rundownId, segmentId, partId, document) VALUES (?, NULL, ?, ?, ?, ?)`
		).run(
			videoId,
			rundownId,
			segmentId,
			partId,
			JSON.stringify({
				name: 'vt',
				pieceType: 'video',
				rank: 1,
				payload: { sourceDuration: 58000 }
			})
		)
		try {
			await syncStoryDurationsForPart(partId)
			const row = db.prepare(`SELECT document FROM pieces WHERE id = ?`).get(videoId) as {
				document: string
			}
			assert.equal((JSON.parse(row.document) as { duration?: unknown }).duration, 58)
		} finally {
			db.prepare(`DELETE FROM pieces WHERE id = ?`).run(videoId)
		}
	})

	it('leaves empty L3D On air alone (no part inherit fill)', async () => {
		const l3dId = 'story-duration-sync-test-l3d'
		db.prepare(
			`INSERT OR REPLACE INTO pieces (id, playlistId, rundownId, segmentId, partId, document) VALUES (?, NULL, ?, ?, ?, ?)`
		).run(
			l3dId,
			rundownId,
			segmentId,
			partId,
			JSON.stringify({ name: 'mod', pieceType: 'l3d-mod', rank: 1 })
		)
		try {
			await syncStoryDurationsForPart(partId)
			const row = db.prepare(`SELECT document FROM pieces WHERE id = ?`).get(l3dId) as {
				document: string
			}
			assert.equal((JSON.parse(row.document) as { duration?: unknown }).duration, undefined)
		} finally {
			db.prepare(`DELETE FROM pieces WHERE id = ?`).run(l3dId)
		}
	})

	it('serializes concurrent calls so the second waits for the first locked path', async () => {
		let enteredLocked = 0
		let releaseFirst!: () => void
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		let signalFirstEntered!: () => void
		const firstHasEntered = new Promise<void>((resolve) => {
			signalFirstEntered = resolve
		})

		setStoryDurationSyncBeforeLocked(async () => {
			enteredLocked += 1
			if (enteredLocked === 1) {
				signalFirstEntered()
				await firstHeld
			}
		})

		const first = syncStoryDurationsForPart(partId)
		await firstHasEntered
		const second = syncStoryDurationsForPart(partId)
		await Promise.resolve()
		await Promise.resolve()
		try {
			assert.equal(enteredLocked, 1, 'second call must not enter locked sync while the first is held')
		} finally {
			releaseFirst()
		}
		await Promise.all([first, second])
		assert.equal(enteredLocked, 2)
		assert.equal(readPieceDuration(), 2)
	})
})
