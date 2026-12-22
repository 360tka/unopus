/** Saved on the clip piece as `payload.transcript` (JSON string — payload values are scalars). */
export type SavedNewsTranscript = {
	/** Clip path the transcript was made for (the piece's clip field value). */
	path: string
	/** Payload key of that clip field. Without it the transcript never anchors cues (insert again). */
	field?: string
	size: number
	mtime: number
	language: string
	/** Text as inserted into the story script; anchors drops back onto `words`. */
	text?: string
	/** Seconds from the start of the file, not the part: subtract trimIn for cue offsets. */
	lines: { start: number; end: number; text: string }[]
	words: { start: number; end: number; word: string; probability?: number }[]
	/** Slovak lines for gfx/subtitles (same file times as `lines`); the export rebases them. */
	translation?: { language: string; lines: { start: number; end: number; text: string }[] }
}

/** After a transcript poll: ask the Mac to (re)transcribe, poll again later, or stop. */
export function nextNewsTranscriptStep(
	httpStatus: number,
	status: string | undefined
): 'post' | 'wait' | 'stop' {
	// not_requested: never asked, or the Mac's in-memory queue was lost on restart. 409: the clip changed.
	if ((httpStatus === 404 && status === 'not_requested') || httpStatus === 409) return 'post'
	return httpStatus === 202 ? 'wait' : 'stop'
}

export function parseSavedNewsTranscript(value: unknown): SavedNewsTranscript | undefined {
	if (typeof value !== 'string' || !value) return undefined
	try {
		const parsed = JSON.parse(value) as SavedNewsTranscript
		return parsed != null && typeof parsed.path === 'string' && Array.isArray(parsed.words)
			? parsed
			: undefined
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

type ClipLike = { start?: number | null; skip?: boolean; payload?: Record<string, unknown> | null }

/**
 * Part-relative start (seconds) for a cue dropped at `offset` inside clip transcript text in
 * `script`: clip start + (spoken word time - trimIn), plus the transcript it came from so the
 * caller can confirm that file version is still current. Undefined when the offset is not inside
 * an inserted transcript (callers fall back to the reading-speed estimate).
 */
export function transcriptCueStartSeconds(
	script: string,
	offset: number,
	clips: ClipLike[]
): { seconds: number; transcript: SavedNewsTranscript } | undefined {
	const matches: { seconds: number; transcript: SavedNewsTranscript }[] = []
	for (const clip of clips) {
		if (clip.skip) continue
		const saved = parseSavedNewsTranscript(clip.payload?.transcript)
		const text = saved?.text?.trim()
		if (!saved || !text || saved.words.length === 0) continue
		// A transcript left over from a previously picked clip must not time cues for the new one:
		// the clip field it was made for must still hold the transcribed path.
		const value = saved.field ? clip.payload?.[saved.field] : undefined
		const holdsPath = typeof value === 'string' && value.trim() === saved.path
		if (!holdsPath) continue
		const at = script.indexOf(text)
		if (at < 0 || offset < at || offset > at + text.length) continue
		const rel = offset - at
		const trimIn = Number(clip.payload?.trimIn) || 0
		const toPart = (fileSeconds: number) => ({
			seconds: Math.max(0, Math.round(((clip.start ?? 0) + fileSeconds - trimIn) * 100) / 100),
			transcript: saved
		})
		// Find each Whisper word in the text; the cue takes the word at or right after the drop.
		let cursor = 0
		let fileSeconds = saved.words[saved.words.length - 1].end
		for (const word of saved.words) {
			const token = word.word.trim()
			const pos = token ? text.indexOf(token, cursor) : -1
			if (pos < 0) continue
			cursor = pos + token.length
			if (cursor > rel) {
				fileSeconds = word.start
				break
			}
		}
		// Speech trimmed away (before trimIn, after trimOut) never airs: no word time for it.
		const trimOut = Number(clip.payload?.trimOut) || 0
		const sourceMs = Number(clip.payload?.sourceDuration) || 0
		const playedEnd = trimOut > 0 && sourceMs > 0 ? sourceMs / 1000 - trimOut : Infinity
		if (fileSeconds < trimIn || fileSeconds > playedEnd) continue
		matches.push(toPart(fileSeconds))
	}
	// Two clips claiming the same passage is ambiguous: use the reading estimate instead.
	return matches.length === 1 ? matches[0] : undefined
}
