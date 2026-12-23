import { useForm, useStore } from '@tanstack/react-form'
import { Button, ButtonGroup, Col, Form, Modal, Row, Spinner } from 'react-bootstrap'
import type {
	Piece,
	PayloadManifest,
	PayloadValue,
	TypeManifest
} from '~backend/background/interfaces'
import { ManifestFieldType, TypeManifestEntity } from '~backend/background/interfaces'
import { FieldInfo } from '../form'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useAppDispatch, useAppSelector, useAppStore } from '~/store/app'
import { removePiece, updatePiece } from '~/store/pieces'
import { updatePart } from '~/store/parts'
import { useToasts } from '../toasts/useToasts'
import { MediaPickerField } from './mediaPickerField'
import { GfxPreview } from './gfxPreview'
import { ClipPreview } from './clipPreview'
import { ScriptReadingCounter } from './scriptReadingCounter'
import { ClockDurationInput } from './clockDurationInput'
import { resolveSourceEnabled } from '~/util/sourcePayload'
import {
	DEFAULT_WIPE_DURATION_SECONDS,
	DEFAULT_WIPE_CUT_POINT_MS,
	formatSecondsClock,
	formatSecondsPrecise,
	pieceInheritsPartDuration,
	resolveWipeCutPointMs
} from '~/util/pieceDuration'
import {
	isBypassClipField,
	isBypassField,
	isClipPreviewPathField,
	isHeadlineField,
	isPrimaryClipField,
	isPrimaryContentField,
	isSourceField,
	resolveClipPreviewPath,
	resolvePieceName,
	previewPayloadSnapshotKey
} from '~/util/pieceName'
import { overrideVolumeFor } from '~backend/background/pieceVolumeDefaults'
import { omitUntouchedVolume } from '~/util/untouchedVolume'
import {
	fetchNewsTranscriptConfigured,
	fetchWhisperUrl,
	newsTranscript,
	transcribeMedia,
	type NewsTranscriptResponse
} from '~/lib/mediaApi'
import {
	nextNewsTranscriptStep,
	parseSavedNewsTranscript,
	savedNewsTranscriptState,
	type SavedNewsTranscript
} from '~/util/newsTranscript'
import { resolvePartAutoName } from '~/util/partAutoName'
import {
	clampToFieldMaxLength,
	findPayloadMaxLengthViolation,
	isWithinFieldMaxLength,
	resolveFieldMaxLength
} from '~/util/payloadMaxLength'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PieceFormApi = any

function categorizePayloadFields(manifest: TypeManifest | undefined) {
	const clip: PayloadManifest[] = []
	const headline: PayloadManifest[] = []
	const content: PayloadManifest[] = []
	const bypass: PayloadManifest[] = []
	const source: PayloadManifest[] = []
	const other: PayloadManifest[] = []

	for (const field of manifest?.payload ?? []) {
		if (field.id === 'sourceDuration') {
			continue
		}
		// Dedicated wipe timing control binds `payload.cutPoint` next to On air.
		if (field.id === 'cutPoint') {
			continue
		}
		if (field.id === 'source' && manifest?.payload?.some((f) => f.id === 'sourceEnabled')) {
			continue
		}
		if (isPrimaryClipField(field)) {
			clip.push(field)
		} else if (isHeadlineField(field)) {
			headline.push(field)
		} else if (isBypassField(field) || isBypassClipField(field, manifest)) {
			bypass.push(field)
		} else if (isSourceField(field)) {
			source.push(field)
		} else if (isPrimaryContentField(field)) {
			content.push(field)
		} else {
			other.push(field)
		}
	}

	return { clip, headline, content, bypass, source, other }
}

/**
 * "Transcribe" button for clip fields — posts the picked clip to the backend
 * Whisper proxy and appends the transcript to the parent part's script.
 * Rendered only when a Whisper server is configured (Settings → Connection).
 */
function TranscribeClipButton({ path, piece }: { path: string; piece: Piece }) {
	const dispatch = useAppDispatch()
	const toasts = useToasts()
	const part = useAppSelector((state) => state.parts.parts?.find((p) => p.id === piece.partId))
	// The transcribe call can take ~60s — the write must use the latest part, not
	// the render snapshot, or it would stomp concurrent edits.
	const partRef = useRef(part)
	partRef.current = part
	const [whisperConfigured, setWhisperConfigured] = useState(false)
	const [transcribing, setTranscribing] = useState(false)

	useEffect(() => {
		let cancelled = false
		fetchWhisperUrl()
			.then((url) => {
				if (!cancelled) {
					setWhisperConfigured(Boolean(url))
				}
			})
			.catch(() => {
				if (!cancelled) {
					setWhisperConfigured(false)
				}
			})
		return () => {
			cancelled = true
		}
	}, [])

	if (!whisperConfigured || !path.trim()) {
		return null
	}

	const transcribe = async () => {
		setTranscribing(true)
		try {
			const { text } = await transcribeMedia(path.trim())
			const transcript = text.trim()
			if (!transcript) {
				toasts.show({
					headerContent: 'Transcribe clip',
					bodyContent: 'Whisper returned an empty transcript'
				})
				return
			}
			if (!partRef.current) {
				// Part unreachable from this form — hand the text to the operator instead.
				try {
					await navigator.clipboard.writeText(transcript)
					toasts.show({
						headerContent: 'Transcribe clip',
						bodyContent: 'Story not found — transcript copied to clipboard'
					})
				} catch {
					// clipboard may be unavailable (permissions, non-secure context)
					toasts.show({
						headerContent: 'Transcribe clip',
						bodyContent: `Story not found — transcript: ${transcript}`
					})
				}
				return
			}
			const latestPart = partRef.current
			await dispatch(
				updatePart({
					part: {
						...latestPart,
						script: latestPart.script?.trim()
							? `${latestPart.script.trimEnd()}\n\n${transcript}`
							: transcript
					}
				})
			).unwrap()
			toasts.show({
				headerContent: 'Transcribe clip',
				bodyContent: 'Transcript appended to the story script'
			})
		} catch (e) {
			console.error(e)
			toasts.show({
				headerContent: 'Transcribe clip',
				bodyContent: e instanceof Error ? e.message : 'Transcription failed'
			})
		} finally {
			setTranscribing(false)
		}
	}

	return (
		<Button
			type="button"
			variant="outline-secondary"
			size="sm"
			className="mt-1"
			disabled={transcribing}
			onClick={() => void transcribe()}
		>
			{transcribing ? (
				<>
					<Spinner animation="border" size="sm" className="me-1" />
					Transcribing…
				</>
			) : (
				'Transcribe'
			)}
		</Button>
	)
}

