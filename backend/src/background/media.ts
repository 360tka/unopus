import { spawn } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'path'
import process from 'node:process'
import { db } from './db'
import { normalizeRundownMediaFolderPath } from './rundownMediaFolder.js'
import type { DBRundown, MediaFileEntry } from './interfaces'
import {
	isValidHttpUrl,
	isValidPreviewBaseUrl,
	normalizeBaseUrl,
	readApplicationSettingsSync
} from './settingsResolver'

const DEFAULT_INGEST_MEDIA_ROOT = '../ingest'
const DEFAULT_SUBDIR = 'clips'
const DEFAULT_PREVIEW_BASE_URL = '/demo-assets'
/** Subfolder under ingest media root for copied GFX HTML templates (NAS-friendly). */
export const GFX_TEMPLATES_INGEST_SUBDIR = 'gfx-templates'
const PROBABLE_MEDIA_EXTENSIONS = /\.(mp4|mov|mxf|mkv|webm|m4v|avi|wav)$/i

/**
 * Get the absolute path to the ingest media root directory.
 * Checks application settings and environment variables, falling back to default.
 */
export function getIngestMediaRoot(): string {
	const settings = readApplicationSettingsSync()
	const configured = settings?.ingestMediaRoot?.trim() || process.env.INGEST_MEDIA_ROOT?.trim()
	if (configured) {
		return path.resolve(configured)
	}
	return path.resolve(process.cwd(), DEFAULT_INGEST_MEDIA_ROOT)
}

/**
 * Get the base URL for media preview/playback.
 * Checks application settings and environment variables, falling back to default.
 *
 * Same-origin `/demo-assets` is preferred. Absolute `http://localhost:…` values stored in
 * older installs are rewritten to `/demo-assets` so browsers load templates from the app host.
 */
export function getPreviewBaseUrl(): string {
	const settings = readApplicationSettingsSync()
	const configured = settings?.previewBaseUrl?.trim() || process.env.PREVIEW_BASE_URL?.trim()
	if (configured) {
		const normalized = normalizeBaseUrl(configured)
		if (normalized && isValidPreviewBaseUrl(normalized)) {
			return normalizePreviewBaseUrlForClient(normalized)
		}
	}
	return DEFAULT_PREVIEW_BASE_URL
}

const DEFAULT_GFX_EDITOR_BASE_URL = 'http://localhost:8080/preview'

/**
 * Base URL of the demo-assets graphics editor app (`npm run preview`, scripts/preview.mjs).
 * Embedded in the GFX preview panel's Editor tab; deep-links a template + JSON payload.
 * Settings `gfxEditorBaseUrl` overrides `GFX_EDITOR_URL` env.
 */
export function getGfxEditorBaseUrl(): string {
	const settings = readApplicationSettingsSync()
	const configured = settings?.gfxEditorBaseUrl?.trim() || process.env.GFX_EDITOR_URL?.trim()
	if (configured) {
		const normalized = normalizeBaseUrl(configured)
		if (normalized && isValidHttpUrl(normalized)) {
			return normalized
		}
	}
	return DEFAULT_GFX_EDITOR_BASE_URL
}

/** True only when the editor URL comes from settings/env — not the localhost default. */
export function isGfxEditorConfigured(): boolean {
	const settings = readApplicationSettingsSync()
	const configured = settings?.gfxEditorBaseUrl?.trim() || process.env.GFX_EDITOR_URL?.trim()
	if (!configured) return false
	const normalized = normalizeBaseUrl(configured)
	return Boolean(normalized && isValidHttpUrl(normalized))
}

/**
 * Base URL of a self-hosted OpenAI-compatible Whisper transcription server
 * (faster-whisper-server, whisper.cpp — `POST /v1/audio/transcriptions`).
 * Settings `whisperUrl` overrides `WHISPER_URL` env. Undefined = feature disabled.
 */
export function getWhisperUrl(): string | undefined {
	const settings = readApplicationSettingsSync()
	const configured = settings?.whisperUrl?.trim() || process.env.WHISPER_URL?.trim()
	if (configured) {
		const normalized = normalizeBaseUrl(configured)
		if (normalized && isValidHttpUrl(normalized)) {
			return normalized
		}
	}
	return undefined
}

/**
 * Optional Whisper language hint (e.g. "sk").
 * Settings `whisperLanguage` overrides `WHISPER_LANGUAGE` env.
 */
export function getWhisperLanguage(): string | undefined {
	const settings = readApplicationSettingsSync()
	const configured = settings?.whisperLanguage?.trim() || process.env.WHISPER_LANGUAGE?.trim()
	return configured || undefined
}

/**
 * Base URL of the AI Reels news-clip transcript service on the Mac Studio
 * (`/api/news/transcript`, word timings from local Whisper). `NEWS_TRANSCRIPT_URL` env;
 * undefined = feature disabled.
 */
