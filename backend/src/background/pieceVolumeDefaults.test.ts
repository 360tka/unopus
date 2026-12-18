import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ManifestFieldType, type TypeManifest } from './interfaces.js'
import {
	effectiveVolumeDefault,
	filterToVolumePieceTypes,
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
			{ a: 0.5, b: 1, c: 0 }
		)
	})
	it('returns an empty map for non-objects', () => {
		assert.deepEqual(normalizePieceVolumeDefaults(undefined), {})
		assert.deepEqual(normalizePieceVolumeDefaults([0.5]), {})
		assert.deepEqual(normalizePieceVolumeDefaults('x'), {})
	})
})

describe('filterToVolumePieceTypes', () => {
	it('drops unknown types and types without a volume field', () => {
		assert.deepEqual(
			filterToVolumePieceTypes({ 'ilu-zaver': 0.2, wipe: 0.5, ghost: 0.5 }, [clip, noVolume]),
			{ 'ilu-zaver': 0.2 }
		)
	})
})

describe('effective volume default', () => {
	it('prefers the site override, then the manifest default, then 1', () => {
		assert.equal(effectiveVolumeDefault(clip, { 'ilu-zaver': 0.4 }), 0.4)
		assert.equal(effectiveVolumeDefault(clip, {}), 0.1)
		assert.equal(effectiveVolumeDefault(noDefault, {}), 1)
		assert.equal(effectiveVolumeDefault(clip, { 'ilu-zaver': 0 }), 0)
	})
	it('applies to payload defaults without touching other fields', () => {
		assert.deepEqual(payloadDefaultsForManifest(clip, { 'ilu-zaver': 0.4 }), { volume: 0.4 })
		assert.deepEqual(payloadDefaultsForManifest(clip, undefined), { volume: 0.1 })
		assert.deepEqual(payloadDefaultsForManifest(noVolume, { wipe: 0.4 }), { cutPoint: 300 })
		assert.deepEqual(payloadDefaultsForManifest(noDefault, {}), { volume: 1 })
	})
})
