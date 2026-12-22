import { useRundownScriptCps } from '~/hooks/useRundownScriptCps'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Form, Stack } from 'react-bootstrap'
import type { Part, Piece } from '~backend/background/interfaces'
import { TypeManifestEntity } from '~backend/background/interfaces'
import { useAppDispatch, useAppSelector, useAppStore } from '~/store/app'
import { updatePart } from '~/store/parts'
import { errorMessage } from '~/lib/errorMessage'
import { addNewPiece, updatePiece } from '~/store/pieces'
import { useToasts } from '../toasts/useToasts'
import { ScriptReadingCounter } from './scriptReadingCounter'
import { ScriptPieceFlow } from './scriptPieceFlow'
import { PiecePropertiesForm } from './piecePropertiesForm'
import { ClockDurationInput } from './clockDurationInput'
import { DeletePartButton } from './deletePartButton'
import { filterPieceManifestsForPart, findTypeManifest, toolbarManifests } from '~/util/typeManifest'
import { transcriptCueStartSeconds } from '~/util/newsTranscript'
import { newsTranscript } from '~/lib/mediaApi'
import { usePresenceFocus } from '~/hooks/usePresence'
import { useRundownReadinessContext } from '~/hooks/RundownReadinessContext'
import { useScriptExpand } from '~/hooks/ScriptExpandContext'
import { syncWeatherFromImeteo } from '~/lib/weatherApi'
import { elementByDataId, preserveViewportPosition } from '~/util/stableScroll'

