/** Saved on the clip piece as `payload.transcript` (JSON string — payload values are scalars). */
export type SavedNewsTranscript = {
	/** Clip path the transcript was made for (the piece's clip field value). */
	path: string
	size: number
	mtime: number
	language: string
	/** Seconds from the start of the file, not the part: subtract trimIn for cue offsets. */
	lines: { start: number; end: number; text: string }[]
	words: { start: number; end: number; word: string; probability?: number }[]
}

/** After a transcript poll: ask the Mac to (re)transcribe, poll again later, or stop. */
export function nextNewsTranscriptStep(httpStatus: number, status: string | undefined): 'post' | 'wait' | 'stop' {
	// not_requested: never asked, or the Mac's in-memory queue was lost on restart. 409: the clip changed.
	if ((httpStatus === 404 && status === 'not_requested') || httpStatus === 409) return 'post'
	return httpStatus === 202 ? 'wait' : 'stop'
}

export function parseSavedNewsTranscript(value: unknown): SavedNewsTranscript | undefined {
	if (typeof value !== 'string' || !value) return undefined
	try {
		const parsed = JSON.parse(value) as SavedNewsTranscript
		return parsed != null && typeof parsed.path === 'string' && Array.isArray(parsed.words) ? parsed : undefined
	} catch {
		return undefined
	}
}

/**
 * Compare the transcript saved on the clip with the clip now in the field and, once known,
 * the file version the Mac transcribed (size + mtime change on a re-cut).
 */
export function savedNewsTranscriptState(
	saved: SavedNewsTranscript | undefined,
	clipPath: string,
	latest?: { size?: number; mtime?: number }
): 'none' | 'current' | 'stale' {
	if (!saved) return 'none'
	if (saved.path !== clipPath) return 'stale'
	// Missing size/mtime is unknown, not a change.
	if (latest?.size !== undefined && latest.size !== saved.size) return 'stale'
	if (latest?.mtime !== undefined && latest.mtime !== saved.mtime) return 'stale'
	return 'current'
}
