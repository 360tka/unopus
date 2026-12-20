import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { omitUntouchedVolume } from './untouchedVolume.js'

describe('omitUntouchedVolume', () => {
	it('omits the manifest-seeded volume when nothing was stored or edited', () => {
		assert.deepEqual(omitUntouchedVolume({ volume: 0.7, a: 1 }, { a: 0 }, false), { a: 1 })
		assert.deepEqual(omitUntouchedVolume({ volume: 0.7 }, undefined, false), {})
	})
	it('keeps a user-edited volume, including 0', () => {
		assert.deepEqual(omitUntouchedVolume({ volume: 0 }, {}, true), { volume: 0 })
	})
	it('keeps a stored volume even when untouched', () => {
		assert.deepEqual(omitUntouchedVolume({ volume: 0.4 }, { volume: 0.4 }, false), { volume: 0.4 })
	})
	it('does not mutate the input', () => {
		const merged = { volume: 0.7 }
		omitUntouchedVolume(merged, {}, false)
		assert.deepEqual(merged, { volume: 0.7 })
	})
})