export function getNewsTranscriptUrl(): string | undefined {
	const normalized = normalizeBaseUrl(process.env.NEWS_TRANSCRIPT_URL?.trim() ?? '')
	return normalized && isValidHttpUrl(normalized) ? normalized : undefined
}

const WHISPER_TIMEOUT_MS = 60_000
const WHISPER_MODEL = 'whisper-1'
/** SYN soundbites are tens of MB; a full clip file is buffered in memory per request. */
const WHISPER_MAX_FILE_BYTES = 256 * 1024 * 1024

let transcribeQueue: Promise<unknown> = Promise.resolve()

/**
 * Transcribe a media file's audio via the configured Whisper server.
 * Serialized single-flight so only one clip buffer is held at a time.
 * Throws when `whisperUrl` is not configured or the server call fails.
 */
export async function transcribeMediaFile(absolutePath: string): Promise<string> {
	const task = transcribeQueue.then(() => transcribeMediaFileInner(absolutePath))
	transcribeQueue = task.catch(() => {})
	return task
}

async function transcribeMediaFileInner(absolutePath: string): Promise<string> {
	const whisperUrl = getWhisperUrl()
	if (!whisperUrl) {
		throw new Error('Whisper transcription is not configured')
	}

	const stats = await fs.stat(absolutePath)
	if (!stats.isFile()) {
		throw new Error('Not a media file')
	}
	if (stats.size > WHISPER_MAX_FILE_BYTES) {
		throw new Error(
			`Clip too large to transcribe (${Math.round(stats.size / 1024 / 1024)} MB > ${WHISPER_MAX_FILE_BYTES / 1024 / 1024} MB)`
		)
	}

	const fileBuffer = await fs.readFile(absolutePath)
	const form = new FormData()
	form.append('file', new Blob([fileBuffer]), path.basename(absolutePath))
	form.append('model', WHISPER_MODEL)
	form.append('response_format', 'json')
	const language = getWhisperLanguage()
	if (language) {
		form.append('language', language)
	}

	// Preserve any path prefix / query params on the configured base URL.
	const url = new URL(whisperUrl)
	url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/audio/transcriptions`

	const response = await fetch(url, {
		method: 'POST',
		body: form,
		signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS)
	})
	if (!response.ok) {
		const detail = (await response.text().catch(() => '')).trim()
		throw new Error(
			`Whisper server returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
		)
	}
	const body = (await response.json()) as { text?: unknown }
	if (typeof body.text !== 'string') {
		throw new Error('Whisper server returned no transcript text')
	}
	return body.text
}

/** Bundled stub templates shipped with the app (demo-assets/ copied into frontend/dist on build). */
export function getBundledGfxTemplatesRoot(): string {
	const frontendDist = path.resolve(process.cwd(), 'frontend/dist/demo-assets')
	if (fsSync.existsSync(frontendDist)) {
		return frontendDist
	}
	// backend/dist/background/media.js → ../../../demo-assets
	const fromBackendDist = path.resolve(__dirname, '../../../demo-assets')
	if (fsSync.existsSync(fromBackendDist)) {
		return fromBackendDist
	}
	return path.resolve(process.cwd(), 'demo-assets')
}

// Probed once and cached: the checkout mounted at startup must not appear or
// disappear for templates/config while the server runs (a checkout that shows
// up later only takes effect after restart).
let repoRootCache: { env: string | undefined; root: string | undefined } | undefined

/**
 * The sofie-demo-assets checkout — source of the real Caspar `template/gfx/*.html`
 * and fonts. `DEMO_ASSETS_ROOT` env wins; otherwise the megarepo sibling
 * (`sofie/rundown-editor` nested as `sofie/demo-assets`).
 * Returns undefined when no checkout with a `template/` dir is present.
 */
export function getDemoAssetsRepoRoot(): string | undefined {
	const env = process.env.DEMO_ASSETS_ROOT?.trim()
	if (repoRootCache && repoRootCache.env === env) {
		return repoRootCache.root
	}
	const candidates = env
		? [env]
		: [
				// backend/dist/background/media.js → sofie/… when nested in the megarepo.
				path.resolve(__dirname, '../../../../demo-assets')
			]
	let root: string | undefined
	for (const candidate of candidates) {
		if (!candidate) {
			continue
		}
		const resolved = path.resolve(candidate)
		if (fsSync.existsSync(path.join(resolved, 'template', 'gfx'))) {
			root = resolved
			break
		}
	}
	repoRootCache = { env, root }
	return root
}

/**
 * The GFX editor committed in this repository (`gfx-editor/`). It is app code,
 * unlike the Caspar templates it edits, which stay in sofie-demo-assets.
 */
