import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Form, InputGroup } from 'react-bootstrap'
import { fetchMediaDurationSeconds, fetchRundownMedia } from '~/lib/mediaApi'
import type { MediaFileEntry } from '~backend/background/interfaces'
import {
	findNearDuplicateMediaNames,
	formatSecondsClock,
	roundDurationSecondsForDisplay
} from '~/util/pieceDuration'

const MEDIA_POLL_MS = 10_000

function formatMediaOptionLabel(file: MediaFileEntry): string {
	const readiness = file.readiness ?? 'unknown'
	let statusText = 'not yet confirmed'
	if (readiness === 'confirmed') {
		statusText = 'confirmed'
	} else if (readiness === 'not-confirmed') {
		const reason = file.reason?.trim()
		statusText = reason ? `not confirmed: ${reason}` : 'not confirmed'
	}
	const blackWarning = file.lastFrameBlack ? ' ⚠ ends on black frame' : ''
	if (file.durationSeconds) {
		return `${file.name} (${formatSecondsClock(roundDurationSecondsForDisplay(file.durationSeconds))}) (${statusText})${blackWarning}`
	}
	return `${file.name} (${statusText})${blackWarning}`
}

export function MediaPickerField({
	rundownId,
	subdir = 'clips',
	value,
	onChange,
	onBlur,
	name,
	onDurationSeconds,
	onDurationClear,
	onDurationProbe
}: {
	rundownId: string
	subdir?: string
	value: string | undefined
	onChange: (value: string) => void
	onBlur: () => void
	name: string
	/** Fired when a clip is selected and ffprobe reports a duration (seconds). */
	onDurationSeconds?: (durationSeconds: number | undefined) => void
	/** Fired when the media path is cleared or replaced before a new probe completes. */
	onDurationClear?: () => void
	/** Fired once on mount with a fresh probe of an already-set path. */
	onDurationProbe?: (durationSeconds: number) => void
}) {
	const [files, setFiles] = useState<MediaFileEntry[]>([])
	const [folderExists, setFolderExists] = useState(true)
	const [initialLoading, setInitialLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [probing, setProbing] = useState(false)
	const requestIdRef = useRef(0)
	/** Bumped per rundownId/subdir effect — an old scope must not clear the new one's loading. */
	const scopeRef = useRef(0)
	const durationRequestIdRef = useRef(0)
	const datalistId = useId()

	const applyListing = useCallback((listing: Awaited<ReturnType<typeof fetchRundownMedia>>) => {
		setFiles(listing.files)
		setFolderExists(listing.folderExists)
	}, [])

	const loadMedia = useCallback(
		async (options?: { showInitialLoading?: boolean }) => {
			const requestId = ++requestIdRef.current
			const scope = scopeRef.current
			const showInitialLoading = options?.showInitialLoading ?? false

			if (showInitialLoading) {
				setInitialLoading(true)
			}
			setError(null)

			try {
				const listing = await fetchRundownMedia(rundownId, subdir)
				if (requestId !== requestIdRef.current) {
					return
				}

				applyListing(listing)
			} catch (e) {
				if (requestId !== requestIdRef.current) {
					return
				}

				setError((e as Error).message)
				setFiles([])
			} finally {
				// Gated on scope, not requestId: a slow first listing superseded by a poll in the
				// same scope must still unlock the picker.
				if (showInitialLoading && scope === scopeRef.current) {
					setInitialLoading(false)
				}
			}
		},
		[applyListing, rundownId, subdir]
	)

	useEffect(() => {
		scopeRef.current += 1
		void loadMedia({ showInitialLoading: true })
		const interval = window.setInterval(() => {
			void loadMedia()
		}, MEDIA_POLL_MS)

		return () => {
			requestIdRef.current += 1
			window.clearInterval(interval)
		}
	}, [loadMedia])

	// Saved pieces open with a path already set — probe once on mount so a
	// missing or stale source length gets a fresh fact. Never writes on-air
	// duration (that stays with `onDurationSeconds` from explicit picks/blurs).
	const didMountProbeRef = useRef(false)
	useEffect(() => {
		if (didMountProbeRef.current || !onDurationProbe) return
		didMountProbeRef.current = true
		const mediaPath = value?.trim()
		if (!mediaPath) return
		const requestId = ++durationRequestIdRef.current
		void (async () => {
			setProbing(true)
			try {
				const seconds = await fetchMediaDurationSeconds(mediaPath)
				if (requestId !== durationRequestIdRef.current) return
				if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
					onDurationProbe(seconds)
				}
			} catch {
				/* keep the stored source length */
			} finally {
				if (requestId === durationRequestIdRef.current) setProbing(false)
			}
		})()
	}, [value, onDurationProbe])

	const emitDurationForPath = useCallback(
		async (mediaPath: string, _knownSeconds?: number, forceProbe = false) => {
			if (!onDurationSeconds && !onDurationClear) {
				return
			}
			const requestId = ++durationRequestIdRef.current
			if (!mediaPath.trim()) {
				setProbing(false)
				onDurationClear?.()
				return
			}

			// Always re-run ffprobe on explicit picks so Source length updates visibly
			// (listing cache can be stale after a file replace).
			if (
				!forceProbe &&
				typeof _knownSeconds === 'number' &&
				Number.isFinite(_knownSeconds) &&
				_knownSeconds > 0
			) {
				// Kept for blur-without-change paths that only need a soft fill.
			}

			setProbing(true)
			try {
				const seconds = await fetchMediaDurationSeconds(mediaPath.trim())
				if (requestId !== durationRequestIdRef.current) {
					return
				}
				if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
					onDurationSeconds?.(seconds)
				} else {
					onDurationClear?.()
				}
			} catch {
				if (requestId !== durationRequestIdRef.current) {
					return
				}
				onDurationClear?.()
			} finally {
				if (requestId === durationRequestIdRef.current) {
					setProbing(false)
				}
			}
		},
		[onDurationClear, onDurationSeconds]
	)

	const handlePathChange = useCallback(
		(nextPath: string, knownSeconds?: number, probeNow = false) => {
			durationRequestIdRef.current += 1
			setProbing(false)
			onDurationClear?.()
			onChange(nextPath)
			if (probeNow) {
				void emitDurationForPath(nextPath, knownSeconds, true)
			} else if (typeof knownSeconds === 'number') {
				void emitDurationForPath(nextPath, knownSeconds, false)
			}
		},
		[emitDurationForPath, onChange, onDurationClear]
	)

	const nearDuplicates =
		value && value.trim()
			? findNearDuplicateMediaNames(
					value.trim(),
					files.map((f) => f.path)
				)
			: []

	return (
		<>
			<InputGroup>
				<Form.Control
					name={name}
					list={datalistId}
					value={value ?? ''}
					placeholder={`e.g. ${subdir}/clip.mp4`}
					disabled={initialLoading}
					onBlur={() => {
						onBlur()
						void emitDurationForPath(value ?? '', undefined, true)
					}}
					onChange={(e) => handlePathChange(e.target.value.trimStart())}
					autoComplete="off"
				/>
				<Button
					type="button"
					variant="outline-secondary"
					onClick={() => void loadMedia({ showInitialLoading: true })}
					disabled={initialLoading}
				>
					Refresh
				</Button>
			</InputGroup>
			<datalist id={datalistId}>
				{files.map((file) => (
					<option key={file.path} value={file.path} label={formatMediaOptionLabel(file)}>
						{formatMediaOptionLabel(file)}
					</option>
				))}
			</datalist>
			{files.length > 0 && (
				<Form.Select
					className="mt-2"
					aria-label="Pick a scanned clip"
					value={files.some((f) => f.path === value) ? (value ?? '') : ''}
					onBlur={onBlur}
					onChange={(e) => {
						const selected = files.find((f) => f.path === e.target.value)
						handlePathChange(e.target.value, selected?.durationSeconds, true)
					}}
				>
					<option value="">— Or pick from scanned folder —</option>
					{files.map((file) => (
						<option key={file.path} value={file.path}>
							{formatMediaOptionLabel(file)}
						</option>
					))}
				</Form.Select>
			)}
			{onDurationSeconds && probing ? (
				<Form.Text className="d-block mt-1 text-muted">Measuring clip duration…</Form.Text>
			) : null}
			{files.find((f) => f.path === value)?.lastFrameBlack ? (
				<Form.Text className="text-warning d-block mt-1">
					This clip's last frame is black. Sofie holds one frame early, but a longer black tail will still show on air — check the export.
				</Form.Text>
			) : null}
			{nearDuplicates.length > 0 ? (
				<Form.Text className="text-warning d-block mt-1">
					Near-duplicate filename(s) in this folder — confirm the on-air pick:{' '}
					{nearDuplicates.map((p) => p.split(/[/\\]/).pop()).join(', ')}
				</Form.Text>
			) : null}
			{error && (
				<Form.Text className="text-warning d-block">Could not list media: {error}</Form.Text>
			)}
			{!initialLoading && !error && !folderExists && (
				<Form.Text className="text-muted d-block">
					Scan folder missing — create it in the rundown settings, or type a path above.
				</Form.Text>
			)}
			{!initialLoading && !error && folderExists && files.length === 0 && (
				<Form.Text className="text-muted d-block">
					No scanned files yet — type a path or add files to the scan folder.
				</Form.Text>
			)}
		</>
	)
}
