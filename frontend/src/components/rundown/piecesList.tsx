import { useNavigate } from '@tanstack/react-router'
import { useMemo } from 'react'
import { BsLockFill } from 'react-icons/bs'
import { useAppDispatch, useAppSelector } from '~/store/app'
import './piecesList.scss'
import { errorMessage } from '~/lib/errorMessage'
import { addNewPiece, copyPiece, reorderPieces } from '~/store/pieces'
import type { Part, Piece } from '~backend/background/interfaces'
import { TypeManifestEntity } from '~backend/background/interfaces'
import { toTime } from '~/util/lib'
import { createSelector } from '@reduxjs/toolkit'
import { IconButton } from '../iconButton'
import { useToasts } from '../toasts/useToasts'
import {
	filterPieceManifestsForPart,
	findTypeManifest,
	normalizeTypeId,
	toolbarManifests
} from '~/util/typeManifest'
import { clampPayloadToFieldMaxLengths } from '~/util/payloadMaxLength'
import { useRundownReadinessContext } from '~/hooks/RundownReadinessContext'
import { ReadinessBadge } from './readinessBadge'
import { EditorialStatusBadge } from './editorialStatusBadge'
import { resolveEditorialStatus } from '~/util/editorialStatus'
import { getPieceReadinessState } from './sidebar/partRow'
import {
	formatPieceOnAirDuration,
	formatSourceDurationSeconds,
	getPieceSourceDurationSeconds,
	resolvePartOnAirDuration,
	resolveWipeCutPointSeconds,
	formatSecondsPrecise
} from '~/util/pieceDuration'
import { resolveEffectiveScriptCps } from '~/util/scriptReadingTime'
import { useRowLocks } from '~/hooks/usePresence'
import { Button, Stack } from 'react-bootstrap'

function sortPieces(pieces: Piece[]): Piece[] {
	return [...pieces].sort((a, b) => {
		const rankA = typeof a.rank === 'number' ? a.rank : Number.MAX_SAFE_INTEGER
		const rankB = typeof b.rank === 'number' ? b.rank : Number.MAX_SAFE_INTEGER
		if (rankA !== rankB) return rankA - rankB

		const startA = a.start ?? 0
		const startB = b.start ?? 0
		if (startA !== startB) return startA - startB

		return a.id.localeCompare(b.id)
	})
}

const selectPiecesByPart = createSelector(
	[
		(state) => state.pieces.pieces,
		(_state, props: { rundownId: string; segmentId: string; partId: string }) => props
	],
	(pieces, props) =>
		sortPieces(
			pieces.filter(
				(p: Piece) =>
					p.rundownId === props.rundownId &&
					p.segmentId === props.segmentId &&
					p.partId === props.partId
			)
		)
)

export function PiecesList({ part }: { part: Part }) {
	const { rundownId, segmentId, id: partId } = part
	const partIds = useMemo(() => ({ rundownId, segmentId, partId }), [rundownId, segmentId, partId])
	const dispatch = useAppDispatch()
	const toasts = useToasts()

	const pieces = useAppSelector((state) => selectPiecesByPart(state, partIds))
	const { readiness } = useRundownReadinessContext()
	const userScriptCps = useAppSelector((s) => s.auth.user?.scriptCps)
	const settings = useAppSelector((s) => s.settings.settings)
	const scriptCps = resolveEffectiveScriptCps({ userScriptCps, settingsCps: settings?.scriptCps })
	const durationOpts = useMemo(
		() => ({
			scriptCps,
			defaultDurationMode: settings?.iluDurationMode ?? 'auto'
		}),
		[scriptCps, settings?.iluDurationMode]
	)

	const showSourceColumn = pieces.some(
		(piece: Piece) => getPieceSourceDurationSeconds(piece) !== undefined
	)

	const effectivePartDuration = useMemo(
		() =>
			resolvePartOnAirDuration(
				part,
				pieces.map((piece: Piece) => ({
					pieceType: piece.pieceType,
					duration: piece.duration,
					skip: piece.skip,
					payload: piece.payload
				})),
				durationOpts
			),
		[part, pieces, durationOpts]
	)

	const handleReorderPiece = (sourceIndex: number, targetIndex: number) => {
		const piece = pieces[sourceIndex]
		if (!piece || sourceIndex === targetIndex) {
			return
		}

		dispatch(
			reorderPieces({
				element: piece,
				sourceIndex,
				targetIndex
			})
		)
			.unwrap()
			.catch((error) => {
				console.error(error)
				toasts.show({
					headerContent: 'Reordering piece',
					bodyContent: 'Encountered an unexpected error'
				})
			})
	}

	return (
		<table className="pieces-table rundown-pieces-list">
			<thead>
				<tr>
					<th aria-label="Order" />
					<th>Status</th>
					<th>Type</th>
					<th>Item</th>
					<th aria-label="Copy" />
					<th>Start</th>
					<th>On air</th>
					{showSourceColumn ? <th>Source</th> : null}
				</tr>
			</thead>
			<tbody>
				{pieces.map((piece: Piece, index: number) => (
					<PieceRow
						key={piece.id}
						piece={piece}
						isFirst={index === 0}
						isLast={index === pieces.length - 1}
						onMoveUp={() => handleReorderPiece(index, index - 1)}
						onMoveDown={() => handleReorderPiece(index, index + 1)}
						effectivePartDuration={effectivePartDuration}
						readiness={readiness}
						showSourceColumn={showSourceColumn}
						skipStatusUnlessEditorChecked={settings?.skipStatusUnlessEditorChecked !== false}
						requireEditorCheckForAir={Boolean(settings?.requireEditorCheckForAir)}
					/>
				))}

				<tr>
					<td colSpan={showSourceColumn ? 8 : 7}>
						<NewPieceButtons part={part} existingPieces={pieces} />
					</td>
				</tr>
			</tbody>
		</table>
	)
}