export function getGfxEditorRoot(): string | undefined {
	// backend/(src|dist)/background/media.* → repository root
	const root = path.resolve(__dirname, '../../../gfx-editor')
	return fsSync.existsSync(path.join(root, 'app', 'index.html')) ? root : undefined
}

/** The editor's settings API is available when its persistence module shipped. */
export function hasGfxEditorSettings(editorRoot: string | undefined): boolean {
	return Boolean(editorRoot && fsSync.existsSync(path.join(editorRoot, 'server', 'template-settings.mjs')))
}

/**
 * Ordered GFX template roots — first match wins when serving `/demo-assets/…`.
 *
 * Flat Caspar templates: `gfx/{name}.html`, `{name}.html`, or `{name}/index.html` stubs.
 *
 * 1. `GFX_TEMPLATES_ROOT` env (Docker bind mount to sofie-demo-assets, etc.)
 * 2. `{INGEST_MEDIA_ROOT}/gfx-templates/` (copy HTML templates onto the NAS ingest share)
 * 3. sofie-demo-assets `template/` in the megarepo (real Caspar templates)
 * 4. Bundled demo-assets stubs in the app image
 */
export function resolveGfxTemplateRoots(): string[] {
	const roots: string[] = []
	const seen = new Set<string>()

	const addRoot = (candidate: string | undefined) => {
		if (!candidate?.trim()) {
			return
		}
		const resolved = path.resolve(candidate.trim())
		if (seen.has(resolved) || !fsSync.existsSync(resolved)) {
			return
		}
		roots.push(resolved)
		seen.add(resolved)
	}

	addRoot(process.env.GFX_TEMPLATES_ROOT?.trim())
	addRoot(path.join(getIngestMediaRoot(), GFX_TEMPLATES_INGEST_SUBDIR))
	const repoRoot = getDemoAssetsRepoRoot()
	if (repoRoot) {
		addRoot(path.join(repoRoot, 'template'))
	}
	addRoot(getBundledGfxTemplatesRoot())

	return roots
}

function normalizePreviewBaseUrlForClient(url: string): string {
	if (url.startsWith('/')) {
		return url
	}
	try {
		const parsed = new URL(url)
		const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
		if (isLocalhost && parsed.pathname.replace(/\/+$/, '') === '/demo-assets') {
			return DEFAULT_PREVIEW_BASE_URL
		}
	} catch {
		// keep original
	}
	return url
}

/**
 * Resolve and validate a subdirectory path within the ingest root.
 * Throws if the path attempts directory traversal.
 */
function resolveIngestSubdir(subdir: string): string {
	const ingestRoot = path.resolve(getIngestMediaRoot())
	const safeSubdir = subdir.replace(/[/\\]/g, '')
	const targetDir = path.resolve(ingestRoot, toPhysicalMediaPath(safeSubdir))

	if (!targetDir.startsWith(ingestRoot + path.sep) && targetDir !== ingestRoot) {
		throw new Error('Invalid media path')
	}

	return targetDir
}

/**
 * Rundown `expectedStartTime` (ms epoch) from the rundowns table, or undefined
 * when the rundown is missing/unreadable — callers fall back to today's date.
 */
function readRundownExpectedStartTimeSync(rundownId: string): number | undefined {
	try {
		const row = db
			.prepare(`SELECT document FROM rundowns WHERE id = ? LIMIT 1;`)
			.get(rundownId) as DBRundown | undefined
		if (!row) {
			return undefined
		}
		const parsed = JSON.parse(row.document) as { expectedStartTime?: unknown }
		return typeof parsed.expectedStartTime === 'number' && Number.isFinite(parsed.expectedStartTime)
			? parsed.expectedStartTime
			: undefined
	} catch {
		return undefined
	}
}

function readRundownMediaFolderOverrideSync(rundownId: string): string | undefined {
	try {
		const row = db
			.prepare(`SELECT document FROM rundowns WHERE id = ? LIMIT 1;`)
			.get(rundownId) as DBRundown | undefined
		if (!row) return undefined
		const parsed = JSON.parse(row.document) as { mediaFolderPath?: unknown }
		return normalizeRundownMediaFolderPath(parsed.mediaFolderPath)
	} catch {
		return undefined
	}
}

/** NAS project ordering folder inside `<yy>_PROJEKTY` — fixed per show. */
const NAS_PROJECT_FOLDER = '016_Spravy_360s'
/** `<yy>_PROJEKTY/016_Spravy_360s/<MMDD>/<file>` — a broadcast-day clips path. */
const DATED_CLIPS_PATH_RE = new RegExp(`^\\d{2}_PROJEKTY/${NAS_PROJECT_FOLDER}/\\d{4}/(.+)$`)

/**
 * Point a broadcast-day clip path at `dayFolder`, keeping the filename
 * (`…/1217/HEADLINE1.mov` → `…/1222/HEADLINE1.mov`). Undefined when `value` is
 * not a dated clips path (persistent loops/wipes/assets, empty, non-string).
 */
