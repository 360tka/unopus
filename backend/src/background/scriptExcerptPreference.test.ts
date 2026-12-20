import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveScriptRowTextMode, resolveScriptRowTextScale } from './scriptExcerptPreference.js'

describe('resolveScriptRowTextMode', () => {
	it("defaults to 'excerpt' when user and site are unset", () => {
		assert.equal(resolveScriptRowTextMode(undefined, undefined), 'excerpt')
		assert.equal(resolveScriptRowTextMode(null, null), 'excerpt')
	})

	it('uses site setting as default when user has no override', () => {
		assert.equal(resolveScriptRowTextMode(null, true), 'excerpt')
		assert.equal(resolveScriptRowTextMode(undefined, false), 'none')
	})

	it("never yields 'full' from the site default, even for a bogus site value", () => {
		assert.equal(resolveScriptRowTextMode(null, 'full' as unknown as boolean), 'excerpt')
		assert.equal(resolveScriptRowTextMode(null, true), 'excerpt')
		assert.equal(resolveScriptRowTextMode(null, false), 'none')
	})

	it('lets the account mode win over the site default', () => {
		assert.equal(resolveScriptRowTextMode('none', true), 'none')
		assert.equal(resolveScriptRowTextMode('excerpt', false), 'excerpt')
		assert.equal(resolveScriptRowTextMode('full', false), 'full')
		assert.equal(resolveScriptRowTextMode('full', true), 'full')
	})
})

describe('resolveScriptRowTextScale', () => {
	it('defaults unset and invalid values to standard size', () => {
		assert.equal(resolveScriptRowTextScale(undefined), 1)
		assert.equal(resolveScriptRowTextScale(null), 1)
		assert.equal(resolveScriptRowTextScale(0.99), 1)
		assert.equal(resolveScriptRowTextScale(2.01), 1)
		assert.equal(resolveScriptRowTextScale(Number.NaN), 1)
	})

	it('preserves valid scale multipliers', () => {
		assert.equal(resolveScriptRowTextScale(1), 1)
		assert.equal(resolveScriptRowTextScale(1.25), 1.25)
		assert.equal(resolveScriptRowTextScale(1.5), 1.5)
		assert.equal(resolveScriptRowTextScale(2), 2)
	})
})