export function PartExpandedPanel({ part, readOnly = false }: { part: Part; readOnly?: boolean }) {
	const dispatch = useAppDispatch()
	const toasts = useToasts()
	const { readiness } = useRundownReadinessContext()
	const { setExpandedPartId } = useScriptExpand()

	usePresenceFocus(part.rundownId, 'part', part.id)

	const livePart = useAppSelector((s) => s.parts.parts.find((p) => p.id === part.id) ?? part)
	// Select the store array by reference; filter/sort in useMemo so useAppSelector
	// does not see a new array every call (that forces an infinite re-render loop).
	const allPieces = useAppSelector((s) => s.pieces.pieces)
	const pieces = useMemo(
		() =>
			allPieces.filter((p) => p.partId === part.id).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)),
		[allPieces, part.id]
	)
	const manifests = useAppSelector((s) => s.typeManifests.manifests)
	const userRole = useAppSelector((s) => s.auth.user?.role)
	const scriptCps = useRundownScriptCps(part.rundownId)

	const [name, setName] = useState(livePart.name)
	const [script, setScript] = useState(livePart.script ?? '')
	const [skip, setSkip] = useState(Boolean(livePart.skip))
	const [editorChecked, setEditorChecked] = useState(Boolean(livePart.editorChecked))
	const [duration, setDuration] = useState<number | null | undefined>(livePart.duration)
	const durationRef = useRef(duration)
	const [expandedPieceId, setExpandedPieceId] = useState<string | null>(null)
	const [saving, setSaving] = useState(false)
	const [weatherSyncing, setWeatherSyncing] = useState(false)

	const hasWeatherPiece = useMemo(
		() => pieces.some((piece) => piece.pieceType === 'weather' && !piece.skip),
		[pieces]
	)

	const commitDuration = (next: number | null | undefined) => {
		durationRef.current = next
		setDuration(next)
	}

	useEffect(() => {
		setName(livePart.name)
		setScript(livePart.script ?? '')
		setSkip(Boolean(livePart.skip))
		setEditorChecked(Boolean(livePart.editorChecked))
		durationRef.current = livePart.duration
		setDuration(livePart.duration)
	}, [livePart, part.id])

	const expandedPiece = useMemo(
		() => pieces.find((p) => p.id === expandedPieceId) ?? null,
		[pieces, expandedPieceId]
	)

	const selectPiece = (pieceId: string | null) => {
		const anchorId = pieceId ?? expandedPieceId
		preserveViewportPosition(anchorId ? elementByDataId('piece-chip', anchorId) : null, () =>
			setExpandedPieceId(pieceId)
		)
	}

	const partManifest = findTypeManifest(manifests, livePart.partType, TypeManifestEntity.Part)
	const addableTypes = filterPieceManifestsForPart(
		manifests,
		livePart.partType,
		toolbarManifests(manifests, TypeManifestEntity.Piece)
	)

	const savePart = async () => {
		if (readOnly) return
		setSaving(true)
		try {
			await dispatch(
				updatePart({
					part: {
						...livePart,
						name,
						script,
						skip,
						editorChecked,
						duration: durationRef.current
					}
				})
			).unwrap()
		} catch (e) {
			console.error(e)
			toasts.show({
				headerContent: 'Saving story',
				bodyContent: 'Encountered an unexpected error'
			})
		} finally {
			setSaving(false)
		}
	}

	const syncWeather = async () => {
		if (readOnly || !hasWeatherPiece) return
		setWeatherSyncing(true)
		try {
			const result = await syncWeatherFromImeteo(livePart.id)
			toasts.show({
				headerContent: 'Weather synced',
				bodyContent: `${result.cities.length} cities from iMeteo (${result.date} / ${result.day})`
			})
		} catch (e) {
			console.error(e)
			toasts.show({
				headerContent: 'Weather sync failed',
				bodyContent: e instanceof Error ? e.message : 'Encountered an unexpected error'
			})
		} finally {
			setWeatherSyncing(false)
		}
	}

	/** New pieces land at the front of the script (offset 0) so zero-delay cues stay compacted. */
	const insertPieceAtFront = async (pieceType: string) => {
		const offset = 0
		const startSeconds = 0
		try {
			const defaultPayload =
				partManifest?.defaultPieces?.find(
					(template) =>
						findTypeManifest(manifests, template.pieceType, TypeManifestEntity.Piece)?.id ===
						pieceType
				)?.payload ?? {}
			const created = await dispatch(
				addNewPiece({
					playlistId: livePart.playlistId,
					rundownId: livePart.rundownId,
					segmentId: livePart.segmentId,
					partId: livePart.id,
					pieceType,
					name: findTypeManifest(manifests, pieceType, TypeManifestEntity.Piece)?.name ?? pieceType,
					payload: { ...defaultPayload, scriptOffset: offset }
				})
			).unwrap()
			await dispatch(
				updatePiece({
					piece: {
						...created,
						start: startSeconds,
						payload: { ...created.payload, scriptOffset: offset }
					}
				})
			).unwrap()
			selectPiece(created.id)
		} catch (e) {
			console.error(e)
			toasts.show({
				headerContent: 'Adding piece',
				bodyContent: errorMessage(e, 'Encountered an unexpected error')
			})
		}
	}

	const placementSeqRef = useRef(new Map<string, number>())
	const store = useAppStore()
	const scriptRef = useRef(script)
	scriptRef.current = script
	const readOnlyRef = useRef(readOnly)
	readOnlyRef.current = readOnly
	const placePieceAtOffset = async (piece: Piece, scriptOffset: number, fixedStart?: number) => {
		// Every placement in this panel (drops and Cue at start/end) supersedes a pending upgrade.
		const seq = (placementSeqRef.current.get(piece.id) ?? 0) + 1
		placementSeqRef.current.set(piece.id, seq)
		// Partial patch onto the stored piece: the backend merges only supplied keys (payload deep-merged).
		const commitStart = (start: number) => {
			const { id, playlistId, rundownId, segmentId, partId } = piece
			return dispatch(
				updatePiece({
					piece: {
						id,
						playlistId,
						rundownId,
						segmentId,
						partId,
						start,
						payload: { scriptOffset }
					} as unknown as Piece
				})
			).unwrap()
		}
		// Commit the move right away with the reading estimate, as before transcripts existed.
		const estimate = fixedStart ?? (scriptCps > 0 ? scriptOffset / scriptCps : 0)
		try {
			// The socket ack resolves with an error value on failure — only a returned piece is a commit.
			const committed = await commitStart(estimate)
			if (committed?.id !== piece.id) return
		} catch (e) {
			console.error(e)
			return
		}
		if (fixedStart !== undefined) return

		// Inside an inserted clip transcript: upgrade to the spoken word's real time once the Mac
		// confirms the transcribed file is still the clip on the NAS (no same-name re-cut).
		const scriptAtDrop = script
		const anchor = transcriptCueStartSeconds(
			scriptAtDrop,
			scriptOffset,
			pieces.filter((p) => p.id !== piece.id)
		)
		if (!anchor || anchor.seconds === estimate) return
		const latest = await newsTranscript(anchor.transcript.path, 'GET').catch(() => undefined)
		if (latest?.status !== 'done' || placementSeqRef.current.get(piece.id) !== seq) return
		// The delayed result has no authority over anything that changed meanwhile: the upgrade
		// applies only if this placement is still the stored one and the script is unchanged.
		const current = store.getState().pieces.pieces.find((p) => p.id === piece.id)
		if (
			!current ||
			current.start !== estimate ||
			current.payload?.scriptOffset !== scriptOffset ||
			scriptRef.current !== scriptAtDrop ||
			// The story may have become locked (on air) while the Mac answered.
			readOnlyRef.current
		) {
			return
		}
		const again = transcriptCueStartSeconds(
			scriptAtDrop,
			scriptOffset,
			store.getState().pieces.pieces.filter((p) => p.partId === piece.partId && p.id !== piece.id)
		)
		if (
			again?.seconds !== anchor.seconds ||
			again.transcript.path !== anchor.transcript.path ||
			again.transcript.size !== latest.size ||
			again.transcript.mtime !== latest.mtime
		) {
			return
		}
		try {
			await commitStart(anchor.seconds)
		} catch (e) {
			console.error(e)
		}
	}

	return (
		<div
			className="part-expanded-panel"
			onClick={(e) => e.stopPropagation()}
			onKeyDown={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
			onMouseDown={(e) => e.stopPropagation()}
		>
			<div className="part-expanded-panel__meta">
				<Form.Control
					size="sm"
					value={name}
					disabled={readOnly}
					onChange={(e) => setName(e.target.value)}
					aria-label="Story title"
				/>
				<div className="part-expanded-panel__toggles">
					<Form.Check
						type="switch"
						id={`skip-${livePart.id}`}
						label="Skipped"
						checked={skip}
						disabled={readOnly}
						onChange={(e) => setSkip(e.target.checked)}
					/>
					<Form.Check
						type="switch"
						id={`checked-${livePart.id}`}
						label="Checked"
						checked={editorChecked}
						disabled={readOnly}
						onChange={(e) => setEditorChecked(e.target.checked)}
					/>
					<ClockDurationInput
						style={{ width: '6.5rem' }}
						valueSeconds={duration}
						placeholder="mm:ss"
						aria-label="On air duration"
						disabled={readOnly}
						onCommit={commitDuration}
					/>
					{readOnly ? (
						<span className="part-expanded-panel__readonly">
							{userRole === 'viewer' ? 'Viewer — read-only' : 'On air — script is read-only'}
						</span>
					) : (
						<>
							{hasWeatherPiece && (
								<Button
									size="sm"
									variant="outline-info"
									disabled={weatherSyncing || saving}
									onClick={() => void syncWeather()}
									title="Fetch forecast from iMeteo and fill cities + script"
								>
									{weatherSyncing ? 'Syncing…' : 'Sync from iMeteo'}
								</Button>
							)}
							<DeletePartButton
								rundownId={livePart.rundownId}
								segmentId={livePart.segmentId}
								partId={livePart.id}
								partName={name || livePart.name}
								disabled={saving}
								size="sm"
								onDeleted={() => setExpandedPartId(null)}
							/>
							<Button size="sm" variant="primary" disabled={saving} onClick={() => void savePart()}>
								{saving ? 'Saving…' : 'Save'}
							</Button>
						</>
					)}
				</div>
			</div>

			<label className="part-expanded-panel__label" htmlFor={`script-${livePart.id}`}>
				Script
			</label>
			<Form.Control
				id={`script-${livePart.id}`}
				as="textarea"
				rows={5}
				value={script}
				readOnly={readOnly}
				onChange={(e) => setScript(e.target.value)}
				onBlur={() => {
					if (!readOnly) void savePart()
				}}
			/>
			<ScriptReadingCounter text={script} rundownId={part.rundownId} />

			<div className="part-expanded-panel__label">Cues in script</div>
			<ScriptPieceFlow
				script={script}
				pieces={pieces}
				cps={scriptCps}
				expandedPieceId={expandedPieceId}
				onSelectPiece={readOnly ? () => undefined : selectPiece}
				onMovePiece={
					readOnly
						? undefined
						: (pieceId, scriptOffset) => {
								const piece = pieces.find((p) => p.id === pieceId)
								if (piece) void placePieceAtOffset(piece, scriptOffset)
							}
				}
				draggable={!readOnly}
				readiness={readiness}
			/>

			{!readOnly && expandedPiece ? (
				<div className="part-expanded-piece">
					<PiecePropertiesForm key={expandedPiece.id} piece={expandedPiece} />
					<div className="part-expanded-piece__actions">
						<Button
							size="sm"
							variant="outline-secondary"
							onClick={() => void placePieceAtOffset(expandedPiece, 0, 0)}
						>
							Cue at start
						</Button>
						<Button
							size="sm"
							variant="outline-secondary"
							onClick={() => void placePieceAtOffset(expandedPiece, script.length)}
						>
							Cue at end
						</Button>
						<Button size="sm" variant="outline-secondary" onClick={() => selectPiece(null)}>
							Close piece
						</Button>
					</div>
				</div>
			) : null}

			{readOnly ? null : (
				<Stack direction="horizontal" gap={1} className="part-expanded-panel__add flex-wrap">
					{addableTypes.map((manifest) => (
						<button
							key={manifest.id}
							type="button"
							className="script-add-piece"
							style={{ borderColor: manifest.colour }}
							onClick={() => void insertPieceAtFront(manifest.id)}
						>
							+ {typeof manifest.shortName === 'string' && manifest.shortName.trim() ? manifest.shortName : manifest.name}
						</button>
					))}
				</Stack>
			)}
		</div>
	)
}