function PieceRow({
	piece,
	isFirst,
	isLast,
	onMoveUp,
	onMoveDown,
	effectivePartDuration,
	readiness,
	showSourceColumn,
	skipStatusUnlessEditorChecked,
	requireEditorCheckForAir
}: {
	piece: Piece
	isFirst: boolean
	isLast: boolean
	onMoveUp: () => void
	onMoveDown: () => void
	effectivePartDuration: number | undefined
	readiness: ReturnType<typeof useRundownReadinessContext>['readiness']
	showSourceColumn: boolean
	skipStatusUnlessEditorChecked: boolean
	requireEditorCheckForAir: boolean
}) {
	const dispatch = useAppDispatch()
	const navigate = useNavigate()
	const toasts = useToasts()

	const manifest = useAppSelector((state) =>
		findTypeManifest(state.typeManifests.manifests, piece.pieceType, TypeManifestEntity.Piece)
	)

	const pieceReadiness = getPieceReadinessState(piece.id, readiness)
	const locks = useRowLocks('piece', piece.id)
	const editorial = resolveEditorialStatus({
		skip: piece.skip,
		editorChecked: piece.editorChecked,
		skipStatusUnlessEditorChecked,
		requireEditorCheckForAir
	})

	const pieceRowClick = () => {
		navigate({
			to: '/rundown/$rundownId/segment/$segmentId/part/$partId/piece/$pieceId',
			params: {
				rundownId: piece.rundownId,
				segmentId: piece.segmentId,
				partId: piece.partId,
				pieceId: piece.id
			}
		})
	}

	const performCopyPiece = () => {
		dispatch(
			copyPiece({
				id: piece.id
			})
		)
			.unwrap()
			.then(async (newPiece) => {
				await navigate({
					to: '/rundown/$rundownId/segment/$segmentId/part/$partId/piece/$pieceId',
					params: {
						rundownId: newPiece.rundownId,
						segmentId: newPiece.segmentId,
						partId: newPiece.partId,
						pieceId: newPiece.id
					}
				})
			})
			.catch((e) => {
				console.error(e)
				toasts.show({
					headerContent: 'Adding piece',
					bodyContent: 'Encountered an unexpected error'
				})
			})
	}

	const rowClass = [
		piece.skip ? 'piece-row--skipped' : '',
		pieceReadiness?.state === 'ready' ? 'piece-row--ready' : '',
		pieceReadiness?.state === 'not-ready' ? 'piece-row--not-ready' : '',
		locks.length ? 'piece-row--locked' : ''
	]
		.filter(Boolean)
		.join(' ')

	return (
		<tr onClick={pieceRowClick} className={rowClass || undefined}>
			<td onClick={(event) => event.stopPropagation()}>
				<Stack direction="horizontal" gap={1} className="piece-order-controls">
					<Button
						variant="outline-secondary"
						size="sm"
						disabled={isFirst}
						aria-label={`Move ${piece.name} up`}
						onClick={onMoveUp}
					>
						↑
					</Button>
					<Button
						variant="outline-secondary"
						size="sm"
						disabled={isLast}
						aria-label={`Move ${piece.name} down`}
						onClick={onMoveDown}
					>
						↓
					</Button>
				</Stack>
			</td>
			<td>
				<span className="d-inline-flex gap-1 align-items-center">
					{pieceReadiness ? (
						<ReadinessBadge state={pieceReadiness.state} tooltip={pieceReadiness.tooltip} compact />
					) : null}
					{editorial ? (
						<EditorialStatusBadge status={editorial.status} tooltip={editorial.tooltip} compact />
					) : null}
				</span>
			</td>
			<td className="piece-type piece-type-chip" style={{ backgroundColor: manifest?.colour }}>
				{manifest?.shortName || piece.pieceType}
			</td>
			<td className="piece-name">
				<span className="piece-name__label">{piece.name}</span>
				{locks.length ? (
					<span
						className="story-row__lock"
						title={locks.map((lock) => `${lock.displayName} is editing this piece`).join(', ')}
					>
						<BsLockFill aria-hidden /> {locks.map((lock) => lock.displayName).join(', ')}
					</span>
				) : null}
			</td>
			<td>
				<IconButton onClick={performCopyPiece} />
			</td>
			<td className="piece-start">{typeof piece.start === 'number' ? toTime(piece.start) : ''}</td>
			<td className="piece-duration" title="On-air duration">
				{formatPieceOnAirDuration(piece, effectivePartDuration)}
				{piece.pieceType === 'wipe' ? (
					<span
						className="wipe-cut-point"
						title={`Cut point at ${formatSecondsPrecise(resolveWipeCutPointSeconds(piece))} — content switches when screen is fully covered. Other audio muted during full wipe.`}
					>
						✂ {formatSecondsPrecise(resolveWipeCutPointSeconds(piece))}
					</span>
				) : null}
			</td>
			{showSourceColumn ? (
				<td className="piece-duration" title="Source duration (ffprobe)">
					{formatSourceDurationSeconds(getPieceSourceDurationSeconds(piece))}
				</td>
			) : null}
		</tr>
	)
}

