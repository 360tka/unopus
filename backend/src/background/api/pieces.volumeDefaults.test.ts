import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { db } from '../db.js'
import { ManifestFieldType, TypeManifestEntity, type TypeManifest } from '../interfaces.js'
import { initializeDefaults, mutations as settingsMutations } from './settings.js'
import {
	mutations as typeManifestMutations,
	registerTypeManifestsHandlers
} from './typeManifests.js'
import { mutations as piecesMutations } from './pieces.js'
import { mutations as partsMutations, registerPartsHandlers } from './parts.js'
import { registerSettingsHandlers } from './settings.js'
import { createUser, updateUser } from '../auth/authStore.js'
import { PIECE_TYPE_MANIFESTS } from '../manifest.js'
import type { Server, Socket } from 'socket.io'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PIECE_TYPE = 'vol-test-clip'
const RUNDOWN = 'vol-test-rundown'
const SEGMENT = 'vol-test-segment'
const PART = 'vol-test-part'

const manifest = {
	id: PIECE_TYPE,
	entityType: TypeManifestEntity.Piece,
	name: 'Vol test clip',
	payload: [{ id: 'volume', label: 'Volume', type: ManifestFieldType.Number, default: 0.7 }]
} as unknown as TypeManifest

/** `{ id: volume }` view of an override map (ignores the instance binding). */
function vols(raw: unknown): Record<string, number> {
	return Object.fromEntries(Object.entries((raw ?? {}) as Record<string, { volume: number }>).map(([id, o]) => [id, o.volume]))
}

function cleanup(): void {
	db.prepare(`DELETE FROM pieces WHERE partId = ?`).run(PART)
	db.prepare(`DELETE FROM parts WHERE id = ?`).run(PART)
	db.prepare(`DELETE FROM segments WHERE id = ?`).run(SEGMENT)
	db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(RUNDOWN)
	db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(PIECE_TYPE)
	db.prepare(`DELETE FROM settings WHERE id = 'settings'`).run()
}

/** Minimal rundown → segment → part tree the pieces under test hang off. */
function insertRundownSegmentPart(): void {
	db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
		RUNDOWN,
		JSON.stringify({
			id: RUNDOWN,
			playlistId: null,
			name: 'r',
			sync: false,
			isTemplate: false,
			payload: {}
		})
	)
	db.prepare(
		`INSERT INTO segments (id, playlistId, rundownId, document) VALUES (?, NULL, ?, json(?))`
	).run(SEGMENT, RUNDOWN, JSON.stringify({ id: SEGMENT, rundownId: RUNDOWN, name: 's', rank: 0 }))
	db.prepare(
		`INSERT INTO parts (id, playlistId, rundownId, segmentId, document) VALUES (?, NULL, ?, ?, json(?))`
	).run(
		PART,
		RUNDOWN,
		SEGMENT,
		JSON.stringify({ id: PART, rundownId: RUNDOWN, segmentId: SEGMENT, name: 'p', rank: 0 })
	)
}

async function createPiece(payload?: Record<string, number>) {
	const { result, error } = await piecesMutations.create({
		playlistId: null,
		rundownId: RUNDOWN,
		segmentId: SEGMENT,
		partId: PART,
		name: 'p',
		pieceType: PIECE_TYPE,
		...(payload ? { payload } : {})
	} as never)
	assert.equal(error, undefined)
	return result!
}

describe('piece creation uses site volume defaults', () => {
	beforeEach(async () => {
		cleanup()
		const { error } = await typeManifestMutations.create(manifest)
		assert.equal(error, undefined)
		insertRundownSegmentPart()
	})
	afterEach(cleanup)

	it('falls back to the manifest default without an override', async () => {
		const piece = await createPiece()
		assert.equal(piece.payload.volume, 0.7)
	})

	it('uses the site override, but a caller-provided volume still wins', async () => {
		const created = await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		assert.equal(created.error, undefined)
		assert.deepEqual(vols(created.result?.pieceVolumeDefaults), { [PIECE_TYPE]: 0.2 })

		assert.equal((await createPiece()).payload.volume, 0.2)
		assert.equal((await createPiece({ volume: 0.9 })).payload.volume, 0.9)
	})

	it('reverts to the manifest default once the override is removed', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		const updated = await settingsMutations.update({ pieceVolumeDefaults: {} })
		assert.equal(updated.error, undefined)
		assert.deepEqual(vols(updated.result?.pieceVolumeDefaults), {})
		assert.equal((await createPiece()).payload.volume, 0.7)
	})
})

