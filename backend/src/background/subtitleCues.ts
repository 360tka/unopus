import type { Piece } from './interfaces'

/** One translated subtitle line, ms from the start of the subtitles piece. */
export type SubtitleCue = { start: number; end: number; text: string }

type Line = { start: number; end: number; text: string }

/** Slovak lines saved on a clip by "Insert transcript" (`payload.transcript.translation`). */
function savedTranslation(clip: Piece): { path: string; lines: Line[] } | undefined {
	const raw = clip.payload?.transcript
	if (typeof raw !== 'string' || !raw) return undefined
	try {
		const saved = JSON.parse(raw) as {
			path?: string
			field?: string
			translation?: { lines?: Line[] }
		}
		const lines = saved.translation?.lines
		if (typeof saved.path !== 'string' || !saved.field || !Array.isArray(lines)) return undefined
		// A transcript left over from a previously picked clip must not subtitle the new one.
		const value = clip.payload?.[saved.field]
		if (typeof value !== 'string' || value.trim() !== saved.path) return undefined
		return { path: saved.path, lines }
	} catch {
		return undefined
	}
}

/**
 * Timed Slovak subtitles for a `subtitles` piece, from the translated clip transcript in the
 * same story: the clip that is playing when the subtitles start (the latest one starting at or
 * before them, else the first). Times are rebased from the file onto the subtitles piece
 * (clip start - trimIn - subtitles start); speech trimmed away never airs.
 */
export function subtitleCuesForPiece(subtitles: Piece, partPieces: Piece[]): SubtitleCue[] {
	const subtitlesStart = subtitles.start ?? 0
	const clips = partPieces
		.filter((piece) => piece.id !== subtitles.id && !piece.skip)
		.map((piece) => ({ piece, translation: savedTranslation(piece) }))
		.filter((clip): clip is { piece: Piece; translation: { path: string; lines: Line[] } } => !!clip.translation)
		.sort((a, b) => (a.piece.start ?? 0) - (b.piece.start ?? 0))
	const clip = clips.filter((c) => (c.piece.start ?? 0) <= subtitlesStart).pop() ?? clips[0]
	if (!clip) return []

	const payload = clip.piece.payload ?? {}
	const trimIn = Number(payload.trimIn) || 0
	const trimOut = Number(payload.trimOut) || 0
	const sourceMs = Number(payload.sourceDuration) || 0
	const playedEnd = trimOut > 0 && sourceMs > 0 ? sourceMs / 1000 - trimOut : Infinity
	const offset = (clip.piece.start ?? 0) - trimIn - subtitlesStart
	const ms = (seconds: number) => Math.round((seconds + offset) * 1000)

	return clip.translation.lines
		.filter((line) => typeof line.text === 'string' && line.text.trim() && line.end > trimIn && line.start < playedEnd)
		.map((line) => ({
			start: Math.max(0, ms(Math.max(line.start, trimIn))),
			end: ms(Math.min(line.end, playedEnd)),
			text: line.text.trim()
		}))
		.filter((cue) => cue.end > cue.start)
}