function NewPieceButtons({ part, existingPieces }: { part: Part; existingPieces: Piece[] }) {
	const navigate = useNavigate({})
	const dispatch = useAppDispatch()
	const toasts = useToasts()

	const typeManifests = useAppSelector((state) => state.typeManifests.manifests)
	const pieceManifests = filterPieceManifestsForPart(
		typeManifests,
		part.partType,
		toolbarManifests(typeManifests, TypeManifestEntity.Piece)
	)
	const partManifest = findTypeManifest(typeManifests, part.partType, TypeManifestEntity.Part)

	const addablePieceTypes = useMemo(() => {
		const existingPieceTypes = new Set(
			existingPieces.map((p) =>
				normalizeTypeId(typeManifests, p.pieceType, TypeManifestEntity.Piece)
			)
		)

		return pieceManifests
			.filter(
				(m) =>
					!existingPieceTypes.has(normalizeTypeId(typeManifests, m.id, TypeManifestEntity.Piece))
			)
			.map((m) => m.id)
	}, [pieceManifests, existingPieces, typeManifests])

	if (!addablePieceTypes.length) return null

	const performCreatePiece = (pieceType: string) => {
		const resolvedPieceType = normalizeTypeId(typeManifests, pieceType, TypeManifestEntity.Piece)
		const manifest = findTypeManifest(typeManifests, resolvedPieceType, TypeManifestEntity.Piece)
		const defaultPayload =
			partManifest?.defaultPieces?.find(
				(t) =>
					normalizeTypeId(typeManifests, t.pieceType, TypeManifestEntity.Piece) ===
					resolvedPieceType
			)?.payload ?? {}
		const payload = clampPayloadToFieldMaxLengths(manifest?.payload, defaultPayload)

		dispatch(
			addNewPiece({
				playlistId: part.playlistId,
				rundownId: part.rundownId,
				segmentId: part.segmentId,
				partId: part.id,
				name: manifest && manifest.includeTypeInName ? manifest.name : 'New piece',
				pieceType: resolvedPieceType,
				payload
			})
		)
			.unwrap()
			.then(async (piece) => {
				await navigate({
					to: '/rundown/$rundownId/segment/$segmentId/part/$partId/piece/$pieceId',
					params: {
						rundownId: part.rundownId,
						segmentId: part.segmentId,
						partId: part.id,
						pieceId: piece.id
					}
				})
			})
			.catch((e) => {
				console.error(e)
				toasts.show({
					headerContent: 'Adding piece',
					bodyContent: errorMessage(e, 'Encountered an unexpected error')
				})
			})
	}

	return (
		<div className="piece-add-buttons">
			{addablePieceTypes.map((pieceType) => {
				const manifest = findTypeManifest(typeManifests, pieceType, TypeManifestEntity.Piece)
				return (
					<button
						key={pieceType}
						className="add-piece-button mb-1 me-1"
						type="button"
						style={{ borderColor: manifest?.colour }}
						onClick={() => performCreatePiece(pieceType)}
					>
						+ {manifest?.shortName ?? manifest?.name ?? pieceType}
					</button>
				)
			})}
		</div>
	)
}