describe('piece creation fails closed when site defaults are unreadable', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
		insertRundownSegmentPart()
		db.prepare(`INSERT INTO settings (id, document) VALUES ('settings', ?)`).run('{not json')
	})
	afterEach(cleanup)

	it('returns an error and creates no piece on a corrupt settings document', async () => {
		const mute = mock.method(console, 'error', () => undefined)
		const { result, error } = await piecesMutations.create({
			playlistId: null,
			rundownId: RUNDOWN,
			segmentId: SEGMENT,
			partId: PART,
			name: 'p',
			pieceType: PIECE_TYPE
		} as never)
		mute.mock.restore()
		assert.equal(result, undefined)
		assert.ok(error)
		const count = db.prepare(`SELECT COUNT(*) AS n FROM pieces WHERE partId = ?`).get(PART) as {
			n: number
		}
		assert.equal(count.n, 0)
	})

	it('still succeeds when the caller supplies volume or the type has no volume field', async () => {
		const NO_VOL = 'vol-test-novol'
		await typeManifestMutations.create({
			id: NO_VOL,
			entityType: TypeManifestEntity.Piece,
			name: 'No vol',
			payload: []
		} as unknown as TypeManifest)
		const mute = mock.method(console, 'error', () => undefined)
		try {
			assert.equal((await createPiece({ volume: 0.4 })).payload.volume, 0.4)
			const { error } = await piecesMutations.create({
				playlistId: null,
				rundownId: RUNDOWN,
				segmentId: SEGMENT,
				partId: PART,
				name: 'p',
				pieceType: NO_VOL
			} as never)
			assert.equal(error, undefined)
		} finally {
			mute.mock.restore()
			db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(NO_VOL)
		}
	})

	it('fails a preset part create before inserting the part, and succeeds once settings are valid', async () => {
		const PART_TYPE = 'vol-test-parttype'
		await typeManifestMutations.create({
			id: PART_TYPE,
			entityType: TypeManifestEntity.Part,
			name: 'Vol test part',
			payload: []
		} as unknown as TypeManifest)
		const presetPart = {
			playlistId: null,
			rundownId: RUNDOWN,
			segmentId: SEGMENT,
			id: 'vol-test-preset-part',
			name: 'preset',
			partType: PART_TYPE,
			fromPreset: true,
			presetPieces: [{ pieceType: PIECE_TYPE }]
		} as never
		const partCount = () =>
			(
				db.prepare(`SELECT COUNT(*) AS n FROM parts WHERE id = 'vol-test-preset-part'`).get() as {
					n: number
				}
			).n
		const mute = mock.method(console, 'error', () => undefined)
		try {
			const failed = await partsMutations.create(presetPart)
			assert.equal(failed.result, undefined)
			assert.ok(failed.error)
			assert.notEqual(failed.error.message, 'No part type manifests exist')
			assert.ok(mute.mock.callCount() > 0, 'settings read error was logged')
			assert.equal(partCount(), 0)

			db.prepare(`DELETE FROM settings WHERE id = 'settings'`).run()
			const realRead = typeManifestMutations.read
			const read = mock.method(typeManifestMutations, 'read', async (p: never) =>
				(p as { entityType?: string }).entityType === TypeManifestEntity.Piece
					? { error: new Error('manifests down') }
					: realRead.call(typeManifestMutations, p)
			)
			const unreadable = await partsMutations.create(presetPart)
			read.mock.restore()
			assert.equal(unreadable.error?.message, 'manifests down')
			assert.equal(partCount(), 0)

			const unknown = await partsMutations.create({
				...(presetPart as object),
				presetPieces: [{ pieceType: PIECE_TYPE }, { pieceType: 'vol-test-missing' }]
			} as never)
			assert.match(String(unknown.error?.message), /vol-test-missing/)
			assert.equal(partCount(), 0)

			const untyped = await partsMutations.create({
				...(presetPart as object),
				presetPieces: [{ pieceType: '' }]
			} as never)
			assert.equal(untyped.error, undefined, 'an empty piece type still means the default type')
			await partsMutations.delete({ id: 'vol-test-preset-part' })

			// A piece failing after the part and an earlier piece were saved removes both.
			const realCreate = piecesMutations.create
			let creates = 0
			const failSecond = mock.method(piecesMutations, 'create', async (p: never) =>
				++creates === 2 ? { error: new Error('settings down') } : realCreate.call(piecesMutations, p)
			)
			const partial = await partsMutations.create({
				...(presetPart as object),
				presetPieces: [{ pieceType: PIECE_TYPE }, { pieceType: PIECE_TYPE }]
			} as never)
			failSecond.mock.restore()
			assert.equal(creates, 2)
			assert.equal(partial.error?.message, 'settings down')
			assert.equal(partCount(), 0)
			const orphans = db
				.prepare(`SELECT COUNT(*) AS n FROM pieces WHERE partId = 'vol-test-preset-part'`)
				.get() as { n: number }
			assert.equal(orphans.n, 0)

			// When that cleanup fails too, the socket ack says so.
			const failCreate = mock.method(piecesMutations, 'create', async () => ({
				error: new Error('settings down')
			}))
			const failDelete = mock.method(partsMutations, 'delete', async () => ({
				error: new Error('db locked')
			}))
			let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
			registerPartsHandlers(
				{
					data: { user: { role: 'editor' } },
					on: (_e: string, h: typeof handler) => {
						handler = h
					}
				} as unknown as Socket,
				{} as Server
			)
			const ack = await new Promise<unknown>((resolve) => void handler('create', presetPart, resolve))
			failCreate.mock.restore()
			failDelete.mock.restore()
			assert.match((ack as { error: string }).error, /settings down.*could not be removed.*db locked/)
			await partsMutations.delete({ id: 'vol-test-preset-part' })

			const created = mock.method(piecesMutations, 'create')
			const ok = await partsMutations.create(presetPart)
			const passed = created.mock.calls[0].arguments[0] as { payload?: unknown }
			created.mock.restore()
			assert.deepEqual(passed.payload, {}, 'derived defaults are not passed as caller values')
			assert.equal(ok.error, undefined)
			assert.equal(partCount(), 1)
			const n = db
				.prepare(
					`SELECT COUNT(*) AS n, json_extract(document, '$.payload.volume') AS volume FROM pieces WHERE partId = 'vol-test-preset-part'`
				)
				.get() as { n: number; volume: number }
			assert.equal(n.n, 1)
			assert.equal(n.volume, 0.7)
		} finally {
			mute.mock.restore()
			db.prepare(`DELETE FROM pieces WHERE partId = 'vol-test-preset-part'`).run()
			db.prepare(`DELETE FROM parts WHERE id = 'vol-test-preset-part'`).run()
			db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(PART_TYPE)
		}
	})
})

