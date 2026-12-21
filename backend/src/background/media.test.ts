import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { db } from './db.js'
import {
	getBundledGfxTemplatesRoot,
	getPreviewBaseUrl,
	isOpaqueBlackFrame,
	listRundownMedia,
	pickDurationSecondsFromFfprobeJson,
	probeRelativeMediaDurationSeconds,
	rebaseDatedClipPath,
	resolveGfxTemplateRoots,
	resolveMediaAbsolutePath
} from './media.js'
import { readApplicationSettingsSync } from './settingsResolver.js'

function clearSettingsPreviewBaseUrl(): () => void {
	const row = db
		.prepare(`SELECT document FROM settings WHERE id = 'settings'`)
		.get() as { document: string } | undefined
	if (!row) {
		return () => undefined
	}

	const parsed = JSON.parse(row.document) as Record<string, unknown>
	if (!('previewBaseUrl' in parsed)) {
		return () => undefined
	}

	const next = { ...parsed }
	delete next.previewBaseUrl
	db.prepare(`UPDATE settings SET document = json(?) WHERE id = 'settings'`).run(JSON.stringify(next))

	return () => {
		db.prepare(`UPDATE settings SET document = json(?) WHERE id = 'settings'`).run(row.document)
	}
}

describe('getPreviewBaseUrl', () => {
	it('falls back to default when PREVIEW_BASE_URL normalizes to an invalid suffix-only value', () => {
		const restoreSettings = clearSettingsPreviewBaseUrl()
		const previousPreviewBaseUrl = process.env.PREVIEW_BASE_URL
		try {
			process.env.PREVIEW_BASE_URL = '?cache=/'
			assert.equal(readApplicationSettingsSync()?.previewBaseUrl, undefined)
			assert.equal(getPreviewBaseUrl(), '/demo-assets')
		} finally {
			if (previousPreviewBaseUrl === undefined) {
				delete process.env.PREVIEW_BASE_URL
			} else {
				process.env.PREVIEW_BASE_URL = previousPreviewBaseUrl
			}
			restoreSettings()
		}
	})

	it('returns relative preview base URL segments from env', () => {
		const restoreSettings = clearSettingsPreviewBaseUrl()
		const previousPreviewBaseUrl = process.env.PREVIEW_BASE_URL
		try {
			process.env.PREVIEW_BASE_URL = 'gfx/'
			assert.equal(readApplicationSettingsSync()?.previewBaseUrl, undefined)
			assert.equal(getPreviewBaseUrl(), 'gfx')
		} finally {
			if (previousPreviewBaseUrl === undefined) {
				delete process.env.PREVIEW_BASE_URL
			} else {
				process.env.PREVIEW_BASE_URL = previousPreviewBaseUrl
			}
			restoreSettings()
		}
	})

	it('rewrites localhost absolute preview URLs to same-origin /demo-assets', () => {
		const restoreSettings = clearSettingsPreviewBaseUrl()
		const previousPreviewBaseUrl = process.env.PREVIEW_BASE_URL
		try {
			process.env.PREVIEW_BASE_URL = 'http://localhost:3010/demo-assets'
			assert.equal(getPreviewBaseUrl(), '/demo-assets')
			process.env.PREVIEW_BASE_URL = 'http://127.0.0.1:3010/demo-assets/'
			assert.equal(getPreviewBaseUrl(), '/demo-assets')
		} finally {
			if (previousPreviewBaseUrl === undefined) {
				delete process.env.PREVIEW_BASE_URL
			} else {
				process.env.PREVIEW_BASE_URL = previousPreviewBaseUrl
			}
			restoreSettings()
		}
	})
})

/** Temporarily clear settings.ingestMediaRoot so INGEST_MEDIA_ROOT env wins. */
function clearSettingsIngestMediaRoot(): () => void {
	const row = db
		.prepare(`SELECT document FROM settings WHERE id = 'settings'`)
		.get() as { document: string } | undefined
	if (!row) {
		return () => undefined
	}
	const parsed = JSON.parse(row.document) as Record<string, unknown>
	if (!('ingestMediaRoot' in parsed)) {
		return () => undefined
	}
	const next = { ...parsed }
	delete next.ingestMediaRoot
	db.prepare(`UPDATE settings SET document = json(?) WHERE id = 'settings'`).run(JSON.stringify(next))
	return () => {
		db.prepare(`UPDATE settings SET document = json(?) WHERE id = 'settings'`).run(row.document)
	}
}

