import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ManifestFieldType, type TypeManifest } from './interfaces.js'
import {
	effectiveVolumeDefault,
	normalizePieceVolumeDefaults,
	payloadDefaultsForManifest
} from './pieceVolumeDefaults.js'

const clip = {
	id: 'ilu-zaver',
	payload: [
		{ id: 'clip', label: 'Clip', type: ManifestFieldType.MediaPick },
		{ id: 'volume', label: 'Volume', type: ManifestFieldType.Number, default: 0.1 }
	]
} as unknown as TypeManifest
const noDefault = {
	id: 'custom',
	payload: [{ id: 'volume', label: 'Volume', type: ManifestFieldType.Number }]
} as unknown as TypeManifest
const noVolume = {
	id: 'wipe',
	payload: [{ id: 'cutPoint', label: 'Cut', type: ManifestFieldType.Number, default: 300 }]
} as unknown as TypeManifest

describe('normalizePieceVolumeDefaults', () => {
	it('clamps to 0-1 and drops invalid entries', () => {
		assert.deepEqual(
			normalizePieceVolumeDefaults({
				a: 0.5,
				b: 7,
				c: -2,
				d: 'loud',
				e: Number.NaN,
				f: null,
				' ': 0.3
			}),
			{ a: { volume: 0.5 }, b: { volume: 1 }, c: { volume: 0 } }
		)
		assert.deepEqual(
			normalizePieceVolumeDefaults({
				a: { volume: 3, instanceId: 'i1' },
				b: { volume: 0.2, instanceId: '' }
			}),
			{ a: { volume: 1, instanceId: 'i1' }, b: { volume: 0.2 } }
		)
	})
	it('returns an empty map for non-objects', () => {
		assert.deepEqual(normalizePieceVolumeDefaults(undefined), {})
		assert.deepEqual(normalizePieceVolumeDefaults([0.5]), {})
		assert.deepEqual(normalizePieceVolumeDefaults('x'), {})
	})
})

describe('overrides are bound to the manifest instance', () => {
	const bound = { instanceId: 'inst-1' } as unknown as TypeManifest
	const manifest = { ...clip, ...bound } as TypeManifest
	it('applies a bound override only to the matching instance', () => {
		assert.equal(
			effectiveVolumeDefault(manifest, { 'ilu-zaver': { volume: 0.4, instanceId: 'inst-1' } }),
			0.4
		)
		assert.equal(
			effectiveVolumeDefault(manifest, { 'ilu-zaver': { volume: 0.4, instanceId: 'inst-0' } }),
			0.1
		)
		assert.equal(
			effectiveVolumeDefault(clip, { 'ilu-zaver': { volume: 0.4, instanceId: 'inst-1' } }),
			0.1
		)
	})
	it('applies an unbound (legacy) override to any instance', () => {
		assert.equal(effectiveVolumeDefault(manifest, { 'ilu-zaver': { volume: 0.4 } }), 0.4)
	})
	it('reads a legacy bare-number override as unbound', () => {
		const legacy = { 'ilu-zaver': 0.25 } as unknown as Parameters<typeof effectiveVolumeDefault>[1]
		assert.equal(effectiveVolumeDefault(manifest, legacy), 0.25)
		const outOfRange = { 'ilu-zaver': 2 } as unknown as Parameters<typeof effectiveVolumeDefault>[1]
		assert.equal(effectiveVolumeDefault(manifest, outOfRange), 1)
	})
})

describe('effective volume default', () => {
	it('prefers the site override, then the manifest default, then 1', () => {
		assert.equal(effectiveVolumeDefault(clip, { 'ilu-zaver': { volume: 0.4 } }), 0.4)
		assert.equal(effectiveVolumeDefault(clip, {}), 0.1)
		assert.equal(effectiveVolumeDefault(noDefault, {}), 1)
		assert.equal(effectiveVolumeDefault(clip, { 'ilu-zaver': { volume: 0 } }), 0)
	})
	it('applies to payload defaults without touching other fields', () => {
		assert.deepEqual(payloadDefaultsForManifest(clip, { 'ilu-zaver': { volume: 0.4 } }), {
			volume: 0.4
		})
		assert.deepEqual(payloadDefaultsForManifest(clip, undefined), { volume: 0.1 })
		assert.deepEqual(payloadDefaultsForManifest(noVolume, { wipe: { volume: 0.4 } }), {
			cutPoint: 300
		})
		assert.deepEqual(payloadDefaultsForManifest(noDefault, {}), { volume: 1 })
	})
})