describe('settings pieceVolumeDefaults persistence', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
	})
	afterEach(cleanup)

	it('clamps, drops invalid entries and ids with no Piece manifest, and leaves the map alone when omitted', async () => {
		await settingsMutations.create({ coreUrl: '127.0.0.1' })
		let res = await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: 5, ghost: 0.5, bad: 'x' as unknown as number }
		})
		assert.deepEqual(vols(res.result?.pieceVolumeDefaults), { [PIECE_TYPE]: 1 })

		// An update that omits the key leaves it alone.
		res = await settingsMutations.update({ coreUrl: '127.0.0.1' })
		assert.deepEqual(vols(res.result?.pieceVolumeDefaults), { [PIECE_TYPE]: 1 })
	})

	it('replaces the whole map atomically: {a,b} then {c} is exactly {c}', async () => {
		const [a, b, c] = ['vol-test-a', 'vol-test-b', 'vol-test-c']
		const ids = [a, b, c]
		for (const id of ids)
			await typeManifestMutations.create({ ...manifest, id } as unknown as TypeManifest)
		try {
			await settingsMutations.create({ pieceVolumeDefaults: { [a]: 0.1, [b]: 0.2 } })
			const res = await settingsMutations.update({
				pieceVolumeDefaults: { [c]: 0.3 },
				coreUrl: '127.0.0.1'
			})
			assert.equal(res.error, undefined)
			assert.deepEqual(vols(res.result?.pieceVolumeDefaults), { [c]: 0.3 })
			assert.equal(res.result?.coreUrl, '127.0.0.1')
		} finally {
			for (const id of ids) db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(id)
		}
	})

	it('a stale form cannot resurrect an override whose Piece type was deleted', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		await typeManifestMutations.delete({ id: PIECE_TYPE, entityType: TypeManifestEntity.Piece })
		const res = await settingsMutations.update({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		assert.equal(res.error, undefined)
		assert.deepEqual(vols(res.result?.pieceVolumeDefaults), {})
	})

	it('fails the save, keeping stored overrides, when the manifest read fails', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		const original = db.prepare.bind(db)
		const mute = mock.method(console, 'error', () => undefined)
		mock.method(db, 'prepare', (sql: string) => {
			if (sql.includes('FROM typeManifests')) throw new Error('db down')
			return original(sql)
		})
		const res = await settingsMutations.update({ pieceVolumeDefaults: {} })
		mock.restoreAll()
		mute.mock.restore()
		assert.ok(res.error)
		assert.deepEqual(vols((await settingsMutations.readRaw()).result?.pieceVolumeDefaults), {
			[PIECE_TYPE]: 0.2
		})
	})
})

describe('site overrides are dropped when their piece type goes away', () => {
	const OTHER = 'vol-test-other'
	const seed = async () => {
		await typeManifestMutations.create(manifest)
		await typeManifestMutations.create({ ...manifest, id: OTHER } as unknown as TypeManifest)
		await settingsMutations.create({
			pieceVolumeDefaults: { [PIECE_TYPE]: 0.2, [OTHER]: 0.3, ghost: 0.4 }
		})
	}
	const overrides = () =>
		(
			JSON.parse(
				(
					db.prepare(`SELECT document FROM settings WHERE id = 'settings'`).get() as {
						document: string
					}
				).document
			) as { pieceVolumeDefaults: Record<string, { volume: number }> }
		).pieceVolumeDefaults
	beforeEach(async () => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(OTHER)
		await seed()
	})
	afterEach(() => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(OTHER)
	})

	it('single delete removes only that type override', async () => {
		await typeManifestMutations.delete({ id: PIECE_TYPE, entityType: TypeManifestEntity.Piece })
		assert.deepEqual(vols(overrides()), { [OTHER]: 0.3, ghost: 0.4 })
	})

	it('deleting a non-piece manifest with the same id keeps the override', async () => {
		await typeManifestMutations.delete({ id: PIECE_TYPE, entityType: TypeManifestEntity.Part })
		assert.deepEqual(vols(overrides()), { [PIECE_TYPE]: 0.2, [OTHER]: 0.3, ghost: 0.4 })
	})

	it('delete-all of piece types clears the map', async () => {
		await typeManifestMutations.deleteByEntityType(TypeManifestEntity.Piece)
		assert.deepEqual(vols(overrides()), {})
	})

	it('renaming a piece type drops the old id override', async () => {
		const { error } = await typeManifestMutations.update({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			update: { ...manifest, id: 'vol-test-renamed' }
		} as never)
		db.prepare(`DELETE FROM typeManifests WHERE id = 'vol-test-renamed'`).run()
		assert.equal(error, undefined)
		assert.deepEqual(vols(overrides()), { [OTHER]: 0.3, ghost: 0.4 })
	})
})