function formatClipsDayPath(date: Date): string {
	const parts: Record<string, string> = {}
	for (const part of new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Bratislava',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).formatToParts(date)) {
		parts[part.type] = part.value
	}
	return `${parts.year.slice(-2)}_PROJEKTY/016_Spravy_360s/${parts.month}${parts.day}`
}

describe('daily clips folder', () => {
	it('lists clips from <yy>_PROJEKTY/016_Spravy_360s/<MMDD> of the rundown expectedStartTime', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-ingest-'))
		const rundownId = `test-rundown-${Date.now()}`
		// 30 Nov 2025, 18:30 local time
		const start = new Date(2025, 10, 30, 18, 30).getTime()
		const day = formatClipsDayPath(new Date(start))
		fs.mkdirSync(path.join(ingestRoot, day), { recursive: true })
		fs.writeFileSync(path.join(ingestRoot, day, 'syn1.mp4'), 'x')
		const physicalLoops = path.join(ingestRoot, '99_TECH/01_CCG_INGEST/loops')
		fs.mkdirSync(physicalLoops, { recursive: true })
		fs.writeFileSync(path.join(physicalLoops, 'bg_music_a.wav'), 'x')
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			rundownId,
			JSON.stringify({ name: 'T', sync: false, isTemplate: false, expectedStartTime: start })
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		try {
			const listing = await listRundownMedia(rundownId, 'clips')
			assert.equal(listing.folderPath, day)
			assert.deepEqual(
				listing.files.map((f) => f.path),
				[`${day}/syn1.mp4`]
			)
			// Persistent subdirs keep flat logical paths while scanning the NAS subtree.
			const loops = await listRundownMedia(rundownId, 'loops')
			assert.equal(loops.folderPath, 'loops')
			assert.equal(loops.absoluteFolderPath, physicalLoops)
			assert.deepEqual(
				loops.files.map((f) => f.path),
				['loops/bg_music_a.wav']
			)
			assert.equal(
				resolveMediaAbsolutePath('loops/bg_music_a.wav'),
				path.join(physicalLoops, 'bg_music_a.wav')
			)
			assert.equal(
				resolveMediaAbsolutePath('./loops/bg_music_a.wav'),
				path.join(physicalLoops, 'bg_music_a.wav')
			)
		} finally {
			if (previousRoot === undefined) {
				delete process.env.INGEST_MEDIA_ROOT
			} else {
				process.env.INGEST_MEDIA_ROOT = previousRoot
			}
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('resolves a clips override through the persistent-media alias', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-ingest-'))
		const rundownId = `test-rundown-override-${Date.now()}`
		const physicalLoops = path.join(ingestRoot, '99_TECH/01_CCG_INGEST/loops')
		fs.mkdirSync(physicalLoops, { recursive: true })
		fs.writeFileSync(path.join(physicalLoops, 'bg_music_a.wav'), 'x')
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			rundownId,
			JSON.stringify({ name: 'T', sync: false, isTemplate: false, mediaFolderPath: 'loops' })
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		try {
			const listing = await listRundownMedia(rundownId, 'clips')
			assert.equal(listing.folderPath, 'loops')
			assert.equal(listing.absoluteFolderPath, physicalLoops)
			assert.deepEqual(
				listing.files.map((f) => f.path),
				['loops/bg_music_a.wav']
			)
		} finally {
			if (previousRoot === undefined) {
				delete process.env.INGEST_MEDIA_ROOT
			} else {
				process.env.INGEST_MEDIA_ROOT = previousRoot
			}
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('falls back to today when the rundown does not exist', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-ingest-'))
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		try {
			const listing = await listRundownMedia('no-such-rundown', 'clips')
			assert.equal(listing.folderPath, formatClipsDayPath(new Date()))
			assert.equal(listing.folderExists, false)
		} finally {
			if (previousRoot === undefined) {
				delete process.env.INGEST_MEDIA_ROOT
			} else {
				process.env.INGEST_MEDIA_ROOT = previousRoot
			}
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})
})


function writeExecutable(filePath: string, contents: string): void {
	fs.writeFileSync(filePath, contents, { mode: 0o755 })
}

function countLines(filePath: string): number {
	if (!fs.existsSync(filePath)) return 0
	return fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).length
}

async function waitForCondition(check: () => boolean, timeoutMs = 1500): Promise<void> {
	const started = Date.now()
	while (!check()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error('Timed out waiting for test condition')
		}
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

describe('probeRelativeMediaDurationSeconds cache', () => {
	it('probes wav files through the persistent-media alias', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-wav-'))
		const bin = path.join(ingestRoot, 'bin')
		const physicalLoops = path.join(ingestRoot, '99_TECH/01_CCG_INGEST/loops')
		fs.mkdirSync(bin)
		fs.mkdirSync(physicalLoops, { recursive: true })
		fs.writeFileSync(path.join(physicalLoops, 'bg_music_a.wav'), 'x')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
printf '%s' '{"format":{"duration":"12.5"}}'
`
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			assert.equal(await probeRelativeMediaDurationSeconds('loops/bg_music_a.wav'), 12.5)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('does not cache ffprobe failures', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-ingest-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		fs.writeFileSync(path.join(ingestRoot, 'clip.mp4'), 'x')
		const countFile = path.join(ingestRoot, 'count')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh\necho x >> '${countFile}'\nexit 1\n`
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			assert.equal(await probeRelativeMediaDurationSeconds('clip.mp4'), undefined)
			assert.equal(await probeRelativeMediaDurationSeconds('clip.mp4'), undefined)
			assert.equal(countLines(countFile), 2)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('deduplicates same-stat in-flight probes and newer probes cannot be removed by older ones', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-race-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		const clipPath = path.join(ingestRoot, 'clip.mp4')
		fs.writeFileSync(clipPath, 'x')
		const countFile = path.join(ingestRoot, 'count')
		const releaseFile = path.join(ingestRoot, 'release')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
echo x >> '${countFile}'
n=$(wc -l < '${countFile}' | tr -d ' ')
if [ "$n" -eq 1 ]; then
	sleep 0.2
else
	i=0
	while [ ! -f '${releaseFile}' ] && [ "$i" -lt 150 ]; do
		sleep 0.02
		i=$((i + 1))
	done
fi
printf '%s' '{"format":{"duration":"2.345"}}'
`
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			const first = probeRelativeMediaDurationSeconds('clip.mp4')
			await waitForCondition(() => countLines(countFile) === 1)

			// Same mtime+size shares the first probe.
			const sameFile = probeRelativeMediaDurationSeconds('clip.mp4')
			assert.equal(countLines(countFile), 1)

			// A changed file starts a second probe even while the first is running.
			fs.writeFileSync(clipPath, 'changed-file-contents')
			const second = probeRelativeMediaDurationSeconds('clip.mp4')
			await waitForCondition(() => countLines(countFile) === 2)
			const secondDuplicate = probeRelativeMediaDurationSeconds('clip.mp4')
			assert.equal(countLines(countFile), 2)

			// After the first probe settles, it must not remove the newer in-flight entry.
			await first
			const afterFirstSettled = probeRelativeMediaDurationSeconds('clip.mp4')
			assert.equal(countLines(countFile), 2)
			fs.writeFileSync(releaseFile, 'go')

			assert.equal(await sameFile, 2.345)
			assert.equal(await second, 2.345)
			assert.equal(await secondDuplicate, 2.345)
			assert.equal(await afterFirstSettled, 2.345)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('deduplicates relative-path aliases for the same resolved file', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-alias-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		fs.writeFileSync(path.join(ingestRoot, 'clip.mp4'), 'x')
		const countFile = path.join(ingestRoot, 'count')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
echo x >> '${countFile}'
sleep 0.1
printf '%s' '{"format":{"duration":"2.345"}}'
`
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			const [direct, aliased] = await Promise.all([
				probeRelativeMediaDurationSeconds('clip.mp4'),
				probeRelativeMediaDurationSeconds('./clip.mp4')
			])
			assert.equal(direct, 2.345)
			assert.equal(aliased, 2.345)
			assert.equal(countLines(countFile), 1)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('returns unrounded probed durations in media listings', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-precision-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		const rundownId = `test-rundown-precision-${Date.now()}`
		const start = new Date(2025, 10, 30, 18, 30).getTime()
		const day = formatClipsDayPath(new Date(start))
		fs.mkdirSync(path.join(ingestRoot, day), { recursive: true })
		fs.writeFileSync(path.join(ingestRoot, day, 'clip.mp4'), 'x')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
printf '%s' '{"format":{"duration":"2.345"}}'
`
		)
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			rundownId,
			JSON.stringify({ name: 'T', sync: false, isTemplate: false, expectedStartTime: start })
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			const listing = await listRundownMedia(rundownId, 'clips')
			assert.equal(listing.files[0]?.durationSeconds, 2.345)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})
})

describe('rebaseDatedClipPath', () => {
	const today = '26_PROJEKTY/016_Spravy_360s/1222'

	it('moves a dated clip to the given day folder, keeping the filename', () => {
		assert.equal(
			rebaseDatedClipPath('26_PROJEKTY/016_Spravy_360s/1217/HEADLINE1.mov', today),
			'26_PROJEKTY/016_Spravy_360s/1222/HEADLINE1.mov'
		)
		assert.equal(
			rebaseDatedClipPath('25_PROJEKTY/016_Spravy_360s/1231/sub/clip.mp4', today),
			'26_PROJEKTY/016_Spravy_360s/1222/sub/clip.mp4'
		)
		assert.equal(
			rebaseDatedClipPath('26_PROJEKTY\\016_Spravy_360s\\1217\\HEADLINE2.mov', today),
			'26_PROJEKTY/016_Spravy_360s/1222/HEADLINE2.mov'
		)
	})

	it('leaves persistent media, other shows and non-paths alone', () => {
		for (const value of ['loops/bg_loop.mov', 'assets/outro', '26_PROJEKTY/999_other/1217/a.mov', 'HEADLINE', '', 3]) {
			assert.equal(rebaseDatedClipPath(value, today), undefined)
		}
	})
})

describe('isOpaqueBlackFrame', () => {
	const frame = (rgba: [number, number, number, number], pixels = 4) =>
		Uint8Array.from({ length: pixels * 4 }, (_, i) => rgba[i % 4])

	it('flags an opaque black frame', () => {
		assert.equal(isOpaqueBlackFrame(frame([0, 0, 0, 255])), true)
		assert.equal(isOpaqueBlackFrame(frame([12, 14, 10, 255])), true)
	})

	it('does not flag a transparent frame (layers below stay visible)', () => {
		assert.equal(isOpaqueBlackFrame(frame([0, 0, 0, 0])), false)
		assert.equal(isOpaqueBlackFrame(frame([0, 0, 0, 128])), false) // half-transparent
	})

	it('does not flag a frame with visible content', () => {
		const rgba = frame([0, 0, 0, 255])
		rgba.set([200, 180, 40, 255], 4)
		assert.equal(isOpaqueBlackFrame(rgba), false)
	})
})

describe('last-frame black check in media listings', () => {
	it('returns the duration without waiting for a slow frame check', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-slowframe-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		fs.writeFileSync(path.join(ingestRoot, 'slow.mov'), 'x')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
printf '%s' '{"format":{"duration":"3"}}'
`
		)
		writeExecutable(path.join(bin, 'ffmpeg'), `#!/bin/sh\nsleep 3\n`)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			const started = Date.now()
			assert.equal(await probeRelativeMediaDurationSeconds('slow.mov'), 3)
			assert.ok(Date.now() - started < 2000, 'duration must not wait for ffmpeg')
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})

	it('marks clips whose last frame is opaque black', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-probe-black-'))
		const bin = path.join(ingestRoot, 'bin')
		fs.mkdirSync(bin)
		const rundownId = `test-rundown-black-${Date.now()}`
		const start = new Date(2025, 10, 30, 18, 30).getTime()
		const day = formatClipsDayPath(new Date(start))
		fs.mkdirSync(path.join(ingestRoot, day), { recursive: true })
		fs.writeFileSync(path.join(ingestRoot, day, 'black.mov'), 'x')
		fs.writeFileSync(path.join(ingestRoot, day, 'ok.mov'), 'x')
		writeExecutable(
			path.join(bin, 'ffprobe'),
			`#!/bin/sh
printf '%s' '{"format":{"duration":"2"}}'
`
		)
		// Stub ffmpeg: one 32x18 RGBA frame — opaque black for black.mov, white otherwise.
		writeExecutable(
			path.join(bin, 'ffmpeg'),
			`#!/usr/bin/env node
const black = process.argv.some((a) => a.endsWith('black.mov'))
const px = black ? [0, 0, 0, 255] : [255, 255, 255, 255]
process.stdout.write(Buffer.from(Array.from({ length: 32 * 18 * 4 }, (_, i) => px[i % 4])))
`
		)
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			rundownId,
			JSON.stringify({ name: 'T', sync: false, isTemplate: false, expectedStartTime: start })
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		const previousPath = process.env.PATH
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`
		try {
			// First listing starts the decode without waiting; a later poll reports it.
			const first = await listRundownMedia(rundownId, 'clips')
			assert.ok(first.files.every((f) => f.lastFrameBlack === undefined))
			let listing = first
			for (let i = 0; i < 50; i++) {
				await new Promise((r) => setTimeout(r, 50))
				listing = await listRundownMedia(rundownId, 'clips')
				if (listing.files.some((f) => f.lastFrameBlack)) break
			}
			const byName = Object.fromEntries(listing.files.map((f) => [f.name, f]))
			assert.equal(byName['black.mov']?.lastFrameBlack, true)
			assert.equal(byName['ok.mov']?.lastFrameBlack, undefined)
			assert.equal(byName['ok.mov']?.durationSeconds, 2)
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			if (previousPath === undefined) delete process.env.PATH
			else process.env.PATH = previousPath
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})
})

describe('resolveGfxTemplateRoots', () => {
	it('always includes bundled demo-assets as a fallback root', () => {
		const bundled = getBundledGfxTemplatesRoot()
		const roots = resolveGfxTemplateRoots()
		assert.ok(roots.includes(bundled), `expected bundled root ${bundled} in ${roots.join(', ')}`)
	})
})

describe('pickDurationSecondsFromFfprobeJson', () => {
	it('prefers nb_frames / fps when container duration tags are short', () => {
		assert.equal(
			pickDurationSecondsFromFfprobeJson({
				format: { duration: '12.000000' },
				streams: [
					{
						codec_type: 'video',
						duration: '12.000000',
						nb_frames: '450',
						avg_frame_rate: '25/1'
					},
					{
						codec_type: 'audio',
						duration: '12.000000'
					}
				]
			}),
			18
		)
	})

	it('returns format duration when frames are absent', () => {
		assert.equal(
			pickDurationSecondsFromFfprobeJson({
				format: { duration: '18.04' },
				streams: [{ codec_type: 'video', duration: '18.0' }]
			}),
			18.04
		)
	})

	it('falls back to r_frame_rate when avg_frame_rate is 0/0', () => {
		assert.equal(
			pickDurationSecondsFromFfprobeJson({
				format: { duration: '12.000000' },
				streams: [
					{
						codec_type: 'video',
						duration: '12.000000',
						nb_frames: '450',
						avg_frame_rate: '0/0',
						r_frame_rate: '25/1'
					}
				]
			}),
			18
		)
	})

	it('ignores frame-derived duration from non-video streams', () => {
		assert.equal(
			pickDurationSecondsFromFfprobeJson({
				format: { duration: '12.000000' },
				streams: [
					{
						codec_type: 'video',
						duration: '12.000000',
						nb_frames: '300',
						avg_frame_rate: '25/1'
					},
					{
						codec_type: 'audio',
						duration: '12.000000',
						// Packet count + bogus rate must not inflate past the video candidate (12s).
						nb_frames: '441000',
						avg_frame_rate: '1/1'
					}
				]
			}),
			12
		)
	})
})

describe('isFfprobeAvailable', () => {
	it('reports whether ffprobe is on PATH', async () => {
		const { isFfprobeAvailable, resetFfprobeAvailabilityCacheForTests } = await import('./media.js')
		resetFfprobeAvailabilityCacheForTests()
		const available = await isFfprobeAvailable()
		assert.equal(typeof available, 'boolean')
		// CI / Docker / this VM ship ffmpeg; local slim checkouts may not.
		if (available) {
			assert.equal(await isFfprobeAvailable(), true)
		}
	})
})

describe('rundown clips watchfolder override', () => {
	it('uses the stored ingest-relative override instead of the broadcast date folder', async () => {
		const restoreSettings = clearSettingsIngestMediaRoot()
		const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 're-ingest-override-'))
		const rundownId = `test-rundown-override-${Date.now()}`
		const overridePath = '26_PROJEKTY/999_other_show/0101'
		fs.mkdirSync(path.join(ingestRoot, overridePath), { recursive: true })
		fs.writeFileSync(path.join(ingestRoot, overridePath, 'special.mp4'), 'x')
		db.prepare(`INSERT INTO rundowns (id, playlistId, document) VALUES (?, NULL, json(?))`).run(
			rundownId,
			JSON.stringify({
				name: 'T',
				sync: false,
				isTemplate: false,
				expectedStartTime: new Date(2025, 10, 30, 18, 30).getTime(),
				mediaFolderPath: overridePath
			})
		)
		const previousRoot = process.env.INGEST_MEDIA_ROOT
		process.env.INGEST_MEDIA_ROOT = ingestRoot
		try {
			const listing = await listRundownMedia(rundownId, 'clips')
			assert.equal(listing.folderPath, overridePath)
			assert.deepEqual(listing.files.map((f) => f.path), [`${overridePath}/special.mp4`])
		} finally {
			if (previousRoot === undefined) delete process.env.INGEST_MEDIA_ROOT
			else process.env.INGEST_MEDIA_ROOT = previousRoot
			db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(rundownId)
			fs.rmSync(ingestRoot, { recursive: true, force: true })
			restoreSettings()
		}
	})
})
