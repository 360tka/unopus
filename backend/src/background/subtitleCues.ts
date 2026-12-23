import type { Piece } from './interfaces'

/** One translated subtitle line, ms from the start of the subtitles piece. */
export type SubtitleCue = { start: number; end: number; text: string }

type Line = { start: number; end: number; text: string }

/** The clip playing under a `subtitles` piece and its saved Slovak lines (file times, seconds). */
export type SubtitleSource = { piece: Piece; path: string; size: number; mtime: number; lines: Line[] }

const isLine = (line: unknown): line is Line => {
	const l = line as Line | null
	return !!l && Number.isFinite(l.start) && Number.isFinite(l.end) && typeof l.text === 'string'
}

/** Slovak lines saved on a clip by "Insert transcript" (`payload.transcript.translation`). */
function savedTranslation(clip: Piece): Omit<SubtitleSource, 'piece'> | undefined {
	const raw = clip.payload?.transcript
	if (typeof raw !== 'string' || !raw) return undefined
	try {
		const saved = JSON.parse(raw) as {
			path?: string
			field?: string
			size?: number
			mtime?: number
			translation?: { lines?: unknown }
		} | null
		const lines = saved?.translation?.lines
		if (!saved || typeof saved.path !== 'string' || !saved.field || !Array.isArray(lines)) return undefined
		if (typeof saved.size !== 'number' || typeof saved.mtime !== 'number') return undefined
		// A transcript left over from a previously picked clip must not subtitle the new one.
		const value = clip.payload?.[saved.field]
		if (typeof value !== 'string' || value.trim() !== saved.path) return undefined
		return { path: saved.path, size: saved.size, mtime: saved.mtime, lines: lines.filter(isLine) }
	} catch {
		return undefined
	}
}

const isMediaClip = (piece: Piece) =>
	['fileName', 'iluFile', 'transcript'].some((key) => {
		const value = piece.payload?.[key]
		return typeof value === 'string' && value.trim() !== ''
	})

/**
 * The clip playing when the subtitles start (latest non-skipped media clip that started at or
 * before them and has not ended by its On air duration) and its translation. No translation on that clip → no source: an earlier clip's text
 * must not caption it.
 */
export function subtitleSourceForPiece(subtitles: Piece, partPieces: Piece[]): SubtitleSource | undefined {
	const subtitlesStart = subtitles.start ?? 0
	const playing = partPieces
		.filter((piece) => piece.id !== subtitles.id && !piece.skip && isMediaClip(piece))
		// Still playing at the subtitles start: an On air duration (seconds) may already have ended it.
		.filter((piece) => {
			const start = piece.start ?? 0
			const onAir = Number(piece.duration)
			return start <= subtitlesStart && !(onAir > 0 && start + onAir <= subtitlesStart)
		})
		.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
		.pop()
	const translation = playing && savedTranslation(playing)
	return playing && translation ? { piece: playing, ...translation } : undefined
}

/**
 * Same file the translation was made for: size and mtime (seconds) as the Mac saw them.
 * shortcut: mtime within 1 s (NAS mounts round differently); upgrade to a content hash if
 * same-size re-cuts within one second ever matter.
 */
export function isSameMediaVersion(source: SubtitleSource, current?: { size: number; mtimeMs: number }): boolean {
	return !!current && current.size === source.size && Math.abs(current.mtimeMs / 1000 - source.mtime) < 1
}

/**
 * Timed Slovak subtitles for a `subtitles` piece. Times are rebased from the file onto the
 * subtitles piece (clip start - trimIn - subtitles start); speech trimmed away never airs.
 * `sourceDurationMs` is the probed file length the export sends with the clip; cues stop at the
 * earlier of the trim-out and the clip's On air end.
 */
export function subtitleCues(subtitles: Piece, source: SubtitleSource, sourceDurationMs: unknown): SubtitleCue[] {
	const payload = source.piece.payload ?? {}
	const trimIn = Number(payload.trimIn) || 0
	const trimOut = Number(payload.trimOut) || 0
	const sourceMs = Number(sourceDurationMs) || 0
	// Without the probed length a trim-out cut cannot be placed: no cues beats cues over cut speech.
	if (trimOut > 0 && sourceMs <= 0) return []
	let playedEnd = sourceMs > 0 ? sourceMs / 1000 - trimOut : Infinity
	// Editorial On air (seconds from the clip start) can end playback before the file does.
	const onAir = Number(source.piece.duration)
	if (onAir > 0) playedEnd = Math.min(playedEnd, trimIn + onAir)
	const offset = (source.piece.start ?? 0) - trimIn - (subtitles.start ?? 0)
	const ms = (seconds: number) => Math.round((seconds + offset) * 1000)

	return source.lines
		.filter((line) => line.text.trim() && line.end > trimIn && line.start < playedEnd)
		.map((line) => ({
			start: Math.max(0, ms(Math.max(line.start, trimIn))),
			end: ms(Math.min(line.end, playedEnd)),
			text: line.text.trim()
		}))
		.filter((cue) => cue.end > cue.start)
}