describe('manifest edits and resets keep overrides correctly', () => {
	const OTHER = 'vol-test-other'
	beforeEach(() => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(OTHER)
	})
	afterEach(() => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(OTHER)
	})
	const stored = () =>
		(
			settingsMutations.readRaw as () => Promise<{ result?: { pieceVolumeDefaults?: unknown } }>
		)().then((r) => r.result?.pieceVolumeDefaults)

	it('drops the override when a Piece manifest changes entity type, keeps it on same-id edits', async () => {
		await typeManifestMutations.create(manifest)
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		await typeManifestMutations.update({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			update: { ...manifest, name: 'renamed only' }
		} as never)
		assert.deepEqual(vols(await stored()), { [PIECE_TYPE]: 0.2 })
		await typeManifestMutations.update({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			update: { ...manifest, entityType: TypeManifestEntity.Part }
		} as never)
		assert.deepEqual(vols(await stored()), {})
	})

	it('reset keeps overrides for reseeded piece ids and drops ids that no longer exist', async () => {
		const bundledId = (PIECE_TYPE_MANIFESTS[0] as { id: string }).id
		await typeManifestMutations.create(manifest)
		await settingsMutations.create({
			pieceVolumeDefaults: { [bundledId]: 0.25, [PIECE_TYPE]: 0.2, ghost: 0.4 }
		})
		const backup = db.prepare(`SELECT * FROM typeManifests`).all() as Array<Record<string, unknown>>
		try {
			const { error } = await settingsMutations.reset()
			assert.equal(error, undefined)
			assert.deepEqual(vols(await stored()), { [bundledId]: 0.25 })
		} finally {
			db.prepare(`DELETE FROM typeManifests`).run()
			for (const r of backup) {
				db.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, ?, ?)`).run(
					r.id as string,
					r.document as string,
					r.entityType as string
				)
			}
		}
	})
})

describe('reset retires overrides atomically with the manifest deletion', () => {
	const bundledId = (PIECE_TYPE_MANIFESTS[0] as { id: string }).id
	let backup: Array<Record<string, unknown>> = []
	beforeEach(async () => {
		cleanup()
		backup = db.prepare(`SELECT * FROM typeManifests`).all() as Array<Record<string, unknown>>
		await typeManifestMutations.create(manifest)
		await settingsMutations.create({
			pieceVolumeDefaults: { [bundledId]: 0.25, [PIECE_TYPE]: 0.2 }
		})
	})
	afterEach(() => {
		mock.restoreAll()
		cleanup()
		db.prepare(`DELETE FROM typeManifests`).run()
		for (const r of backup) {
			db.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, ?, ?)`).run(
				r.id as string,
				r.document as string,
				r.entityType as string
			)
		}
	})
	const stored = async () => (await settingsMutations.readRaw()).result?.pieceVolumeDefaults

	it('a mid-seed failure rolls back everything: manifests and overrides are unchanged', async () => {
		const before = db.prepare(`SELECT id, entityType FROM typeManifests ORDER BY id`).all()
		const mute = mock.method(console, 'error', () => undefined)
		const realPrepare = db.prepare.bind(db)
		let inserts = 0
		mock.method(db, 'prepare', (sql: string) => {
			if (/INSERT INTO typeManifests/.test(sql) && ++inserts === 3) throw new Error('seed down')
			return realPrepare(sql)
		})
		const { error } = await settingsMutations.reset()
		mock.restoreAll()
		mute.mock.restore()
		assert.match(String(error?.message), /seed down/)
		assert.deepEqual(
			db.prepare(`SELECT id, entityType FROM typeManifests ORDER BY id`).all(),
			before
		)
		assert.deepEqual(vols(await stored()), { [bundledId]: 0.25, [PIECE_TYPE]: 0.2 })
	})

	it('keeps overrides for a piece id that exists only in the current asset files', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'assets-'))
		const prev = process.env.SOFIE_MEGAREPO_ASSETS
		try {
			const pieces = [...PIECE_TYPE_MANIFESTS, { ...manifest, id: 'vol-test-new-builtin' }]
			writeFileSync(join(dir, 'sofie-rundown-editor-piece-types.json'), JSON.stringify(pieces))
			writeFileSync(join(dir, 'sofie-rundown-editor-part-types.json'), '[]')
			writeFileSync(join(dir, 'sofie-rundown-editor-segment-types.json'), '[]')
			process.env.SOFIE_MEGAREPO_ASSETS = dir
			db.prepare(
				`UPDATE settings SET document = json_set(document, '$.pieceVolumeDefaults', json(?)) WHERE id = 'settings'`
			).run(JSON.stringify({ 'vol-test-new-builtin': 0.3, [PIECE_TYPE]: 0.2 }))
			const { error } = await settingsMutations.reset()
			assert.equal(error, undefined)
			assert.deepEqual(vols(await stored()), { 'vol-test-new-builtin': 0.3 })
			assert.ok(db.prepare(`SELECT 1 FROM typeManifests WHERE id = 'vol-test-new-builtin'`).get())
		} finally {
			if (prev === undefined) delete process.env.SOFIE_MEGAREPO_ASSETS
			else process.env.SOFIE_MEGAREPO_ASSETS = prev
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not revive an override that was already bound to another instance', async () => {
		db.prepare(
			`UPDATE settings SET document = json_set(document, '$.pieceVolumeDefaults', json(?)) WHERE id = 'settings'`
		).run(JSON.stringify({ [bundledId]: { volume: 0.25, instanceId: 'other' } }))
		const { error } = await settingsMutations.reset()
		assert.equal(error, undefined)
		assert.deepEqual(await stored(), {})
	})

	it('falls back to the startup snapshot when the live asset files are malformed', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'assets-bad-'))
		const prev = process.env.SOFIE_MEGAREPO_ASSETS
		const mute = mock.method(console, 'warn', () => undefined)
		try {
			writeFileSync(join(dir, 'sofie-rundown-editor-piece-types.json'), '{not json')
			writeFileSync(join(dir, 'sofie-rundown-editor-part-types.json'), '[]')
			writeFileSync(join(dir, 'sofie-rundown-editor-segment-types.json'), '[]')
			process.env.SOFIE_MEGAREPO_ASSETS = dir
			const res = await settingsMutations.reset()
			assert.equal(res.error, undefined)
			assert.equal(res.usedStartupSnapshot, true)
			assert.deepEqual(vols(await stored()), { [bundledId]: 0.25 })
			assert.ok(db.prepare(`SELECT 1 FROM typeManifests WHERE id = ?`).get(bundledId))
		} finally {
			mute.mock.restore()
			if (prev === undefined) delete process.env.SOFIE_MEGAREPO_ASSETS
			else process.env.SOFIE_MEGAREPO_ASSETS = prev
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('a failure while pruning rolls the deletion back (nothing pruned, nothing deleted)', async () => {
		db.prepare(`UPDATE settings SET document = '{not json' WHERE id = 'settings'`).run()
		const mute = mock.method(console, 'error', () => undefined)
		const { error } = await settingsMutations.reset()
		mute.mock.restore()
		assert.ok(error)
		const row = db.prepare(`SELECT id FROM typeManifests WHERE id = ?`).get(PIECE_TYPE)
		assert.ok(row, 'manifests were not deleted')
	})
})

