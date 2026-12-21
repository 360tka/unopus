import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	nextNewsTranscriptStep,
	parseSavedNewsTranscript,
	savedNewsTranscriptState,
	type SavedNewsTranscript
} from './newsTranscript.js'

const saved: SavedNewsTranscript = {
	path: '26_PROJEKTY/016_Spravy_360s/1221/A.mov',
	size: 100,
	mtime: 5,
	language: 'sk',
	lines: [],
	words: [{ start: 0.1, end: 0.4, word: 'Dobrý' }]
}

describe('nextNewsTranscriptStep', () => {
	it('re-requests when never asked, lost on restart, or stale', () => {
		assert.equal(nextNewsTranscriptStep(404, 'not_requested'), 'post')
		assert.equal(nextNewsTranscriptStep(409, 'stale'), 'post')
	})
	it('keeps polling while queued or running', () => {
		assert.equal(nextNewsTranscriptStep(202, 'queued'), 'wait')
		assert.equal(nextNewsTranscriptStep(202, 'running'), 'wait')
	})
	it('stops on done, missing clip, errors and an unreachable service', () => {
		assert.equal(nextNewsTranscriptStep(200, 'done'), 'stop')
		assert.equal(nextNewsTranscriptStep(404, undefined), 'stop')
		assert.equal(nextNewsTranscriptStep(500, 'error'), 'stop')
		assert.equal(nextNewsTranscriptStep(502, 'error'), 'stop')
		assert.equal(nextNewsTranscriptStep(400, undefined), 'stop')
	})
})

describe('saved transcript', () => {
	it('parses what the form saves and rejects junk', () => {
		assert.deepEqual(parseSavedNewsTranscript(JSON.stringify(saved)), saved)
		assert.equal(parseSavedNewsTranscript('{bad'), undefined)
		assert.equal(parseSavedNewsTranscript('{}'), undefined)
		assert.equal(parseSavedNewsTranscript('null'), undefined)
		assert.equal(parseSavedNewsTranscript(undefined), undefined)
	})
	it('is stale when the clip was re-picked or re-cut', () => {
		assert.equal(savedNewsTranscriptState(undefined, saved.path), 'none')
		assert.equal(savedNewsTranscriptState(saved, saved.path), 'current')
		assert.equal(savedNewsTranscriptState(saved, saved.path, { size: 100, mtime: 5 }), 'current')
		assert.equal(savedNewsTranscriptState(saved, 'other.mov'), 'stale')
		assert.equal(savedNewsTranscriptState(saved, saved.path, { size: 101, mtime: 5 }), 'stale')
		assert.equal(savedNewsTranscriptState(saved, saved.path, { size: 100, mtime: 6 }), 'stale')
		assert.equal(savedNewsTranscriptState(saved, saved.path, { size: 100 }), 'current')
	})
})