const NEWS_TRANSCRIPT_POLL_MS = 3000
/** ~20 min of polling: the Mac may wait for 5 min idle while a DaVinci project is open. */
const NEWS_TRANSCRIPT_MAX_POLLS = 400

/**
 * Clip transcript from the AI Reels service on the Mac Studio. Picking a clip asks the Mac to
 * transcribe it; the panel polls while the form is open. "Insert into script" saves the word
 * timings on the clip (`payload.transcript`) and appends the text to the story script.
 * Rendered only when NEWS_TRANSCRIPT_URL is set on the backend.
 */
function NewsTranscriptPanel({
	path,
	piece,
	fieldId
}: {
	path: string
	piece: Piece
	/** Payload key of this clip field; insert only for the clip saved there. */
	fieldId: string
}) {
	const dispatch = useAppDispatch()
	const toasts = useToasts()
	const storePiece = useAppSelector((state) => state.pieces.pieces.find((p) => p.id === piece.id))
	const part = useAppSelector((state) => state.parts.parts?.find((p) => p.id === piece.partId))
	// The transcript can arrive minutes later — writes must use the latest piece/part, not the
	// render snapshot, or they would stomp concurrent edits.
	const latestRef = useRef({ piece: storePiece ?? piece, part })
	latestRef.current = { piece: storePiece ?? piece, part }
	const [configured, setConfigured] = useState(false)
	const [result, setResult] = useState<NewsTranscriptResponse | null>(null)
	// Bumped to poll again, e.g. when the clip was re-cut after its transcript was shown.
	const [pollKey, setPollKey] = useState(0)
	const store = useAppStore()
	const [saving, setSaving] = useState(false)
	const clipPath = path.trim()

	useEffect(() => {
		let cancelled = false
		fetchNewsTranscriptConfigured()
			.then((value) => !cancelled && setConfigured(value))
			.catch(() => !cancelled && setConfigured(false))
		return () => {
			cancelled = true
		}
	}, [])

	useEffect(() => {
		if (!configured || !clipPath) {
			return
		}
		let cancelled = false
		let timer: ReturnType<typeof setTimeout> | undefined
		setResult(null)
		const poll = async (attempt: number) => {
			try {
				let response = await newsTranscript(clipPath, 'GET')
				if (!cancelled && nextNewsTranscriptStep(response.httpStatus, response.status) === 'post') {
					response = await newsTranscript(clipPath, 'POST')
				}
				if (cancelled) return
				setResult(response)
				if (
					nextNewsTranscriptStep(response.httpStatus, response.status) !== 'stop' &&
					attempt < NEWS_TRANSCRIPT_MAX_POLLS
				) {
					timer = setTimeout(() => void poll(attempt + 1), NEWS_TRANSCRIPT_POLL_MS)
				}
			} catch {
				if (!cancelled) {
					setResult({ httpStatus: 0, status: 'error', error: 'Transcript service unreachable' })
				}
			}
		}
		// Debounce typed paths: only a path that sits still is sent to the Mac.
		timer = setTimeout(() => void poll(0), 800)
		return () => {
			cancelled = true
			clearTimeout(timer)
		}
	}, [configured, clipPath, pollKey])

	if (!configured || !clipPath) {
		return null
	}

	const done = result?.status === 'done' ? result : undefined
	// Timings are written straight to the stored piece: only for the clip it has saved, not an unsaved pick.
	const committedPath = latestRef.current.piece.payload?.[fieldId]
	const clipCommitted = typeof committedPath === 'string' && committedPath.trim() === clipPath
	const savedState = savedNewsTranscriptState(
		parseSavedNewsTranscript(latestRef.current.piece.payload?.transcript),
		clipPath,
		done
	)

	const insert = async () => {
		if (!done || !clipCommitted) return
		setSaving(true)
		try {
			// The shown result may predate a same-name re-cut: confirm it is still the file on the NAS.
			const fresh = await newsTranscript(clipPath, 'GET')
			if (fresh.status !== 'done' || fresh.size !== done.size || fresh.mtime !== done.mtime) {
				setPollKey((k) => k + 1)
				throw new Error('The clip changed since it was transcribed — fetching a new transcript')
			}
			// Another editor may have saved a different clip on this piece during that request.
			const storedPiece = store.getState().pieces.pieces.find((p) => p.id === piece.id)
			const stored = storedPiece?.payload?.[fieldId]
			// Same story too: timings and the script append must land on the same story.
			if (storedPiece?.partId !== piece.partId || typeof stored !== 'string' || stored.trim() !== clipPath) {
				throw new Error('The clip on this piece changed — transcript not inserted')
			}
			// The story may have been locked on air during that request: write nothing then.
			if (store.getState().playout.byRundownId[piece.rundownId]?.lockedPartIds.includes(piece.partId)) {
				throw new Error('The story is locked on air — transcript not inserted')
			}
			// Same file version as shown: the fresh read may already carry a translation the shown one lacked.
			const translation = fresh.translation ?? done.translation
			const transcript: SavedNewsTranscript = {
				path: clipPath,
				field: fieldId,
				size: done.size ?? 0,
				mtime: done.mtime ?? 0,
				language: done.language ?? '',
				text: (done.text ?? '').trim(),
				lines: done.lines ?? [],
				words: done.words ?? [],
				...(translation ? { translation } : {})
			}
			// A server without translation must not wipe the one saved for this same file version.
			const previous = parseSavedNewsTranscript(storedPiece.payload?.transcript)
			if (!transcript.translation && previous?.translation && savedNewsTranscriptState(previous, clipPath, transcript) === 'current') {
				transcript.translation = previous.translation
			}
			const { id, playlistId, rundownId, segmentId, partId } = latestRef.current.piece
			// Transcript-only patch: absent keys stay as stored and the payload is deep-merged, so
			// nothing else on the piece can be overwritten by this snapshot.
			// The socket ack resolves with an error value on failure — only a returned entity is a commit.
			const savedPiece = await dispatch(
				updatePiece({
					piece: {
						id,
						playlistId,
						rundownId,
						segmentId,
						partId,
						payload: { transcript: JSON.stringify(transcript) }
					} as unknown as Piece // partial patch: the backend merges only supplied keys
				})
			).unwrap()
			if (savedPiece?.id !== id) throw new Error('Saving the word timings on the clip failed')
			const text = (done.text ?? '').trim()
			const latestPart = latestRef.current.part
			// The story may have been locked on air while the clip write was in flight.
			const locked = Boolean(
				store.getState().playout.byRundownId[rundownId]?.lockedPartIds.includes(partId)
			)
			// Retry-safe: a repeat click (or a retry after a failed script write) never adds a second copy.
			const appendText = Boolean(
				latestPart && text && !locked && !latestPart.script?.includes(text)
			)
			if (latestPart && appendText) {
				const savedPart = await dispatch(
					updatePart({
						part: {
							...latestPart,
							script: latestPart.script?.trim() ? `${latestPart.script.trimEnd()}\n\n${text}` : text
						}
					})
				).unwrap()
				if (savedPart?.id !== latestPart.id) throw new Error('Adding the text to the story script failed')
			}
			toasts.show({
				headerContent: 'Clip transcript',
				bodyContent:
					appendText
						? 'Word timings saved on the clip and text added to the story script'
						: locked
							? 'Word timings saved on the clip; the story is locked on air, so the text was not added'
							: 'Word timings saved on the clip'
			})
		} catch (e) {
			console.error(e)
			toasts.show({
				headerContent: 'Clip transcript',
				bodyContent: e instanceof Error ? e.message : 'Saving the transcript failed'
			})
		} finally {
			setSaving(false)
		}
	}

	let status: string
	if (!result) {
		status = 'Checking transcript…'
	} else if (done) {
		status = `Transcript ready (${done.language || '?'}, ${done.words?.length ?? 0} words)`
	} else if (result.status === 'queued') {
		status = `Transcript queued on the Mac Studio${result.position ? ` (position ${result.position})` : ''}…`
	} else if (result.status === 'running' || result.httpStatus === 202) {
		status = 'Transcribing on the Mac Studio…'
	} else {
		status = result.error || result.detail || 'Transcript unavailable'
	}

	return (
		<div className="small mt-1">
			<span className="text-muted">
				{status}
				{savedState === 'current' && ' · saved on clip'}
			</span>
			{savedState === 'stale' && (
				<div className="text-warning">Saved transcript is out of date: the clip changed.</div>
			)}
			{done && (
				<div>
					<Button
						type="button"
						variant="outline-secondary"
						size="sm"
						className="mt-1"
						disabled={saving || !clipCommitted}
						onClick={() => void insert()}
					>
						{saving ? <Spinner animation="border" size="sm" /> : 'Insert into script'}
					</Button>
					{!clipCommitted && (
						<div className="text-muted">Save the clip selection first.</div>
					)}
				</div>
			)}
		</div>
	)
}