describe('reload with orphan removal is atomic', () => {
	const bundledId = (PIECE_TYPE_MANIFESTS[0] as { id: string }).id
	let backup: Array<Record<string, unknown>> = []
	beforeEach(async () => {
		cleanup()
		backup = db.prepare(`SELECT * FROM typeManifests`).all() as Array<Record<string, unknown>>
		await typeManifestMutations.create(manifest)
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(bundledId)
		await typeManifestMutations.create(PIECE_TYPE_MANIFESTS[0] as TypeManifest)
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
	})
	afterEach(() => {
		mock.restoreAll()
		cleanup()
		db.prepare(`DELETE FROM typeManifests`).run()
		for (const r of backup) {
			db.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, ?, ?)`).run(
				r.id as string,
				r.document as string,
				r.entityType as string
			)
		}
	})
	const nameOf = (id: string) =>
		(
			db
				.prepare(`SELECT json_extract(document, '$.name') AS n FROM typeManifests WHERE id = ?`)
				.get(id) as { n: string } | undefined
		)?.n

	it('rolls back the preceding replacements when pruning an orphan Piece fails', async () => {
		db.prepare(
			`UPDATE typeManifests SET document = json_set(document, '$.name', 'locally edited') WHERE id = ?`
		).run(bundledId)
		db.prepare(`UPDATE settings SET document = '{not json' WHERE id = 'settings'`).run()
		const mute = mock.method(console, 'error', () => undefined)
		const { error } = await settingsMutations.reloadManifestsFromAssets({ removeOrphans: true })
		mute.mock.restore()
		assert.ok(error)
		assert.equal(nameOf(bundledId), 'locally edited', 'replacement was rolled back')
		assert.ok(nameOf(PIECE_TYPE), 'orphan was not deleted')
	})

	it('commits replacements, orphan deletion and override pruning together on success', async () => {
		db.prepare(
			`UPDATE typeManifests SET document = json_set(document, '$.name', 'locally edited') WHERE id = ?`
		).run(bundledId)
		const { error } = await settingsMutations.reloadManifestsFromAssets({ removeOrphans: true })
		assert.equal(error, undefined)
		assert.notEqual(nameOf(bundledId), 'locally edited')
		assert.equal(nameOf(PIECE_TYPE), undefined)
		assert.deepEqual(vols((await settingsMutations.readRaw()).result?.pieceVolumeDefaults), {})
	})
})

describe('settings reset/reload acks are wire-visible', () => {
	const run = (role: string, action: string, payload?: unknown) => {
		let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
		const socket = {
			data: { user: { role } },
			on: (_e: string, h: typeof handler) => {
				handler = h
			}
		} as unknown as Socket
		registerSettingsHandlers(socket, {} as Server)
		return new Promise<unknown>((resolve) => void handler(action, payload, resolve))
	}
	it('acks { ok: true } on success, with a JSON round-trip intact', async () => {
		const backup = db.prepare(`SELECT * FROM typeManifests`).all() as Array<Record<string, unknown>>
		try {
			for (const action of ['reloadManifests', 'reset']) {
				const ack = await run('editor', action)
				assert.deepEqual(JSON.parse(JSON.stringify(ack)), { ok: true })
			}
		} finally {
			db.prepare(`DELETE FROM typeManifests`).run()
			for (const r of backup) {
				db.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, ?, ?)`).run(
					r.id as string,
					r.document as string,
					r.entityType as string
				)
			}
		}
	})
	it('acks { ok: false, error } for a forbidden role', async () => {
		for (const action of ['reloadManifests', 'reset']) {
			const ack = JSON.parse(JSON.stringify(await run('viewer', action))) as {
				ok: boolean
				error: string
			}
			assert.equal(ack.ok, false)
			assert.match(ack.error, /Forbidden/)
		}
	})
})

