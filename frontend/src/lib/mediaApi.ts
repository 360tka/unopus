import type { MediaFileEntry } from '~backend/background/interfaces'

const apiBase = import.meta.env.MODE === 'development' ? '' : ''

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${apiBase}${path}`, {
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
			...(init?.headers ?? {})
		},
		...init
	})
	const body = (await response.json()) as T & { error?: string }
	if (!response.ok) {
		throw new Error('error' in body && body.error ? body.error : 'Request failed')
	}
	return body
}

export type RundownMediaListing = {
	files: MediaFileEntry[]
	folderPath: string
	absoluteFolderPath: string
	folderExists: boolean
	ingestMediaRoot: string
}

export async function fetchRundownMedia(
	rundownId: string,
	subdir: string = 'clips'
): Promise<RundownMediaListing> {
	const params = new URLSearchParams({ subdir })
	return request<RundownMediaListing>(
		`/api/rundowns/${encodeURIComponent(rundownId)}/media?${params}`
	)
}

export async function ensureRundownMediaFolder(
	rundownId: string,
	subdir: string = 'clips'
): Promise<RundownMediaListing> {
	return request<RundownMediaListing>(
		`/api/rundowns/${encodeURIComponent(rundownId)}/media/ensure-folder`,
		{
			method: 'POST',
			body: JSON.stringify({ subdir })
		}
	)
}

let previewBaseUrlCache: string | null = null
let gfxEditorBaseUrlCache: string | null = null
let whisperUrlCache: string | null = null
let newsTranscriptConfiguredCache: boolean | null = null

export function clearPreviewBaseUrlCache(): void {
	previewBaseUrlCache = null
	gfxEditorBaseUrlCache = null
	whisperUrlCache = null
	newsTranscriptConfiguredCache = null
}

export async function fetchPreviewBaseUrl(): Promise<string> {
	if (previewBaseUrlCache) {
		return previewBaseUrlCache
	}
	const data = await request<{ previewBaseUrl: string }>('/api/config')
	previewBaseUrlCache = data.previewBaseUrl.replace(/\/$/, '')
	return previewBaseUrlCache
}

export async function fetchGfxEditorBaseUrl(): Promise<string> {
	if (gfxEditorBaseUrlCache) {
		return gfxEditorBaseUrlCache
	}
	const data = await request<{ gfxEditorBaseUrl: string }>('/api/config')
	gfxEditorBaseUrlCache = (data.gfxEditorBaseUrl ?? '').replace(/\/$/, '')
	return gfxEditorBaseUrlCache
}

/** Configured Whisper server base URL, or '' when transcription is disabled. */
export async function fetchWhisperUrl(): Promise<string> {
	if (whisperUrlCache !== null) {
		return whisperUrlCache
	}
	const data = await request<{ whisperUrl?: string }>('/api/config')
	whisperUrlCache = (data.whisperUrl ?? '').replace(/\/$/, '')
	return whisperUrlCache
}

/** Transcribe a clip by ingest-relative path via the configured Whisper server. */
export async function transcribeMedia(mediaPath: string): Promise<{ text: string }> {
	return request<{ text: string }>('/api/media/transcribe', {
		method: 'POST',
		body: JSON.stringify({ path: mediaPath })
	})
}

/** Whether the AI Reels news-clip transcript service (Mac Studio) is configured. */
export async function fetchNewsTranscriptConfigured(): Promise<boolean> {
	if (newsTranscriptConfiguredCache !== null) {
		return newsTranscriptConfiguredCache
	}
	const data = await request<{ newsTranscriptConfigured?: boolean }>('/api/config')
	newsTranscriptConfiguredCache = Boolean(data.newsTranscriptConfigured)
	return newsTranscriptConfiguredCache
}

/** Done transcript from the AI Reels service. Times are seconds from the start of the file. */
export type NewsTranscript = {
	path: string
	size: number
	mtime: number
	language: string
	text: string
	lines: { start: number; end: number; text: string }[]
	words: { start: number; end: number; word: string; probability?: number }[]
	/** Slovak lines with the original line timings (AI Reels `translate`). */
	translation?: { language: string; lines: { start: number; end: number; text: string }[] }
}

export type NewsTranscriptResponse = {
	httpStatus: number
	status?: 'done' | 'queued' | 'running' | 'not_requested' | 'stale' | 'error'
	position?: number
	error?: string
	detail?: string
} & Partial<NewsTranscript>

/** GET polls a clip's transcript; POST asks the Mac to transcribe it. Never throws on HTTP status. */
export async function newsTranscript(
	mediaPath: string,
	method: 'GET' | 'POST'
): Promise<NewsTranscriptResponse> {
	const response = await fetch(
		method === 'GET'
			? `${apiBase}/api/media/news-transcript?path=${encodeURIComponent(mediaPath)}`
			: `${apiBase}/api/media/news-transcript`,
		{
			method,
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			...(method === 'POST' ? { body: JSON.stringify({ path: mediaPath }) } : {})
		}
	)
	const body = (await response.json().catch(() => ({}))) as Omit<NewsTranscriptResponse, 'httpStatus'>
	return { ...body, httpStatus: response.status }
}

export async function fetchAppConfig(): Promise<{
	previewBaseUrl: string
	ingestMediaRoot: string
	gfxEditorAvailable: boolean
	gfxEditorBaseUrl: string
	gfxEditorConfigured: boolean
}> {
	const data = await request<{
		previewBaseUrl: string
		ingestMediaRoot: string
		gfxEditorAvailable?: boolean
		gfxEditorBaseUrl?: string
		gfxEditorConfigured?: boolean
	}>('/api/config')
	return {
		previewBaseUrl: data.previewBaseUrl.replace(/\/$/, ''),
		ingestMediaRoot: data.ingestMediaRoot,
		gfxEditorAvailable: Boolean(data.gfxEditorAvailable),
		gfxEditorBaseUrl: (data.gfxEditorBaseUrl ?? '').replace(/\/$/, ''),
		gfxEditorConfigured: Boolean(data.gfxEditorConfigured)
	}
}

/** Probe clip duration (seconds) for a path relative to the ingest media root. */
export async function fetchMediaDurationSeconds(mediaPath: string): Promise<number | undefined> {
	const params = new URLSearchParams({ path: mediaPath })
	const data = await request<{ path: string; durationSeconds: number | null }>(
		`/api/media/duration?${params}`
	)
	return data.durationSeconds ?? undefined
}