export function rebaseDatedClipPath(value: unknown, dayFolder: string): string | undefined {
	if (typeof value !== 'string') return undefined
	const match = DATED_CLIPS_PATH_RE.exec(value.trim().replace(/\\/g, '/'))
	return match ? path.posix.join(dayFolder, match[1]) : undefined
}

/** Physical NAS subtree for persistent media; piece payloads keep flat logical paths. */
const NAS_PERSISTENT_MEDIA_FOLDER = '99_TECH/01_CCG_INGEST'
const PERSISTENT_MEDIA_SUBDIRS = new Set(['loops', 'wipes', 'assets'])

function toPhysicalMediaPath(normalizedRelativePath: string): string {
	const canonicalRelativePath = path.posix.normalize(normalizedRelativePath)
	const firstSegment = canonicalRelativePath.split('/', 1)[0]
	if (!PERSISTENT_MEDIA_SUBDIRS.has(firstSegment)) {
		return normalizedRelativePath
	}
	return path.posix.join(NAS_PERSISTENT_MEDIA_FOLDER, canonicalRelativePath)
}
/**
 * Broadcast-day folders follow the studio timezone regardless of host TZ, so
 * the rundown editor and the NAS-side folder cron agree on the day boundary.
 * Must match TZ in scripts/create-daily-clips-folder.sh.
 */
export const BROADCAST_DAY_TIMEZONE = 'Europe/Bratislava'
const broadcastDayParts = new Intl.DateTimeFormat('en-CA', {
	timeZone: BROADCAST_DAY_TIMEZONE,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
})

/**
 * Format a Date as the NAS daily clips path `<yy>_PROJEKTY/016_Spravy_360s/<MMDD>`
 * (studio timezone). Piece payloads embed this full tree-relative path, so any
 * day's rundown can resolve its clips as long as the tree is reachable — no
 * per-day path rewriting.
 */
function formatBroadcastDayPath(date: Date): string {
	const parts: Record<string, string> = {}
	for (const part of broadcastDayParts.formatToParts(date)) {
		parts[part.type] = part.value
	}
	const yy = parts.year.slice(-2)
	return path.posix.join(`${yy}_PROJEKTY`, NAS_PROJECT_FOLDER, `${parts.month}${parts.day}`)
}

/**
 * Broadcast day clips path (`<yy>_PROJEKTY/016_Spravy_360s/<MMDD>`) for a rundown —
 * its `expectedStartTime`, or today when unset/lookup fails.
 * Generated segment, never user input.
 */
function getRundownBroadcastDayPath(rundownId: string): string {
	const expectedStart = readRundownExpectedStartTimeSync(rundownId)
	return formatBroadcastDayPath(expectedStart !== undefined ? new Date(expectedStart) : new Date())
}

/** Clips folder for a rundown — explicit manual override first, then the broadcast date folder. */
export function getRundownClipsFolderPath(rundownId: string): string {
	return readRundownMediaFolderOverrideSync(rundownId) ?? getRundownBroadcastDayPath(rundownId)
}

/**
 * Get the absolute path to the media folder for a rundown.
 * `clips` lives in the NAS project tree `<yy>_PROJEKTY/016_Spravy_360s/<MMDD>/`
 * (created by scripts/create-daily-clips-folder.sh — the mount may be read-only
 * here); loops/wipes/assets keep flat logical paths but are read from the
 * persistent NAS subtree so Caspar can mirror the logical layout locally.
 */
function getRundownMediaFolder(rundownId: string, subdir: string = DEFAULT_SUBDIR): string {
	if (subdir.replace(/[/\\]/g, '') === DEFAULT_SUBDIR) {
		return resolveMediaAbsolutePath(getRundownClipsFolderPath(rundownId))
	}
	return resolveIngestSubdir(subdir)
}

/**
 * Get the relative media folder path (sanitized subdirectory name,
 * or the project-tree clips path for the daily clips folder).
 */
function getRelativeRundownMediaFolder(rundownId: string, subdir: string): string {
	const safeSubdir = subdir.replace(/[/\\]/g, '')
	if (safeSubdir === DEFAULT_SUBDIR) {
		return getRundownClipsFolderPath(rundownId)
	}
	return safeSubdir
}

/**
 * Convert an ingest-relative path to absolute filesystem path.
 * Validates against directory traversal attacks.
 */
export function resolveMediaAbsolutePath(relativePath: string): string {
	const ingestRoot = path.resolve(getIngestMediaRoot())
	const normalized = relativePath.replace(/^\/+/, '').replace(/\\/g, '/')
	const absolute = path.resolve(ingestRoot, toPhysicalMediaPath(normalized))

	if (!absolute.startsWith(ingestRoot + path.sep) && absolute !== ingestRoot) {
		throw new Error(`Invalid media path: ${relativePath}`)
	}

	return absolute
}