describe('settings socket re-checks the role at write time', () => {
	it('rejects a demoted editor with an open socket', async () => {
		const user = createUser({
			username: `vol-demote-${Date.now()}`,
			password: 'pw-123456',
			displayName: 'd',
			role: 'editor'
		})
		try {
			let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
			const socket = {
				data: { user: { id: user.id, role: 'editor' } },
				on: (_e: string, h: typeof handler) => {
					handler = h
				}
			} as unknown as Socket
			registerSettingsHandlers(socket, {} as Server)
			const call = () =>
				new Promise<unknown>(
					(resolve) => void handler('update', { pieceVolumeDefaults: {} }, resolve)
				)
			assert.doesNotMatch(String(((await call()) as Error)?.message), /Forbidden/)
			updateUser(user.id, { role: 'viewer' })
			const res = await call()
			assert.ok(res instanceof Error)
			assert.match(res.message, /Forbidden/)
		} finally {
			db.prepare(`DELETE FROM users WHERE id = ?`).run(user.id)
			cleanup()
		}
	})
})

describe('manifest delete is guarded by the reviewed revision', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
	})
	afterEach(cleanup)
	const revisionOf = async () =>
		(
			(await typeManifestMutations.readOne(PIECE_TYPE, TypeManifestEntity.Piece))
				.result as TypeManifest
		).revision
	const present = () => db.prepare(`SELECT 1 FROM typeManifests WHERE id = ?`).get(PIECE_TYPE)

	it('refuses a mismatched revision and leaves manifest and override intact', async () => {
		const mute = mock.method(console, 'error', () => undefined)
		const { error } = await typeManifestMutations.delete({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			expectedRevision: 'stale'
		})
		mute.mock.restore()
		assert.match(String(error?.message), /changed since/)
		assert.ok(present())
		assert.deepEqual(vols((await settingsMutations.readRaw()).result?.pieceVolumeDefaults), {
			[PIECE_TYPE]: 0.2
		})
	})

	it('deletes on a matching revision, and a rewrite changes the revision', async () => {
		const before = await revisionOf()
		assert.ok(before)
		await typeManifestMutations.update({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			update: { ...manifest, name: 'renamed' }
		})
		assert.notEqual(await revisionOf(), before)
		const { error } = await typeManifestMutations.delete({
			id: PIECE_TYPE,
			entityType: TypeManifestEntity.Piece,
			expectedRevision: await revisionOf()
		})
		assert.equal(error, undefined)
		assert.equal(present(), undefined)
	})
})

describe('typeManifests socket re-checks the role at write time', () => {
	it('rejects a demoted editor with an open socket from deleting Piece manifests', async () => {
		const user = createUser({
			username: `vol-demote-tm-${Date.now()}`,
			password: 'pw-123456',
			displayName: 'd',
			role: 'editor'
		})
		try {
			cleanup()
			await typeManifestMutations.create(manifest)
			let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
			const socket = {
				data: { user: { id: user.id, role: 'editor' } },
				on: (_e: string, h: typeof handler) => {
					handler = h
				}
			} as unknown as Socket
			registerTypeManifestsHandlers(socket, {} as Server)
			updateUser(user.id, { role: 'viewer' })
			const res = await new Promise<unknown>(
				(resolve) =>
					void handler('delete', { id: PIECE_TYPE, entityType: TypeManifestEntity.Piece }, resolve)
			)
			assert.ok(res instanceof Error)
			assert.match(res.message, /Forbidden/)
			assert.ok(db.prepare(`SELECT id FROM typeManifests WHERE id = ?`).get(PIECE_TYPE))
		} finally {
			db.prepare(`DELETE FROM users WHERE id = ?`).run(user.id)
			cleanup()
		}
	})
})

