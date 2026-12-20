import { Link, useNavigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { Button } from 'react-bootstrap'
import { BsGear } from 'react-icons/bs'
import type { Rundown } from '~backend/background/interfaces'
import {
	IconClock,
	IconDiff,
	IconLogout,
	IconOnAir,
	IconUnopusMark
} from '~/components/icons/broadcastIcons'
import { ThemeToggle } from '~/components/theme/ThemeToggle'
import { SyncControl } from '~/components/rundown/syncControl'
import { RundownPropertiesModal } from '~/components/rundown/rundownPropertiesModal'
import { useAppDispatch, useAppSelector } from '~/store/app'
import { logout } from '~/store/auth'
import { toTime, toTimeDiff } from '~/util/lib'
import { resolvePartOnAirDuration } from '~/util/pieceDuration'
import { resolveEffectiveScriptCps } from '~/util/scriptReadingTime'
import { useRundownReadinessContextOptional } from '~/hooks/RundownReadinessContext'
import './duopusNavbar.scss'

interface DuopusNavbarProps {
	/** @deprecated use rundown.name via rundown prop */
	rundownName?: string
	rundown?: Rundown
}

function userInitials(displayName: string): string {
	const parts = displayName.trim().split(/\s+/).filter(Boolean)
	if (parts.length === 0) return '?'
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
	return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase()
}

export function DuopusNavbar({ rundown, rundownName }: DuopusNavbarProps) {
	const dispatch = useAppDispatch()
	const navigate = useNavigate()
	const user = useAppSelector((s) => s.auth.user)
	const [showSettings, setShowSettings] = useState(false)

	const onLogout = async () => {
		await dispatch(logout())
		await navigate({ to: '/login' })
	}

	const title = rundown?.name ?? rundownName

	return (
		<div className="duopus-navbar">
			<div className="duopus-navbar__left">
				<Link to="/" className="duopus-navbar__brand" title="All rundowns">
					<IconUnopusMark size={18} className="duopus-navbar__brand-mark" />
					<span>Unopus</span>
				</Link>
			</div>

			{rundown ? <RundownTimingCenter rundown={rundown} /> : <div className="duopus-navbar__center" />}

			<div className="duopus-navbar__right">
				{rundown ? (
					<>
						<RundownStatusChips rundown={rundown} />
						<div className="duopus-navbar__rundown-meta">
							<button
								type="button"
								className="duopus-navbar__icon-btn"
								aria-label="Rundown settings"
								title="Rundown settings"
								onClick={() => setShowSettings(true)}
							>
								<BsGear size={13} />
							</button>
							<span className="duopus-navbar__rundown-name" title={title}>
								{title}
							</span>
						</div>
						<RundownPropertiesModal
							rundown={rundown}
							show={showSettings}
							onHide={() => setShowSettings(false)}
						/>
					</>
				) : null}

				<ThemeToggle />

				{user ? (
					<div className="duopus-navbar__user">
						<Link
							to="/settings/profile"
							className="duopus-navbar__user-link"
							title="User settings"
							aria-label="User settings"
						>
							<span className="duopus-navbar__avatar" aria-hidden>
								{userInitials(user.displayName)}
							</span>
							<span className="duopus-navbar__user-name">{user.displayName}</span>
						</Link>
						<button
							type="button"
							className="duopus-navbar__logout"
							onClick={() => void onLogout()}
							aria-label="Log out"
							title="Log out"
						>
							<IconLogout size={13} />
							<span className="duopus-navbar__logout-text">Log out</span>
						</button>
					</div>
				) : (
					<Button variant="outline-secondary" size="sm" onClick={() => void onLogout()}>
						Log out
					</Button>
				)}
			</div>
		</div>
	)
}

function RundownTimingCenter({ rundown }: { rundown: Rundown }) {
	const allParts = useAppSelector((state) => state.parts.parts)
	const allPieces = useAppSelector((state) => state.pieces.pieces)
	const parts = useMemo(
		() => allParts.filter((p) => p.rundownId === rundown.id),
		[allParts, rundown.id]
	)
	const pieces = useMemo(
		() => allPieces.filter((p) => p.rundownId === rundown.id),
		[allPieces, rundown.id]
	)
	const userScriptCps = useAppSelector((s) => s.auth.user?.scriptCps)
	const settings = useAppSelector((s) => s.settings.settings)
	const scriptCps = resolveEffectiveScriptCps({
		userScriptCps,
		settingsCps: settings?.scriptCps
	})
	const durationOpts = useMemo(
		() => ({
			scriptCps,
			defaultDurationMode: settings?.iluDurationMode ?? 'auto'
		}),
		[scriptCps, settings?.iluDurationMode]
	)

	const start = rundown.expectedStartTime
		? new Date(rundown.expectedStartTime).toLocaleTimeString()
		: '—'

	const duration =
		!rundown.expectedStartTime || !rundown.expectedEndTime
			? '—'
			: toTime((rundown.expectedEndTime - rundown.expectedStartTime) / 1000)

	const actualDuration = useMemo(() => {
		return parts
			.filter((p) => !p.float && !p.skip)
			.map((part) => {
				const partPieces = pieces
					.filter((piece) => piece.partId === part.id)
					.map((piece) => ({
						pieceType: piece.pieceType,
						duration: piece.duration,
						skip: piece.skip,
						payload: piece.payload
					}))
				return resolvePartOnAirDuration(part, partPieces, durationOpts) ?? 0
			})
			.reduce((a, b) => a + b, 0)
	}, [parts, pieces, durationOpts])

	/** Within this many seconds of the planned length the rundown counts as on time. */
	const ON_TIME_TOLERANCE_S = 5
	let diff = '—'
	let diffLabel = 'Over / under'
	let diffState: 'none' | 'ok' | 'over' | 'under' = 'none'
	if (rundown.expectedStartTime && rundown.expectedEndTime) {
		const expectedDuration = rundown.expectedEndTime - rundown.expectedStartTime
		const delta = actualDuration - expectedDuration / 1000
		diff = toTimeDiff(delta)
		if (Math.abs(delta) <= ON_TIME_TOLERANCE_S) {
			diffState = 'ok'
			diffLabel = 'On time'
		} else if (delta > 0) {
			diffState = 'over'
			diffLabel = 'Over by'
		} else {
			diffState = 'under'
			diffLabel = 'Under by'
		}
	}

	return (
		<div className="duopus-navbar__center">
			<div className="duopus-navbar__timing" aria-label="Rundown timing">
				<div className="timing-cell">
					<span className="timing-cell__label">
						<IconClock size={11} />
						<span className="timing-cell__label-full">Expected start</span>
						<span className="timing-cell__label-short" aria-hidden="true">
							Start
						</span>
					</span>
					<span className="timing-cell__value">{start}</span>
				</div>
				<div className="timing-cell">
					<span className="timing-cell__label">
						<IconClock size={11} />
						<span className="timing-cell__label-full">Planned length</span>
						<span className="timing-cell__label-short" aria-hidden="true">
							Plan
						</span>
					</span>
					<span className="timing-cell__value">{duration}</span>
				</div>
				<div className="timing-cell timing-cell--hero">
					<span className="timing-cell__label">
						<IconClock size={11} />
						<span className="timing-cell__label-full">Rundown length</span>
						<span className="timing-cell__label-short" aria-hidden="true">
							Length
						</span>
					</span>
					<span className="timing-cell__value">{toTime(actualDuration)}</span>
				</div>
				<div
					className={`timing-cell timing-cell--hero timing-cell--diff timing-cell--diff-${diffState}`}
				>
					<span className="timing-cell__label">
						<IconDiff size={11} />
						<span>{diffLabel}</span>
					</span>
					<span className="timing-cell__value">{diff}</span>
				</div>
			</div>
		</div>
	)
}

function RundownStatusChips({ rundown }: { rundown: Rundown }) {
	const readiness = useRundownReadinessContextOptional()
	const readyCount = readiness?.readiness?.summary.readyMediaPieces ?? 0
	const totalCount = readiness?.readiness?.summary.totalMediaPieces ?? 0
	const mediaReady =
		!readiness?.loading && !readiness?.error && totalCount > 0 && readyCount === totalCount
	const mediaLabel = mediaReady ? 'On Air Ready' : totalCount === 0 ? 'No media' : 'Media pending'

	return (
		<div className="duopus-navbar__status">
			<span
				className={`status-pill ${mediaReady ? 'status-pill--ok' : 'status-pill--muted'}`}
				aria-label={mediaLabel}
				title={
					readiness?.error
						? readiness.error
						: totalCount === 0
							? 'No media items'
							: `${readyCount}/${totalCount} media items ready`
				}
			>
				<IconOnAir size={12} className="status-pill__icon" />
				<span className="status-pill__text">{mediaLabel}</span>
			</span>
			<SyncControl rundown={rundown} compact />
		</div>
	)
}