const FFPROBE_TIMEOUT_MS = 10_000
const FFPROBE_CONCURRENCY = 4
const FRAME_PROBE_CONCURRENCY = 2
const DURATION_CACHE_MAX = 512
const DURATION_CACHE_TTL_MS = 30 * 60 * 1000

type DurationCacheEntry = {
	mtime: number
	size: number
	durationSeconds: number
	cachedAt: number
}

type InFlightDurationProbe = {
	mtime: number
	size: number
	promise: Promise<number | undefined>
}

/** Last-frame check for one file version; `black` is set once the decode settles. */
type FrameCheckEntry = {
	mtime: number
	size: number
	done: boolean
	/** When a failed check (no result) finished — retried after FRAME_CHECK_RETRY_MS. */
	failedAt?: number
	black?: boolean
}

/** Cache probed durations across listRundownMedia polls (keyed by resolved absolute path). */
const durationSecondsCache = new Map<string, DurationCacheEntry>()
/** In-flight probes so overlapping polls reuse the same ffprobe only for the same file stats. */
const inFlightDurationProbes = new Map<string, InFlightDurationProbe>()
/**
 * Last-frame checks keyed by path, independent of the duration cache so evicting a
 * duration never restarts a decode. Only the rundown listing starts these.
 */
const frameChecks = new Map<string, FrameCheckEntry>()
const FRAME_CHECK_RETRY_MS = 5 * 60 * 1000

/**
 * Concurrency-limited runner: waits in a queue when `limit` runs are active.
 */
function createSlotPool(limit: number) {
	let active = 0
	const waitQueue: Array<() => void> = []
	return async function withSlot<T>(run: () => Promise<T>): Promise<T> {
		if (active >= limit) {
			await new Promise<void>((resolve) => {
				waitQueue.push(resolve)
			})
		}
		active++
		try {
			return await run()
		} finally {
			active--
			const next = waitQueue.shift()
			if (next) {
				next()
			}
		}
	}
}

/** ffprobe duration probes. */
const withFfprobeSlot = createSlotPool(FFPROBE_CONCURRENCY)
/** ffmpeg last-frame decodes — own pool so slow decodes never queue duration probes. */
const withFrameProbeSlot = createSlotPool(FRAME_PROBE_CONCURRENCY)

/**
 * Add or update a duration cache entry using LRU eviction.
 */
function setDurationCacheEntry(filePath: string, entry: DurationCacheEntry): void {
	// LRU: re-insert so the entry becomes the newest.
	durationSecondsCache.delete(filePath)
	durationSecondsCache.set(filePath, entry)
	while (durationSecondsCache.size > DURATION_CACHE_MAX) {
		const oldest = durationSecondsCache.keys().next().value
		if (oldest === undefined) {
			break
		}
		durationSecondsCache.delete(oldest)
	}
}

/**
 * Retrieve a cached duration entry if valid (matches mtime/size and not expired).
 */
function readDurationCacheEntry(
	filePath: string,
	mtime: number,
	size: number
): DurationCacheEntry | undefined {
	const cached = durationSecondsCache.get(filePath)
	if (!cached) {
		return undefined
	}
	if (Date.now() - cached.cachedAt > DURATION_CACHE_TTL_MS) {
		durationSecondsCache.delete(filePath)
		return undefined
	}
	if (cached.mtime !== mtime || cached.size !== size) {
		return undefined
	}
	setDurationCacheEntry(filePath, cached)
	return cached
}

/**
 * Remove stale or deleted file entries from the duration cache.
 */
function pruneDurationCache(liveFilePaths: Set<string>, folderPath: string): void {
	const folderRoot = folderPath.endsWith(path.sep) ? folderPath : `${folderPath}${path.sep}`
	const now = Date.now()
	for (const [key, entry] of durationSecondsCache) {
		const expired = now - entry.cachedAt > DURATION_CACHE_TTL_MS
		const inThisFolder = key.startsWith(folderRoot)
		const removed = inThisFolder && !liveFilePaths.has(key)
		if (expired || removed) {
			durationSecondsCache.delete(key)
		}
	}
	for (const key of frameChecks.keys()) {
		// Direct children only: a nested override folder (`show/day`) keeps its results.
		if (path.dirname(key) === path.resolve(folderPath) && !liveFilePaths.has(key)) {
			frameChecks.delete(key)
		}
	}
}

/**
 * Non-blocking last-frame classification: returns the finished result for this
 * file version, else starts the decode (once) and returns undefined — a later
 * listing poll picks the result up, so the picker never waits on ffmpeg.
 */
