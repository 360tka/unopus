import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Piece } from './interfaces'
import { subtitleCuesForPiece } from './subtitleCues'

const piece = (id: string, start: number, payload: Record<string, unknown>, extra: Partial<Piece> = {}) =>
	({ id, start, pieceType: 'video', payload, ...extra }) as unknown as Piece

const transcript = (path: string, lines: { start: number; end: number; text: string }[]) =>
	JSON.stringify({ path, field: 'fileName', words: [], lines: [], translation: { language: 'sk', lines } })

describe('subtitleCuesForPiece', () => {
	const lines = [
		{ start: 1, end: 3, text: 'Orezané preč.' },
		{ start: 4, end: 6, text: 'Dobrý deň.' },
		{ start: 7, end: 12, text: 'Ďakujem za pozvanie.' }
	]
	const clip = piece('clip', 10, {
		fileName: 'a.mov',
		trimIn: 3.5,
		trimOut: 2,
		sourceDuration: 12_000,
		transcript: transcript('a.mov', lines)
	})

	it('rebases translated file times onto the subtitles piece and drops trimmed speech', () => {
		const subtitles = piece('sub', 11, {}, { pieceType: 'subtitles' })
		// file second t airs at part second 10 + t - 3.5; the piece starts at 11 → ms = (t - 4.5) * 1000
		assert.deepEqual(subtitleCuesForPiece(subtitles, [clip, subtitles]), [
			{ start: 0, end: 1500, text: 'Dobrý deň.' },
			{ start: 2500, end: 5500, text: 'Ďakujem za pozvanie.' }
		])
	})

	it('ignores a transcript left over from another clip, and skipped clips', () => {
		const subtitles = piece('sub', 0, {}, { pieceType: 'subtitles' })
		const recut = piece('c2', 0, { fileName: 'b.mov', transcript: transcript('a.mov', lines) })
		const skipped = { ...clip, skip: true } as Piece
		assert.deepEqual(subtitleCuesForPiece(subtitles, [recut, skipped, subtitles]), [])
	})
})
