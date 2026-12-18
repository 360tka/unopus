import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { db } from '../db.js'
import { ManifestFieldType, TypeManifestEntity, type TypeManifest } from '../interfaces.js'
import { mutations as settingsMutations } from './settings.js'
import { mutations as typeManifestMutations } from './typeManifests.js'
import { mutations as piecesMutations } from './pieces.js'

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

function cleanup(): void {
	db.prepare(`DELETE FROM pieces WHERE partId = ?`).run(PART)
	db.prepare(`DELETE FROM parts WHERE id = ?`).run(PART)
	db.prepare(`DELETE FROM segments WHERE id = ?`).run(SEGMENT)
	db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(RUNDOWN)
	db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(PIECE_TYPE)
	db.prepare(`DELETE FROM settings WHERE id = 'settings'`).run()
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
	})
	afterEach(cleanup)

	it('falls back to the manifest default without an override', async () => {
		const piece = await createPiece()
		assert.equal(piece.payload.volume, 0.7)
	})

	it('uses the site override, but a caller-provided volume still wins', async () => {
		const created = await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		assert.equal(created.error, undefined)
		assert.deepEqual(created.result?.pieceVolumeDefaults, { [PIECE_TYPE]: 0.2 })

		assert.equal((await createPiece()).payload.volume, 0.2)
		assert.equal((await createPiece({ volume: 0.9 })).payload.volume, 0.9)
	})

	it('reverts to the manifest default once the override is removed', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.2 } })
		const updated = await settingsMutations.update({ pieceVolumeDefaults: {} })
		assert.equal(updated.error, undefined)
		assert.deepEqual(updated.result?.pieceVolumeDefaults, {})
		assert.equal((await createPiece()).payload.volume, 0.7)
	})
})

describe('settings pieceVolumeDefaults persistence', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
	})
	afterEach(cleanup)

	it('clamps, drops invalid/unknown entries and replaces (not merges) on update', async () => {
		await settingsMutations.create({ coreUrl: '127.0.0.1' })
		let res = await settingsMutations.update({
			pieceVolumeDefaults: { [PIECE_TYPE]: 5, ghost: 0.5, bad: 'x' as unknown as number }
		})
		assert.deepEqual(res.result?.pieceVolumeDefaults, { [PIECE_TYPE]: 1 })

		// An update that omits the key leaves it alone.
		res = await settingsMutations.update({ coreUrl: '127.0.0.1' })
		assert.deepEqual(res.result?.pieceVolumeDefaults, { [PIECE_TYPE]: 1 })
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

describe('settings pieceVolumeDefaults when manifests cannot be read', () => {
	beforeEach(async () => {
		cleanup()
		await typeManifestMutations.create(manifest)
	})
	afterEach(() => {
		mock.restoreAll()
		cleanup()
	})

	it('aborts create and update without wiping stored overrides', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.3 } })
		mock.method(typeManifestMutations, 'read', async () => ({ error: new Error('db down') }))

		const upd = await settingsMutations.update({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.4 } })
		assert.match(String(upd.error?.message), /db down/)
		const cre = await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.4 } })
		assert.match(String(cre.error?.message), /db down/)

		mock.restoreAll()
		const { result } = await settingsMutations.readRaw()
		assert.deepEqual(result?.pieceVolumeDefaults, { [PIECE_TYPE]: 0.3 })
	})

	it('leaves overrides unchanged when the update omits pieceVolumeDefaults', async () => {
		await settingsMutations.create({ pieceVolumeDefaults: { [PIECE_TYPE]: 0.3 } })
		mock.method(typeManifestMutations, 'read', async () => ({ error: new Error('db down') }))
		const res = await settingsMutations.update({ coreUrl: '127.0.0.1' })
		assert.equal(res.error, undefined)
		assert.deepEqual(res.result?.pieceVolumeDefaults, { [PIECE_TYPE]: 0.3 })
	})
})