function peekLastFrameBlack(filePath: string, mtime: number, size: number): boolean | undefined {
	const existing = frameChecks.get(filePath)
	const retryFailed =
		existing?.failedAt !== undefined && Date.now() - existing.failedAt > FRAME_CHECK_RETRY_MS
	if (existing && existing.mtime === mtime && existing.size === size && !retryFailed) {
		return existing.black
	}
	const entry: FrameCheckEntry = { mtime, size, done: false }
	frameChecks.set(filePath, entry)
	if (frameChecks.size > DURATION_CACHE_MAX) {
		// Oldest first; skip running decodes so they are never started twice.
		for (const [key, candidate] of frameChecks) {
			if (frameChecks.size <= DURATION_CACHE_MAX) break
			if (candidate.done) frameChecks.delete(key)
		}
	}
	// A failed/timed-out decode (no result) is retried by a listing after FRAME_CHECK_RETRY_MS.
	void withFrameProbeSlot(() => probeLastFrameBlack(filePath)).then(
		(black) => {
			entry.black = black
			entry.done = true
			if (black === undefined) entry.failedAt = Date.now()
		},
		() => {
			entry.done = true
			entry.failedAt = Date.now()
		}
	)
	return undefined
}

/**
 * Probe media duration with caching and in-flight deduplication.
 */
async function probeDurationCached(
	filePath: string,
	mtime: number,
	size: number
): Promise<number | undefined> {
	const cached = readDurationCacheEntry(filePath, mtime, size)
	if (cached) {
		return cached.durationSeconds
	}

	const existing = inFlightDurationProbes.get(filePath)
	if (existing && existing.mtime === mtime && existing.size === size) {
		return existing.promise
	}

	const probePromise: Promise<number | undefined> = withFfprobeSlot(() =>
		probeMediaDurationSeconds(filePath)
	)
		.then((durationSeconds) => {
			// Failures are not cached: a timeout or missing ffprobe must not suppress
			// retries for the full successful-probe TTL.
			if (durationSeconds !== undefined) {
				setDurationCacheEntry(filePath, { mtime, size, durationSeconds, cachedAt: Date.now() })
			}
			return durationSeconds
		})
		.finally(() => {
			if (inFlightDurationProbes.get(filePath)?.promise === probePromise) {
				inFlightDurationProbes.delete(filePath)
			}
		})

	inFlightDurationProbes.set(filePath, { mtime, size, promise: probePromise })
	return probePromise
}

/**
 * Pick a playable duration (seconds) from ffprobe JSON.
 *
 * Container `format.duration` / stream `duration` tags are often wrong on NLE /
 * phone exports (mvhd lies while samples are longer). Prefer the longest of:
 * - format.duration
 * - per-stream duration
 * - video `nb_frames / avg_frame_rate` when both are present
 *
 * That matches what Chromium's `<video>` typically reports for the same file.
 */
export function pickDurationSecondsFromFfprobeJson(probe: {
	format?: { duration?: string | number }
	streams?: Array<{
		codec_type?: string
		duration?: string | number
		nb_frames?: string | number
		avg_frame_rate?: string
		r_frame_rate?: string
	}>
}): number | undefined {
	const candidates: number[] = []

	const push = (raw: unknown) => {
		const seconds =
			typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseFloat(raw) : Number.NaN
		if (Number.isFinite(seconds) && seconds > 0) {
			candidates.push(seconds)
		}
	}

	push(probe.format?.duration)

	for (const stream of probe.streams ?? []) {
		push(stream.duration)
		if (stream.codec_type !== 'video') {
			continue
		}
		const framesRaw = stream.nb_frames
		const frames =
			typeof framesRaw === 'number'
				? framesRaw
				: typeof framesRaw === 'string'
					? Number.parseInt(framesRaw, 10)
					: Number.NaN
		if (!Number.isFinite(frames) || frames <= 0) {
			continue
		}
		const rate = parseFfprobeFrameRate(stream.avg_frame_rate) ?? parseFfprobeFrameRate(stream.r_frame_rate)
		if (rate !== undefined) {
			candidates.push(frames / rate)
		}
	}

	if (candidates.length === 0) {
		return undefined
	}

	return Math.max(...candidates)
}

/** Parse ffprobe `N/D` rates; reject missing, non-finite, and `0/0`. */
function parseFfprobeFrameRate(rateStr: string | undefined): number | undefined {
	if (typeof rateStr !== 'string' || !rateStr.includes('/')) {
		return undefined
	}
	const [numStr, denStr] = rateStr.split('/')
	const num = Number.parseFloat(numStr)
	const den = Number.parseFloat(denStr)
	if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) {
		return undefined
	}
	return num / den
}

