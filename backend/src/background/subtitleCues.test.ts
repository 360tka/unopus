import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Piece } from './interfaces'
import { isSameMediaVersion, subtitleCues, subtitleSourceForPiece } from './subtitleCues'

const piece = (id: string, start: number, payload: Record<string, unknown>, extra: Partial<Piece> = {}) =>
	({ id, start, pieceType: 'video', payload, ...extra }) as unknown as Piece

const transcript = (path: string, lines: unknown[]) =>
	JSON.stringify({ path, field: 'fileName', size: 100, mtime: 1700000000.5, words: [], lines: [], translation: { language: 'sk', lines } })

const cuesFor = (subtitles: Piece, pieces: Piece[], sourceDuration?: number) => {
	const source = subtitleSourceForPiece(subtitles, pieces)
	return source ? subtitleCues(subtitles, source, sourceDuration) : []
}

describe('subtitle cues', () => {
	const lines = [
		{ start: 1, end: 3, text: 'Orezané preč.' },
		{ start: 4, end: 6, text: 'Dobrý deň.' },
		{ start: 7, end: 12, text: 'Ďakujem za pozvanie.' }
	]
	const clip = piece('clip', 10, { fileName: 'a.mov', trimIn: 3.5, trimOut: 2, transcript: transcript('a.mov', lines) })

	it('rebases translated file times onto the subtitles piece, cut by the probed length', () => {
		const subtitles = piece('sub', 11, {}, { pieceType: 'subtitles' })
		// file second t airs at part second 10 + t - 3.5; the piece starts at 11 → ms = (t - 4.5) * 1000
		assert.deepEqual(cuesFor(subtitles, [clip, subtitles], 12_000), [
			{ start: 0, end: 1500, text: 'Dobrý deň.' },
			{ start: 2500, end: 5500, text: 'Ďakujem za pozvanie.' }
		])
	})

	it('ignores a transcript left over from another clip, and skipped clips', () => {
		const subtitles = piece('sub', 10, {}, { pieceType: 'subtitles' })
		const recut = piece('c2', 0, { fileName: 'b.mov', transcript: transcript('a.mov', lines) })
		assert.deepEqual(cuesFor(subtitles, [recut, { ...clip, skip: true } as Piece, subtitles]), [])
	})

	it('captions only the clip playing at the subtitles start, never an earlier translated one', () => {
		const subtitles = piece('sub', 20, {}, { pieceType: 'subtitles' })
		const untranslated = piece('c3', 15, { fileName: 'c.mov' })
		assert.deepEqual(cuesFor(subtitles, [clip, untranslated, subtitles]), [])
		assert.deepEqual(cuesFor(piece('sub', 5, {}, { pieceType: 'subtitles' }), [clip]), [], 'clip starts later')
	})

	it('skips a later clip whose On air already ended for the one still playing', () => {
		const subtitles = piece('sub', 20, {}, { pieceType: 'subtitles' })
		const long = piece('long', 10, { fileName: 'a.mov', transcript: transcript('a.mov', lines) }, { duration: 30 })
		const ended = piece('short', 12, { fileName: 'c.mov' }, { duration: 3 })
		assert.equal(subtitleSourceForPiece(subtitles, [long, ended, subtitles])?.piece.id, 'long')
	})

	it('drops malformed saved lines instead of throwing', () => {
		const subtitles = piece('sub', 10, {}, { pieceType: 'subtitles' })
		const bad = piece('clip', 10, { fileName: 'a.mov', transcript: transcript('a.mov', [null, { start: 'x' }, { start: 1, end: 2, text: 'Ok.' }]) })
		assert.deepEqual(cuesFor(subtitles, [bad]), [{ start: 1000, end: 2000, text: 'Ok.' }])
	})

	it('omits cues when a trim-out cannot be placed without the probed length', () => {
		const subtitles = piece('sub', 11, {}, { pieceType: 'subtitles' })
		assert.deepEqual(cuesFor(subtitles, [clip, subtitles]), [])
	})

	it('stops at the file end even without trim-out, and at the clip On air end', () => {
		const subtitles = piece('sub', 10, {}, { pieceType: 'subtitles' })
		const untrimmed = piece('clip', 10, { fileName: 'a.mov', transcript: transcript('a.mov', lines) })
		assert.deepEqual(cuesFor(subtitles, [untrimmed], 10_000).at(-1), { start: 7000, end: 10_000, text: 'Ďakujem za pozvanie.' })
		const short = { ...untrimmed, duration: 5 } as Piece
		assert.deepEqual(cuesFor(subtitles, [short], 20_000).at(-1), { start: 4000, end: 5000, text: 'Dobrý deň.' })
	})

	it('requires the same file version the translation was made for', () => {
		const source = subtitleSourceForPiece(piece('sub', 10, {}), [clip])!
		assert.equal(isSameMediaVersion(source, { size: 100, mtimeMs: 1700000000_400 }), true)
		assert.equal(isSameMediaVersion(source, { size: 101, mtimeMs: 1700000000_500 }), false)
		assert.equal(isSameMediaVersion(source, { size: 100, mtimeMs: 1700000100_000 }), false)
		assert.equal(isSameMediaVersion(source, undefined), false)
	})
})
