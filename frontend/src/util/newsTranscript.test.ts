import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	nextNewsTranscriptStep,
	parseSavedNewsTranscript,
	savedNewsTranscriptState,
	transcriptCueStartSeconds,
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

describe('transcriptCueStartSeconds', () => {
	const text = 'Vláda dnes schválila novelu.'
	const clip = {
		start: 2,
		payload: {
			fileName: saved.path,
			trimIn: 1,
			transcript: JSON.stringify({
				...saved,
				field: 'fileName',
				text,
				words: [
					{ start: 1.5, end: 1.9, word: ' Vláda' },
					{ start: 2.0, end: 2.3, word: ' dnes' },
					{ start: 2.4, end: 3.0, word: ' schválila' },
					{ start: 3.1, end: 3.6, word: ' novelu.' }
				]
			})
		}
	}
	const script = `Úvod moderátora. ${text}`
	const at = script.indexOf(text)

	it('maps a drop before a word to that word: clip start + word time - trimIn', () => {
		assert.equal(transcriptCueStartSeconds(script, at, [clip])?.seconds, 2.5)
		assert.equal(transcriptCueStartSeconds(script, at + 'Vláda dnes '.length, [clip])?.seconds, 3.4)
	})
	it('maps a drop right after a word (before the space) to the next word', () => {
		assert.equal(transcriptCueStartSeconds(script, at + 'Vláda'.length, [clip])?.seconds, 3)
	})
	it('uses the last word end at the end of the transcript', () => {
		assert.equal(transcriptCueStartSeconds(script, at + text.length, [clip])?.seconds, 4.6)
	})
	it('falls back outside the transcript, when edited away, or without saved text', () => {
		assert.equal(transcriptCueStartSeconds(script, 3, [clip]), undefined)
		assert.equal(transcriptCueStartSeconds('Iný text.', 0, [clip]), undefined)
		assert.equal(
			transcriptCueStartSeconds(script, at, [{ start: 0, payload: { fileName: 'a.mov' } }]),
			undefined
		)
	})
	it('ignores skipped clips and transcripts saved for a previously picked clip', () => {
		assert.equal(transcriptCueStartSeconds(script, at, [{ ...clip, skip: true }]), undefined)
		const repicked = { ...clip, payload: { ...clip.payload, fileName: 'other.mov' } }
		assert.equal(transcriptCueStartSeconds(script, at, [repicked]), undefined)
	})
	it('is ambiguous when two clips carry the same passage', () => {
		const twin = { ...clip, start: 7 }
		assert.equal(transcriptCueStartSeconds(script, at, [clip, twin]), undefined)
	})
	it('checks only the clip field the transcript was made for', () => {
		const t = JSON.parse(clip.payload.transcript)
		const custom = { ...clip, payload: { ...clip.payload, fileName: undefined, clipB: saved.path, transcript: JSON.stringify({ ...t, field: 'clipB' }) } }
		assert.equal(transcriptCueStartSeconds(script, at, [custom])?.seconds, 2.5)
		const mentionOnly = { ...clip, payload: { ...clip.payload, fileName: 'b.mov', source: saved.path } }
		assert.equal(transcriptCueStartSeconds(script, at, [mentionOnly]), undefined)
	})
	it('never anchors a transcript saved without its clip field', () => {
		const t = JSON.parse(clip.payload.transcript)
		delete t.field
		const fieldless = { ...clip, payload: { ...clip.payload, transcript: JSON.stringify(t) } }
		assert.equal(transcriptCueStartSeconds(script, at, [fieldless]), undefined)
	})
	it('gives no word time for speech the clip trims away', () => {
		const lateIn = { ...clip, payload: { ...clip.payload, trimIn: 1.8 } }
		assert.equal(transcriptCueStartSeconds(script, at, [lateIn]), undefined)
		assert.equal(transcriptCueStartSeconds(script, at + 'Vláda '.length, [lateIn])?.seconds, 2.2)
		const earlyOut = { ...clip, payload: { ...clip.payload, trimOut: 1.5, sourceDuration: 4000 } }
		assert.equal(transcriptCueStartSeconds(script, at + 'Vláda dnes schválila '.length, [earlyOut]), undefined)
		assert.equal(transcriptCueStartSeconds(script, at + 'Vláda '.length, [earlyOut])?.seconds, 3)
	})
})