describe('copying pieces preserves an absent volume', () => {
	const NO_DEFAULT = 'vol-test-nodefault'
	const noDefaultManifest = {
		id: NO_DEFAULT,
		entityType: TypeManifestEntity.Piece,
		name: 'No default',
		payload: [{ id: 'volume', label: 'Volume', type: ManifestFieldType.Number }]
	} as unknown as TypeManifest

	beforeEach(async () => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(NO_DEFAULT)
		await typeManifestMutations.create(manifest)
		await typeManifestMutations.create(noDefaultManifest)
		insertRundownSegmentPart()
	})
	afterEach(() => {
		cleanup()
		db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(NO_DEFAULT)
	})

	it('does not inject site override or fallback into a copy without volume', async () => {
		await settingsMutations.create({
			pieceVolumeDefaults: { [NO_DEFAULT]: 0.2, [PIECE_TYPE]: 0.2 }
		})
		const { result: src } = await piecesMutations.create(
			{
				playlistId: null,
				rundownId: RUNDOWN,
				segmentId: SEGMENT,
				partId: PART,
				name: 'src',
				pieceType: NO_DEFAULT,
				payload: {}
			} as never,
			{ preserveAbsentVolume: true }
		)
		assert.equal(src!.payload.volume, undefined)
		const copy = await piecesMutations.createPieceCopy({ id: src!.id } as never)
		assert.equal(copy.error, undefined)
		assert.equal(copy.result!.payload.volume, undefined)
	})

	it('still applies the manifest default (not the site override) on a copy', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		const { result: src } = await piecesMutations.create(
			{
				playlistId: null,
				rundownId: RUNDOWN,
				segmentId: SEGMENT,
				partId: PART,
				name: 'src',
				pieceType: PIECE_TYPE,
				payload: {}
			} as never,
			{ preserveAbsentVolume: true }
		)
		assert.equal(src!.payload.volume, 0.7)
	})
})