function PayloadField({
	form,
	fieldInfo,
	piece,
	durationFromMediaRef
}: {
	form: PieceFormApi
	fieldInfo: PayloadManifest
	piece: Piece
	durationFromMediaRef: React.MutableRefObject<'none' | 'set' | 'clear'>
}) {
	const pieceManifest = useAppSelector((state) =>
		state.typeManifests.manifests?.find(
			(m) => m.entityType === TypeManifestEntity.Piece && m.id === piece.pieceType
		)
	)
	const siteOverrides = useAppSelector((state) => state.settings.settings?.pieceVolumeDefaults)
	const siteVolumeDefault = pieceManifest ? overrideVolumeFor(pieceManifest, siteOverrides) : undefined
	const volumeFallback =
		siteVolumeDefault ?? (typeof fieldInfo.default === 'number' ? fieldInfo.default : 1)
	return (
		<form.Field
			key={`payload.${fieldInfo.id}`}
			name={`payload.${fieldInfo.id}`}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			children={(field: any) => {
				// Untouched with nothing stored: the form value is only the manifest seed, so show
				// the effective (site) default; submit omits it (see omitUntouchedVolume).
				const shownVolume =
					piece.payload?.volume === undefined && !field.state.meta.isDirty
						? volumeFallback
						: field.state.value
				return (
				<>
					<Form.Group className="mb-3">
						<Form.Label htmlFor={field.name}>{fieldInfo.label}:</Form.Label>

						{fieldInfo.type === ManifestFieldType.String &&
							fieldInfo.options &&
							fieldInfo.options.length > 0 && (
								<div>
									<ButtonGroup role="radiogroup" aria-label={fieldInfo.label}>
										{fieldInfo.options.map((option) => {
											const optionAllowed = isWithinFieldMaxLength(fieldInfo, option)
											return (
												<Button
													key={option}
													type="button"
													role="radio"
													aria-checked={(field.state.value || '') === option}
													variant={
														(field.state.value || '') === option ? 'primary' : 'outline-secondary'
													}
													disabled={!optionAllowed}
													title={
														optionAllowed
															? undefined
															: `Exceeds max length (${resolveFieldMaxLength(fieldInfo)})`
													}
													onClick={() => {
														if (!isWithinFieldMaxLength(fieldInfo, option)) {
															return
														}
														field.handleChange(option)
													}}
												>
													{option || 'None'}
												</Button>
											)
										})}
									</ButtonGroup>
									{fieldInfo.optionsHelperText && (
										<Form.Text className="text-muted d-block mt-1">
											{fieldInfo.optionsHelperText}
										</Form.Text>
									)}
								</div>
							)}

						{fieldInfo.type === ManifestFieldType.String &&
							(!fieldInfo.options || fieldInfo.options.length === 0) && (
								<>
									<Form.Control
										id={field.name}
										name={field.name}
										type="text"
										// eslint-disable-next-line @typescript-eslint/no-explicit-any
										value={field.state.value as any}
										maxLength={resolveFieldMaxLength(fieldInfo)}
										onBlur={field.handleBlur}
										onChange={(e) =>
											field.handleChange(clampToFieldMaxLength(fieldInfo, e.target.value))
										}
									/>
									{(() => {
										const maxLength = resolveFieldMaxLength(fieldInfo)
										if (maxLength === undefined) {
											return null
										}
										const current =
											typeof field.state.value === 'string'
												? field.state.value.length
												: String(field.state.value ?? '').length
										return (
											<Form.Text className="text-muted d-block">
												{current} / {maxLength}
											</Form.Text>
										)
									})()}
									{(fieldInfo.id === 'text' ||
										fieldInfo.id === 'script' ||
										fieldInfo.id === 'headline') && (
										<ScriptReadingCounter
											rundownId={piece.rundownId}
											text={
												typeof field.state.value === 'string'
													? field.state.value
													: String(field.state.value ?? '')
											}
										/>
									)}
								</>
							)}

						{fieldInfo.type === ManifestFieldType.Number && fieldInfo.id === 'volume' && (
							<>
								<div style={{ maxWidth: '14rem' }}>
									<Form.Range
										id={field.name}
										name={field.name}
										min={0}
										max={1}
										step={0.05}
										value={
											typeof shownVolume === 'number' && Number.isFinite(shownVolume)
												? Math.min(1, Math.max(0, shownVolume))
												: volumeFallback
										}
										onBlur={field.handleBlur}
										onChange={(e) => field.handleChange(Number(e.target.value))}
									/>
								</div>
								<div
									className="d-flex justify-content-between align-items-center gap-2"
									style={{ maxWidth: '22rem' }}
								>
									<Form.Control
										type="number"
										min={0}
										max={1}
										step="any"
										style={{ maxWidth: '6rem' }}
										value={
											shownVolume === undefined || shownVolume === null || shownVolume === ''
												? ''
												: Number(shownVolume)
										}
										onBlur={field.handleBlur}
										onChange={(e) => {
											const val = e.target.value
											if (val === '') {
												field.handleChange(undefined)
												return
											}
											const parsed = Number(val)
											if (!Number.isFinite(parsed)) {
												field.handleChange(undefined)
												return
											}
											field.handleChange(Math.min(1, Math.max(0, parsed)))
										}}
									/>
									<Form.Text className="text-muted mb-0">
										Caspar mixer volume (0 = mute, 1 = full)
									</Form.Text>
								</div>
							</>
						)}

						{fieldInfo.type === ManifestFieldType.Number && fieldInfo.id !== 'volume' && (
							<Form.Control
								id={field.name}
								name={field.name}
								type="number"
								value={
									field.state.value === undefined ||
									field.state.value === null ||
									field.state.value === ''
										? ''
										: Number(field.state.value)
								}
								onBlur={field.handleBlur}
								onChange={(e) => {
									const val = e.target.value
									field.handleChange(val === '' ? undefined : Number(val))
								}}
							/>
						)}

						{fieldInfo.type === ManifestFieldType.Boolean && (
							<Form.Switch
								id={field.name}
								name={field.name}
								type="text"
								checked={Boolean(field.state.value)}
								onBlur={field.handleBlur}
								onChange={(e) => field.handleChange(e.target.checked)}
							/>
						)}

						{fieldInfo.type === ManifestFieldType.MediaPick && (
							<>
								<MediaPickerField
									name={field.name}
									rundownId={piece.rundownId}
									subdir={fieldInfo.subdir ?? 'clips'}
									value={field.state.value as string | undefined}
									onBlur={field.handleBlur}
									onChange={(value) => field.handleChange(value)}
									onDurationClear={() => {
										if (fieldInfo.id !== 'fileName' && fieldInfo.id !== 'iluFile') {
											return
										}
										// null survives JSON/IPC; undefined is dropped and the old duration returns.
										form.setFieldValue('duration', null)
										form.setFieldValue('payload.sourceDuration', null)
										durationFromMediaRef.current = 'clear'
									}}
									onDurationProbe={(durationSeconds) => {
										if (
											typeof durationSeconds !== 'number' ||
											!Number.isFinite(durationSeconds) ||
											durationSeconds <= 0
										) {
											return
										}
										if (fieldInfo.id !== 'fileName' && fieldInfo.id !== 'iluFile') {
											return
										}
										// Refresh the source fact without changing editorial On air.
										form.setFieldValue('payload.sourceDuration', Math.round(durationSeconds * 1000))
									}}
									onDurationSeconds={(durationSeconds) => {
										if (
											typeof durationSeconds !== 'number' ||
											!Number.isFinite(durationSeconds) ||
											durationSeconds <= 0
										) {
											return
										}
										if (fieldInfo.id !== 'fileName' && fieldInfo.id !== 'iluFile') {
											return
										}
										// Seed an empty On air value, but preserve an operator override.
										const currentDuration = form.state.values.duration
										if (
											typeof currentDuration !== 'number' ||
											!Number.isFinite(currentDuration) ||
											currentDuration <= 0
										) {
											form.setFieldValue('duration', durationSeconds)
										}
										form.setFieldValue('payload.sourceDuration', Math.round(durationSeconds * 1000))
										durationFromMediaRef.current = 'set'
									}}
								/>
								{isClipPreviewPathField({ ...fieldInfo, subdir: fieldInfo.subdir ?? 'clips' }) && (
									<>
										<TranscribeClipButton
											path={typeof field.state.value === 'string' ? field.state.value : ''}
											piece={piece}
										/>
										<NewsTranscriptPanel
											path={typeof field.state.value === 'string' ? field.state.value : ''}
											piece={piece}
											fieldId={fieldInfo.id}
										/>
									</>
								)}
							</>
						)}
					</Form.Group>
					<FieldInfo field={field} />
				</>
				)
			}}
		/>
	)
}