const LAST_FRAME_PROBE_WIDTH = 32
const LAST_FRAME_PROBE_HEIGHT = 18
const LAST_FRAME_PROBE_BYTES = LAST_FRAME_PROBE_WIDTH * LAST_FRAME_PROBE_HEIGHT * 4
/** Max premultiplied 8-bit channel value still counted as black (limited-range noise). */
const BLACK_CHANNEL_MAX = 16
/** Mean alpha a frame needs to count as opaque — a half-transparent black still shows the layer below. */
const OPAQUE_ALPHA_MIN = 250

/**
 * True when an RGBA frame is opaque black: near-opaque and no visible pixel
 * brighter than {@link BLACK_CHANNEL_MAX}. A transparent frame is not black. It
 * shows the layers below. An opaque black last frame is held by Caspar after a
 * non-looping clip ends and covers everything below it (bg_loop / pod on the LED).
 */
export function isOpaqueBlackFrame(rgba: Uint8Array): boolean {
	const pixels = rgba.length / 4
	if (pixels === 0) {
		return false
	}
	let alphaSum = 0
	for (let i = 0; i < rgba.length; i += 4) {
		const alpha = rgba[i + 3]
		alphaSum += alpha
		if ((Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) * alpha) / 255 > BLACK_CHANNEL_MAX) {
			return false
		}
	}
	return alphaSum / pixels >= OPAQUE_ALPHA_MIN
}

/**
 * Decode the last video frame (downscaled) with ffmpeg and check it for opaque
 * black. Undefined when ffmpeg is missing, the file has no video, or decoding fails.
 */
export async function probeLastFrameBlack(absolutePath: string): Promise<boolean | undefined> {
	if (/\.wav$/i.test(absolutePath) || !PROBABLE_MEDIA_EXTENSIONS.test(absolutePath)) {
		return undefined
	}

	return new Promise((resolve) => {
		let settled = false
		// Only the last frame matters — keep a tail of that size, not the whole decode.
		let tail = Buffer.alloc(0)
		const child = spawn(
			'ffmpeg',
			[
				'-v',
				'error',
				'-sseof',
				'-1',
				'-i',
				absolutePath,
				'-an',
				'-vf',
				`scale=${LAST_FRAME_PROBE_WIDTH}:${LAST_FRAME_PROBE_HEIGHT},format=rgba`,
				'-f',
				'rawvideo',
				'pipe:1'
			],
			{ stdio: ['ignore', 'pipe', 'ignore'] }
		)
		const finish = (value: boolean | undefined) => {
			if (settled) {
				return
			}
			settled = true
			clearTimeout(timer)
			resolve(value)
		}
		const timer = setTimeout(() => {
			child.kill('SIGKILL')
			finish(undefined)
		}, FFPROBE_TIMEOUT_MS)

		child.stdout.on('data', (chunk: Buffer) => {
			tail = Buffer.concat([tail, chunk])
			if (tail.length > LAST_FRAME_PROBE_BYTES) {
				tail = tail.subarray(tail.length - LAST_FRAME_PROBE_BYTES)
			}
		})
		// ENOENT when ffmpeg is missing; never touches ffprobeAvailability.
		child.on('error', () => finish(undefined))
		child.on('close', (code) => {
			if (code !== 0 || tail.length < LAST_FRAME_PROBE_BYTES) {
				finish(undefined)
				return
			}
			finish(isOpaqueBlackFrame(tail))
		})
	})
}

let ffprobeAvailability: Promise<boolean> | undefined

/**
 * True when `ffprobe` is on PATH (cached after first check).
 * Docker images before the ffmpeg package had silent probe failures.
 */
export async function isFfprobeAvailable(): Promise<boolean> {
	if (!ffprobeAvailability) {
		ffprobeAvailability = new Promise((resolve) => {
			const child = spawn('ffprobe', ['-version'], { stdio: ['ignore', 'ignore', 'ignore'] })
			child.on('error', () => resolve(false))
			child.on('close', (code) => resolve(code === 0))
		})
	}
	return ffprobeAvailability
}

/** Reset cached ffprobe availability (tests). */
export function resetFfprobeAvailabilityCacheForTests(): void {
	ffprobeAvailability = undefined
}

/**
 * Probe clip duration in seconds via ffprobe. Returns undefined when unavailable.
 */
