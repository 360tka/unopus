import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertCreated } from '../lib/errorMessage.js'

describe('assertCreated', () => {
	it('returns a created row and throws the reason of a refused create', () => {
		const row = { id: 'a' }
		assert.equal(assertCreated(row, 'failed'), row)
		assert.throws(() => assertCreated({ error: 'no' } as never, 'failed'), /^Error: no$/)
		assert.throws(() => assertCreated({} as never, 'failed'), /^Error: failed$/)
		assert.throws(() => assertCreated(undefined, 'failed'), /^Error: failed$/)
	})
})