function SourceToggleField({
	form,
	fieldInfo
}: {
	form: PieceFormApi
	fieldInfo: PayloadManifest
}) {
	return (
		<form.Field
			key={`payload.${fieldInfo.id}`}
			name={`payload.${fieldInfo.id}`}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			children={(enabledField: any) => (
				<form.Field
					name="payload.source"
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					children={(sourceField: any) => {
						const sourceText =
							typeof sourceField.state.value === 'string' ? sourceField.state.value : ''
						const enabled = resolveSourceEnabled(enabledField.state.value, sourceText)
						const showEmptyWarning = enabled && !sourceText.trim()

						return (
							<>
								<Form.Group className="mb-3">
									<Form.Label htmlFor={enabledField.name}>{fieldInfo.label}:</Form.Label>
									<Form.Switch
										name={enabledField.name}
										id={enabledField.name}
										checked={enabled}
										onBlur={enabledField.handleBlur}
										onChange={(e) => enabledField.handleChange(e.target.checked)}
									/>
									{enabled && (
										<>
											<Form.Control
												className="mt-2"
												name={sourceField.name}
												type="text"
												placeholder="e.g. TASR, ČTK, Reuters…"
												value={sourceText}
												onBlur={sourceField.handleBlur}
												onChange={(e) => sourceField.handleChange(e.target.value)}
											/>
											{showEmptyWarning ? (
												<Form.Text className="text-warning d-block mt-1">
													Source is on but empty — the on-air pill will be hidden until text is
													entered.
												</Form.Text>
											) : (
												<Form.Text className="text-muted d-block mt-1">
													Shown as a source pill on air.
												</Form.Text>
											)}
										</>
									)}
								</Form.Group>
								<FieldInfo field={enabledField} />
								<FieldInfo field={sourceField} />
							</>
						)
					}}
				/>
			)}
		/>
	)
}