export async function probeMediaDurationSeconds(absolutePath: string): Promise<number | undefined> {
	if (!PROBABLE_MEDIA_EXTENSIONS.test(absolutePath)) {
		return undefined
	}

	return new Promise((resolve) => {
		let settled = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const finish = (value: number | undefined) => {
			if (settled) {
				return
			}
			settled = true
			if (timer !== undefined) {
				clearTimeout(timer)
			}
			resolve(value)
		}

		const child = spawn(
			'ffprobe',
			[
				'-v',
				'error',
				'-show_entries',
				'format=duration:stream=duration,nb_frames,avg_frame_rate,r_frame_rate,codec_type',
				'-of',
				'json',
				absolutePath
			],
			{ stdio: ['ignore', 'pipe', 'ignore'] }
		)

		timer = setTimeout(() => {
			child.kill('SIGKILL')
			finish(undefined)
		}, FFPROBE_TIMEOUT_MS)

		let stdout = ''
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8')
		})

		child.on('error', () => {
			// ENOENT when ffprobe is missing from the image / host PATH.
			ffprobeAvailability = Promise.resolve(false)
			finish(undefined)
		})
		child.on('close', (code) => {
			if (code !== 0) {
				finish(undefined)
				return
			}
			try {
				const parsed = JSON.parse(stdout) as Parameters<typeof pickDurationSecondsFromFfprobeJson>[0]
				finish(pickDurationSecondsFromFfprobeJson(parsed))
			} catch {
				finish(undefined)
			}
		})
	})
}

/**
 * Probe duration for a media file specified by ingest-relative path.
 */
export async function probeRelativeMediaDurationSeconds(
	relativePath: string
): Promise<number | undefined> {
	const absolute = resolveMediaAbsolutePath(relativePath)
	let stats
	try {
		stats = await fs.stat(absolute)
		if (!stats.isFile()) {
			return undefined
		}
	} catch {
		return undefined
	}
	return probeDurationCached(absolute, stats.mtimeMs, stats.size)
}

export interface RundownMediaListing {
	files: MediaFileEntry[]
	/** Path relative to ingest root, e.g. clips */
	folderPath: string
	/** Absolute filesystem path for the media subfolder */
	absoluteFolderPath: string
	folderExists: boolean
	ingestMediaRoot: string
}

/**
 * List all media files in the rundown's ingest folder with probed durations.
 */
export async function listRundownMedia(
	rundownId: string,
	subdir: string = DEFAULT_SUBDIR
): Promise<RundownMediaListing> {
	const mediaDir = getRundownMediaFolder(rundownId, subdir)
	const relativeFolderPath = getRelativeRundownMediaFolder(rundownId, subdir)
	const ingestMediaRoot = getIngestMediaRoot()

	let entries
	let folderExists = true
	try {
		entries = await fs.readdir(mediaDir, { withFileTypes: true })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return {
				files: [],
				folderPath: relativeFolderPath,
				absoluteFolderPath: mediaDir,
				folderExists: false,
				ingestMediaRoot,
			}
		}
		throw error
	}

	const fileInfos: Array<{
		name: string
		relativePath: string
		filePath: string
		size: number
		mtime: number
	}> = []

	for (const entry of entries) {
		if (!entry.isFile()) {
			continue
		}

		const filePath = path.join(mediaDir, entry.name)
		const stats = await fs.stat(filePath)
		const relativePath = path.posix.join(relativeFolderPath, entry.name)
		fileInfos.push({
			name: entry.name,
			relativePath,
			filePath,
			size: stats.size,
			mtime: stats.mtimeMs
		})
	}

	const liveFilePaths = new Set(fileInfos.map((info) => info.filePath))
	pruneDurationCache(liveFilePaths, mediaDir)

	const files: MediaFileEntry[] = await Promise.all(
		fileInfos.map(async (info) => {
			const durationSeconds = await probeDurationCached(info.filePath, info.mtime, info.size)
			const lastFrameBlack =
				durationSeconds !== undefined
					? peekLastFrameBlack(info.filePath, info.mtime, info.size)
					: undefined

			return {
				name: info.name,
				path: info.relativePath,
				size: info.size,
				mtime: info.mtime,
				durationSeconds,
				...(lastFrameBlack ? { lastFrameBlack: true } : {})
			}
		})
	)

	files.sort((a, b) => a.name.localeCompare(b.name))

	return {
		files,
		folderPath: relativeFolderPath,
		absoluteFolderPath: mediaDir,
		folderExists,
		ingestMediaRoot,
	}
}

/** Create the rundown ingest clips folder (and parents) if missing. */
export async function ensureRundownMediaFolder(
	rundownId: string,
	subdir: string = DEFAULT_SUBDIR
): Promise<RundownMediaListing> {
	const mediaDir = getRundownMediaFolder(rundownId, subdir)
	try {
		await fs.mkdir(mediaDir, { recursive: true })
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		// Read-only NAS mounts must not break the picker — the daily clips
		// folder is created by cron (scripts/create-daily-clips-folder.sh).
		if (code !== 'ENOTSUP' && code !== 'EROFS' && code !== 'EACCES') {
			throw error
		}
		return {
			files: [],
			folderPath: getRelativeRundownMediaFolder(rundownId, subdir),
			absoluteFolderPath: mediaDir,
			folderExists: false,
			ingestMediaRoot: getIngestMediaRoot()
		}
	}
	return listRundownMedia(rundownId, subdir)
}