describe('manifest instance identity', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
	})
	afterEach(() => {
		mock.restoreAll()
		cleanup()
	})
	const key = { id: PIECE_TYPE, entityType: TypeManifestEntity.Piece }
	const load = async () =>
		(await typeManifestMutations.readOne(PIECE_TYPE, TypeManifestEntity.Piece)).result as TypeManifest
	/** Delete and recreate the identical document: same id, same content, new instance. */
	const recreate = async () => {
		await typeManifestMutations.delete(key)
		await typeManifestMutations.create(manifest)
		return load()
	}

	it('assigns a server-owned instanceId on create, ignoring a client-supplied one', async () => {
		const first = await load()
		assert.ok(first.instanceId)
		await typeManifestMutations.delete(key)
		await typeManifestMutations.create({ ...manifest, instanceId: 'forged' } as TypeManifest)
		const second = await load()
		assert.ok(second.instanceId)
		assert.notEqual(second.instanceId, 'forged')
		assert.notEqual(second.instanceId, first.instanceId)
	})

	it('keeps the instance across edits, starts a new one on rename, ignoring a client-supplied one', async () => {
		const before = await load()
		await typeManifestMutations.update({
			...key,
			update: { ...manifest, name: 'edited', instanceId: 'forged' } as TypeManifest
		})
		assert.equal((await load()).instanceId, before.instanceId)
		const renamed = await typeManifestMutations.update({
			...key,
			update: { ...manifest, id: 'vol-test-renamed' } as TypeManifest
		})
		try {
			assert.ok(renamed.result?.instanceId)
			assert.notEqual(renamed.result?.instanceId, 'forged')
			assert.notEqual(renamed.result?.instanceId, before.instanceId)
		} finally {
			db.prepare(`DELETE FROM typeManifests WHERE id = 'vol-test-renamed'`).run()
		}
	})

	it('recreating an identical document gives a different revision, refusing old delete and update', async () => {
		const old = await load()
		const fresh = await recreate()
		assert.notEqual(fresh.revision, old.revision)
		const mute = mock.method(console, 'error', () => undefined)
		const del = await typeManifestMutations.delete({ ...key, expectedRevision: old.revision })
		const upd = await typeManifestMutations.update({
			...key,
			update: { ...manifest, name: 'late edit' } as TypeManifest,
			expectedRevision: old.revision
		})
		mute.mock.restore()
		assert.equal((del.error as { code?: string }).code, 'STALE_MANIFEST')
		assert.equal((upd.error as { code?: string }).code, 'STALE_MANIFEST')
		assert.equal((await load()).name, manifest.name, 'no write happened')
		const ok = await typeManifestMutations.update({
			...key,
			update: { ...manifest, name: 'fine' } as TypeManifest,
			expectedRevision: fresh.revision
		})
		assert.equal(ok.error, undefined)
		assert.notEqual(ok.result?.revision, fresh.revision)
	})

	it('a stale settings save with the old instanceId does not apply to the recreated type', async () => {
		const old = await load()
		await settingsMutations.create({})
		await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: { volume: 0.2, instanceId: old.instanceId } }
		})
		await recreate()
		const res = await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: { volume: 0.2, instanceId: old.instanceId } }
		})
		assert.equal(res.error, undefined)
		assert.deepEqual(res.result?.pieceVolumeDefaults, {})
	})

	it('a stale settings save leaves the recreated type\'s own override in place', async () => {
		const old = await load()
		const fresh = await recreate()
		await settingsMutations.create({})
		const current = { [PIECE_TYPE]: { volume: 0.5, instanceId: fresh.instanceId } }
		await settingsMutations.update({ pieceVolumeDefaults: current })
		const res = await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: { volume: 0.2, instanceId: old.instanceId } }
		})
		assert.deepEqual(res.result?.pieceVolumeDefaults, current)
		const cleared = await settingsMutations.update({ pieceVolumeDefaults: {} })
		assert.deepEqual(cleared.result?.pieceVolumeDefaults, {}, 'an absent id is still a removal')
	})

	it('a stale settings save cannot restore an override after renaming away and back', async () => {
		const old = await load()
		const bound = { [PIECE_TYPE]: { volume: 0.2, instanceId: old.instanceId } }
		await settingsMutations.create({})
		await settingsMutations.update({ pieceVolumeDefaults: bound })
		const away = { ...manifest, id: 'vol-test-renamed' } as TypeManifest
		assert.equal((await typeManifestMutations.update({ ...key, update: away })).error, undefined)
		const back = await typeManifestMutations.update({ ...key, id: away.id, update: manifest })
		assert.equal(back.error, undefined)
		const res = await settingsMutations.update({ pieceVolumeDefaults: bound })
		assert.deepEqual(res.result?.pieceVolumeDefaults, {})
	})

	it('an override applies only to the matching instance, and is bound on save', async () => {
		insertRundownSegmentPart()
		const current = await load()
		await settingsMutations.create({})
		const saved = await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: { volume: 0.2, instanceId: current.instanceId } }
		})
		assert.deepEqual(saved.result?.pieceVolumeDefaults, {
			[PIECE_TYPE]: { volume: 0.2, instanceId: current.instanceId }
		})
		assert.equal((await createPiece()).payload.volume, 0.2)
		// Forge a binding to some other instance directly in storage: it must stay inert.
		db.prepare(
			`UPDATE settings SET document = json_set(document, '$.pieceVolumeDefaults', json(?)) WHERE id = 'settings'`
		).run(JSON.stringify({ [PIECE_TYPE]: { volume: 0.2, instanceId: 'other' } }))
		assert.equal((await createPiece()).payload.volume, 0.7)
	})

	it('an unbound legacy override is bound to the current instance by a save', async () => {
		const current = await load()
		await settingsMutations.create({})
		const saved = await settingsMutations.update({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.4 } })
		assert.deepEqual(saved.result?.pieceVolumeDefaults, {
			[PIECE_TYPE]: { volume: 0.4, instanceId: current.instanceId }
		})
	})

	it('startup migration assigns instances to old rows and binds legacy overrides, idempotently', async () => {
		db.prepare(
			`UPDATE typeManifests SET document = json_remove(document, '$.instanceId') WHERE id = ?`
		).run(PIECE_TYPE)
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.4, ghost: 0.5 } })
		await initializeDefaults()
		const migrated = await load()
		assert.ok(migrated.instanceId)
		const expected = { [PIECE_TYPE]: { volume: 0.4, instanceId: migrated.instanceId } }
		assert.deepEqual((await settingsMutations.readRaw()).result?.pieceVolumeDefaults, expected)
		await initializeDefaults()
		assert.equal((await load()).instanceId, migrated.instanceId)
		assert.deepEqual((await settingsMutations.readRaw()).result?.pieceVolumeDefaults, expected)
	})
})

describe('reset/reload ack a committed change whose follow-up read fails as ok with a warning', () => {
	afterEach(() => mock.restoreAll())
	it('acks { ok: true, warning } instead of failing', async () => {
		const backup = db.prepare(`SELECT * FROM typeManifests`).all() as Array<Record<string, unknown>>
		try {
			for (const action of ['reloadManifests', 'reset']) {
				const mute = mock.method(console, 'error', () => undefined)
				mock.method(settingsMutations, 'read', async () => ({ error: new Error('read down') }))
				let handler: (a: string, p: unknown, cb: (r: unknown) => void) => Promise<void>
				const socket = {
					data: { user: { role: 'editor' } },
					on: (_e: string, h: typeof handler) => {
						handler = h
					}
				} as unknown as Socket
				registerSettingsHandlers(socket, {} as Server)
				const ack = (await new Promise<unknown>(
					(resolve) => void handler(action, undefined, resolve)
				)) as { ok: boolean; warning?: string }
				mock.restoreAll()
				mute.mock.restore()
				assert.equal(ack.ok, true)
				assert.match(String(ack.warning), /read down/)
			}
		} finally {
			db.prepare(`DELETE FROM typeManifests`).run()
			for (const r of backup) {
				db.prepare(`INSERT INTO typeManifests (id, document, entityType) VALUES (?, ?, ?)`).run(
					r.id as string,
					r.document as string,
					r.entityType as string
				)
			}
		}
	})
})