export function PiecePropertiesForm({ piece }: { piece: Piece }) {
	const dispatch = useAppDispatch()
	const store = useAppStore()
	const toasts = useToasts()

	const storedManifest = useAppSelector((state) =>
		state.typeManifests.manifests?.find(
			(p) => p.id === piece.pieceType && p.entityType === TypeManifestEntity.Piece
		)
	)
	const manifest = useMemo(() => {
		if (piece.pieceType !== 'headline' || !storedManifest) return storedManifest
		return {
			...storedManifest,
			previewTemplate: undefined,
			payload: (storedManifest.payload ?? []).filter(
				(field) => !['iluPrerendered', 'sourceEnabled', 'source'].includes(field.id)
			)
		}
	}, [piece.pieceType, storedManifest])
	const parentPart = useAppSelector((state) =>
		state.parts.parts?.find((p) => p.id === piece.partId)
	)
	const durationFromMediaRef = useRef<'none' | 'set' | 'clear'>('none')

	const { clip, headline, content, bypass, source, other } = categorizePayloadFields(manifest)
	/** SRC piece: `source` is the primary editorial field — show it before timing/other. */
	const sourceAtTop = piece.pieceType === 'source'

	// Persisted form defaults stay manifest-only; the site volume override is display-only
	// (see PayloadField), so editing another field never writes a volume the user didn't pick.
	const payloadFieldDefaults: Record<string, string | number | boolean> = {}
	for (const field of manifest?.payload ?? []) {
		if (field.default !== undefined) {
			payloadFieldDefaults[field.id] = field.default
		}
	}

	const form = useForm({
		defaultValues: {
			...piece,
			payload: {
				...payloadFieldDefaults,
				...(piece.payload ?? {}),
				...(piece.pieceType === 'wipe'
					? {
							cutPoint: resolveWipeCutPointMs({
								payload: { ...payloadFieldDefaults, ...(piece.payload ?? {}) }
							})
						}
					: {})
			}
		},
		onSubmit: async (values) => {
			const mergedPayload = omitUntouchedVolume(
				{
					...(piece.payload ?? {}),
					...((values.value.payload ?? {}) as Record<string, PayloadValue>)
				},
				piece.payload,
				Boolean(form.getFieldMeta('payload.volume' as 'payload')?.isDirty)
			) as Record<string, PayloadValue>
			// The transcript panel owns `transcript`; a form Save must never write back the copy it loaded.
			delete mergedPayload.transcript
			if (piece.pieceType === 'wipe') {
				mergedPayload.cutPoint = resolveWipeCutPointMs({ payload: mergedPayload })
			}
			if (piece.pieceType === 'headline') {
				delete mergedPayload.iluPrerendered
				delete mergedPayload.bypass
				delete mergedPayload.sourceEnabled
				delete mergedPayload.source
			}
			const maxLengthViolation = findPayloadMaxLengthViolation(manifest?.payload, mergedPayload)
			if (maxLengthViolation) {
				toasts.show({
					headerContent: 'Saving piece',
					bodyContent: maxLengthViolation
				})
				return
			}
			const derivedName = resolvePieceName(manifest, mergedPayload, piece.name)

			const pieceToSave: Piece = {
				...values.value,
				name: derivedName,
				payload: mergedPayload
			}

			let updatedPiece: Piece
			try {
				updatedPiece = await dispatch(updatePiece({ piece: pieceToSave })).unwrap()
			} catch (e) {
				console.error(e)
				toasts.show({
					headerContent: 'Saving piece',
					bodyContent: 'Encountered an unexpected error'
				})
				return
			}

			const currentPart =
				store.getState().parts.parts.find((p) => p.id === piece.partId) ?? parentPart
			const autoName = resolvePartAutoName(currentPart?.partType, piece.pieceType, mergedPayload)
			const autoNameChanged =
				autoName && piece.payload?.[autoName.fieldId] !== mergedPayload[autoName.fieldId]
			let partForDurationSync = currentPart
			if (autoName && autoNameChanged && currentPart && currentPart.name !== autoName.name) {
				try {
					partForDurationSync = await dispatch(
						updatePart({
							part: {
								id: currentPart.id,
								playlistId: currentPart.playlistId,
								rundownId: currentPart.rundownId,
								segmentId: currentPart.segmentId,
								name: autoName.name
							}
						})
					).unwrap()
				} catch (e) {
					console.error(e)
					toasts.show({
						headerContent: 'Naming story',
						bodyContent: 'Piece saved, but the story name could not be updated'
					})
				}
			}

			const nextDuration = values.value.duration
			const mediaSync = durationFromMediaRef.current
			if (mediaSync === 'set' || mediaSync === 'clear') {
				const partDuration =
					mediaSync === 'clear'
						? null
						: typeof nextDuration === 'number' && Number.isFinite(nextDuration) && nextDuration > 0
							? nextDuration
							: null
				const shouldSyncPart =
					partForDurationSync &&
					(mediaSync === 'clear'
						? partForDurationSync.duration !== undefined && partForDurationSync.duration !== null
						: partDuration !== null && partForDurationSync.duration !== partDuration)
				if (shouldSyncPart && partForDurationSync) {
					try {
						await dispatch(
							updatePart({
								part: {
									id: partForDurationSync.id,
									playlistId: partForDurationSync.playlistId,
									rundownId: partForDurationSync.rundownId,
									segmentId: partForDurationSync.segmentId,
									duration: partDuration
								}
							})
						).unwrap()
					} catch (e) {
						console.error(e)
						toasts.show({
							headerContent: 'Updating part duration',
							bodyContent: 'Piece saved, but part duration could not be synchronized'
						})
						form.reset(updatedPiece)
						return
					}
				}
			}

			durationFromMediaRef.current = 'none'
			form.reset(updatedPiece)
		}
	})
	const formStartValue = useStore(form.store, (state) => state.values.start)
	const formStartSeconds =
		typeof formStartValue === 'number' && Number.isFinite(formStartValue) ? formStartValue : 0
	// Remounts the End input so a rejected End (at or before Start) snaps back to the saved value.
	const [endInputKey, setEndInputKey] = useState(0)

	return (
		<div className="piece-properties-form">
			<Form
				onSubmit={(e) => {
					e.preventDefault()
					e.stopPropagation()
					form.handleSubmit()
				}}
			>
				<div className="piece-properties-form__header mb-3">
					<form.Subscribe
						selector={(state) => previewPayloadSnapshotKey(manifest, state.values.payload)}
						children={(snapshotKey) => {
							const payloadRecord = (snapshotKey ? JSON.parse(snapshotKey) : {}) as Record<
								string,
								unknown
							>
							const displayName = resolvePieceName(manifest, payloadRecord, piece.name)
							return (
								<div className="piece-properties-form__title">
									<h2 className="mb-0">{displayName}</h2>
								</div>
							)
						}}
					/>
					<form.Subscribe
						selector={(state) => [state.canSubmit, state.isSubmitting, state.isPristine]}
						children={([canSubmit, isSubmitting, isPristine]) => (
							<div className="properties-form-actions">
								<DeletePieceButton
									rundownId={piece.rundownId}
									segmentId={piece.segmentId}
									partId={piece.partId}
									pieceId={piece.id}
									pieceName={piece.name}
									disabled={isSubmitting}
								/>
								<Button
									type="reset"
									onClick={() => form.reset()}
									variant="secondary"
									disabled={isSubmitting || isPristine}
								>
									Discard
								</Button>
								<Button type="submit" disabled={!canSubmit || isPristine} variant="primary">
									{isSubmitting ? '...' : 'Save'}
								</Button>
							</div>
						)}
					/>
				</div>

				{sourceAtTop
					? source.map((fieldInfo) =>
							fieldInfo.id === 'sourceEnabled' ? (
								<SourceToggleField key={fieldInfo.id} form={form} fieldInfo={fieldInfo} />
							) : (
								<PayloadField
									key={fieldInfo.id}
									form={form}
									fieldInfo={fieldInfo}
									piece={piece}
									durationFromMediaRef={durationFromMediaRef}
								/>
							)
						)
					: null}

				{clip.map((fieldInfo) => (
					<PayloadField
						key={fieldInfo.id}
						form={form}
						fieldInfo={fieldInfo}
						piece={piece}
						durationFromMediaRef={durationFromMediaRef}
					/>
				))}

				{headline.map((fieldInfo) => (
					<PayloadField
						key={fieldInfo.id}
						form={form}
						fieldInfo={fieldInfo}
						piece={piece}
						durationFromMediaRef={durationFromMediaRef}
					/>
				))}

				{content.map((fieldInfo) => (
					<PayloadField
						key={fieldInfo.id}
						form={form}
						fieldInfo={fieldInfo}
						piece={piece}
						durationFromMediaRef={durationFromMediaRef}
					/>
				))}

				<form.Subscribe
					selector={(state) => previewPayloadSnapshotKey(manifest, state.values.payload)}
					children={(snapshotKey) => {
						const payloadRecord = (snapshotKey ? JSON.parse(snapshotKey) : {}) as Record<
							string,
							unknown
						>
						const clipPath = resolveClipPreviewPath(manifest, payloadRecord)
						return (
							<div className="piece-properties-form__previews">
								<GfxPreview piece={piece} manifest={manifest} payload={payloadRecord} />
								<ClipPreview clipPath={clipPath} />
							</div>
						)
					}}
				/>

				<Row className="g-2 mb-3 piece-properties-form__timing">
					<Col xs={6}>
						<form.Field
							name="start"
							children={(field) => (
								<>
									<Form.Group>
										<Form.Label htmlFor={field.name} className="small mb-1">
											Start (mm:ss)
										</Form.Label>
										<ClockDurationInput
											id={field.name}
											name={field.name}
											valueSeconds={field.state.value}
											placeholder="00:00"
											allowZero
											onBlur={field.handleBlur}
											onCommit={(seconds) => field.handleChange(seconds)}
										/>
									</Form.Group>
									<FieldInfo field={field} />
								</>
							)}
						/>
					</Col>
					<Col xs={6}>
						<form.Field
							name="duration"
							children={(field) => {
								const isWipeDefault =
									piece.pieceType === 'wipe' &&
									(field.state.value === undefined ||
										field.state.value === null ||
										field.state.value === 0)
								const isEmpty =
									field.state.value === undefined ||
									field.state.value === null ||
									field.state.value === 0
								const holdUntilTake = isEmpty && pieceInheritsPartDuration(piece.pieceType)
								const wipePlaceholder = formatSecondsClock(DEFAULT_WIPE_DURATION_SECONDS)

								return (
									<>
										<Form.Group>
											<Form.Label htmlFor={field.name} className="small mb-1">
												End (mm:ss)
											</Form.Label>
											{/* End is a timestamp in the part, like Start; stored as duration = End - Start. */}
											<ClockDurationInput
												key={endInputKey}
												id={field.name}
												name={field.name}
												valueSeconds={
													typeof field.state.value === 'number' && field.state.value > 0
														? formStartSeconds + field.state.value
														: null
												}
												placeholder={
													piece.pieceType === 'wipe'
														? wipePlaceholder
														: holdUntilTake
															? 'until Take'
															: 'mm:ss'
												}
												onBlur={field.handleBlur}
												onCommit={(end) => {
													const length =
														end === null ? null : Math.round((end - formStartSeconds) * 100) / 100
													if (length === null || length > 0) {
														field.handleChange(length)
													} else {
														setEndInputKey((k) => k + 1)
													}
												}}
											/>
											{isWipeDefault ? (
												<Form.Text muted className="small">
													Default {wipePlaceholder} (full stinger overlay)
												</Form.Text>
											) : null}
											{holdUntilTake ? (
												<Form.Text muted className="small">
													Empty = stay until Take (not filled from part duration)
												</Form.Text>
											) : null}
										</Form.Group>
										<FieldInfo field={field} />
									</>
								)
							}}
						/>
					</Col>
				</Row>

				{piece.pieceType === 'wipe' ? (
					<form.Field
						name="payload.cutPoint"
						children={(field) => {
							const cutMs = resolveWipeCutPointMs({
								payload: { cutPoint: field.state.value as PayloadValue }
							})
							const cutSeconds = cutMs / 1000
							return (
								<Form.Group className="mb-3">
									<Form.Label htmlFor={field.name} className="small mb-1">
										Cut point (ms)
									</Form.Label>
									<Form.Control
										size="sm"
										style={{ maxWidth: '8rem' }}
										id={field.name}
										name={field.name}
										type="number"
										min={0}
										step={1}
										value={cutMs}
										onBlur={field.handleBlur}
										onChange={(e) => {
											const val = e.target.value
											if (val === '') {
												field.handleChange(DEFAULT_WIPE_CUT_POINT_MS)
												return
											}
											const parsed = Number(val)
											if (!Number.isFinite(parsed) || parsed < 0) {
												return
											}
											field.handleChange(Math.floor(parsed))
										}}
									/>
									<Form.Text muted className="small">
										Content switches under cover at {formatSecondsPrecise(cutSeconds)} (default{' '}
										{DEFAULT_WIPE_CUT_POINT_MS} ms). Blueprints use this for the route hard-cut and
										keepalive — not the On air overlay length.
									</Form.Text>
									<FieldInfo field={field} />
								</Form.Group>
							)
						}}
					/>
				) : null}

				{piece.pieceType === 'headline' ? null : (
					<Row className="g-2 mb-3 piece-properties-form__editorial">
						<Col xs={6}>
							<form.Field
								name="editorChecked"
								children={(field) => (
									<>
										<Form.Group>
											<Form.Check
												type="switch"
												id={field.name}
												label="Checked"
												checked={Boolean(field.state.value)}
												onBlur={field.handleBlur}
												onChange={(e) => field.handleChange(e.target.checked)}
											/>
										</Form.Group>
										<FieldInfo field={field} />
									</>
								)}
							/>
						</Col>
						<Col xs={6}>
							<form.Field
								name="skip"
								children={(field) => (
									<>
										<Form.Group>
											<Form.Check
												type="switch"
												id={field.name}
												label="Skipped"
												checked={Boolean(field.state.value)}
												onBlur={field.handleBlur}
												onChange={(e) => field.handleChange(e.target.checked)}
											/>
											<Form.Text className="text-muted small">
												Excluded from timing and export
											</Form.Text>
										</Form.Group>
										<FieldInfo field={field} />
									</>
								)}
							/>
						</Col>
					</Row>
				)}

				{((!sourceAtTop && source.length > 0) || bypass.length > 0) && (
					<div className="piece-properties-form__source-bypass mb-2">
						{!sourceAtTop
							? source.map((fieldInfo) =>
									fieldInfo.id === 'sourceEnabled' ? (
										<SourceToggleField key={fieldInfo.id} form={form} fieldInfo={fieldInfo} />
									) : (
										<PayloadField
											key={fieldInfo.id}
											form={form}
											fieldInfo={fieldInfo}
											piece={piece}
											durationFromMediaRef={durationFromMediaRef}
										/>
									)
								)
							: null}
						{bypass.map((fieldInfo) => (
							<PayloadField
								key={fieldInfo.id}
								form={form}
								fieldInfo={fieldInfo}
								piece={piece}
								durationFromMediaRef={durationFromMediaRef}
							/>
						))}
					</div>
				)}

				{other.map((fieldInfo) => (
					<PayloadField
						key={fieldInfo.id}
						form={form}
						fieldInfo={fieldInfo}
						piece={piece}
						durationFromMediaRef={durationFromMediaRef}
					/>
				))}

				{!manifest && (
					<Form.Group className="mb-3">
						<Form.Text>Piece type not found</Form.Text>
					</Form.Group>
				)}
			</Form>
		</div>
	)
}

function DeletePieceButton({
	rundownId,
	segmentId,
	partId,
	pieceId,
	pieceName,
	disabled
}: {
	rundownId: string
	segmentId: string
	partId: string
	pieceId: string
	pieceName: string
	disabled: boolean
}) {
	const navigate = useNavigate({
		from: '/rundown/$rundownId/segment/$segmentId/part/$partId/piece/$pieceId'
	})
	const dispatch = useAppDispatch()
	const toasts = useToasts()

	const [showDelete, setShowDelete] = useState(false)
	const handleDeleteClose = () => setShowDelete(false)

	const deleteSegment = (e: React.MouseEvent) => {
		e.preventDefault()
		e.stopPropagation()

		setShowDelete(true)
	}
	const performDeleteSegment = () => {
		navigate({
			to: '/rundown/$rundownId/segment/$segmentId/part/$partId',
			params: { rundownId, segmentId, partId }
		})

		dispatch(removePiece({ id: pieceId })).catch((e) => {
			console.error(e)
			toasts.show({
				headerContent: 'Deleting piece',
				bodyContent: 'Encountered an unexpected error'
			})
		})
	}

	return (
		<>
			<Button onClick={deleteSegment} disabled={disabled} variant="danger">
				Delete
			</Button>

			<Modal show={showDelete} onHide={handleDeleteClose}>
				<Modal.Header closeButton>
					<Modal.Title>Delete piece</Modal.Title>
				</Modal.Header>
				<Modal.Body>Are you sure you want to delete "{pieceName}"?</Modal.Body>
				<Modal.Footer>
					<Button variant="secondary" onClick={handleDeleteClose}>
						Cancel
					</Button>
					<Button variant="danger" onClick={performDeleteSegment}>
						Delete
					</Button>
				</Modal.Footer>
			</Modal>
		</>
	)
}
