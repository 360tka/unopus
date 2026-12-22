import { Card, Col, Row, Button } from 'react-bootstrap'
import { Link } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { BsGear } from 'react-icons/bs'
import type { Rundown, RundownStats } from '~backend/background/interfaces'
import { useAppDispatch, useAppSelector } from '~/store/app'
import { pushRundown } from '~/store/rundowns'
import { CoreConnectionStatus } from '~backend/background/interfaces'
import { fetchDailyGenerationStatuses, type TemplateDailyStatus } from '~/lib/dailyGenerationApi'
import { fetchRundownStats } from '~/lib/rundownStatsApi'
import { getSocket } from '~/lib/socket'
import { useGenerateDailyRundown } from '~/hooks/useGenerateDailyRundown'
import { RundownPropertiesModal } from '~/components/rundown/rundownPropertiesModal'
import { formatDateTime } from '~/util/dateTimeFormat'
import './rundownListGrouped.scss'

function startOfDay(date: Date): number {
	const d = new Date(date)
	d.setHours(0, 0, 0, 0)
	return d.getTime()
}

function formatDateLabel(timestamp: number | undefined): string {
	if (!timestamp) {
		return 'No date set'
	}
	const day = startOfDay(new Date(timestamp))
	const today = startOfDay(new Date())
	if (day === today) {
		return 'Today'
	}
	const yesterday = today - 86400000
	if (day === yesterday) {
		return 'Yesterday'
	}
	return new Date(timestamp).toLocaleDateString(undefined, {
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric'
	})
}

function syncLabel(rundown: Rundown, coreStatus: CoreConnectionStatus): string {
	if (!rundown.sync) {
		return 'Unsynced'
	}
	if (rundown.sync && coreStatus === CoreConnectionStatus.DISCONNECTED) {
		return 'Error'
	}
	if (coreStatus === CoreConnectionStatus.CONNECTED) {
		return 'Synced'
	}
	return 'Pending'
}

function syncClass(rundown: Rundown, coreStatus: CoreConnectionStatus): string {
	const label = syncLabel(rundown, coreStatus)
	return `rundown-card__sync rundown-card__sync--${label.toLowerCase()}`
}

interface RundownListGroupedProps {
	rundowns: Rundown[]
}

const DATE_BOUNDARY_REFRESH_INTERVAL_MS = 15 * 60 * 1000
const MAX_STATUS_REFRESH_RETRIES = 4

export function RundownListGrouped({ rundowns }: RundownListGroupedProps) {
	const dispatch = useAppDispatch()
	const coreStatus = useAppSelector((s) => s.coreConnectionStatus.status)
	const [statuses, setStatuses] = useState<Record<string, TemplateDailyStatus>>({})
	const [stats, setStats] = useState<Record<string, RundownStats>>({})
	const statusRequestSeq = useRef(0)
	const [settingsRundownId, setSettingsRundownId] = useState<string | null>(null)
	// Resolve live from the store so the modal closes when the rundown is deleted
	// and reflects external updates while open.
	const settingsRundown = useAppSelector((s) =>
		settingsRundownId ? (s.rundowns.find((r) => r.id === settingsRundownId) ?? null) : null
	)
	const hasTemplates = rundowns.some((r) => r.isTemplate)

	useEffect(() => {
		let cancelled = false
		let nextSeq = 0
		let appliedSeq = 0
		const refresh = () => {
			const seq = ++nextSeq
			fetchRundownStats()
				.then((next) => {
					// Apply the latest successful response: a failed newer request must not
					// discard an earlier success, and an older success must not overwrite a
					// newer one.
					if (!cancelled && seq > appliedSeq) {
						appliedSeq = seq
						setStats(next)
					}
				})
				.catch((error) => console.error(error))
		}
		refresh()

		// The parts/segments/pieces store slices only hold the open rundown, so counts
		// come from the stats endpoint; re-pull (debounced) on broadcast updates.
		let timer: ReturnType<typeof setTimeout> | undefined
		const debouncedRefresh = () => {
			clearTimeout(timer)
			timer = setTimeout(refresh, 300)
		}
		const socket = getSocket()
		socket.on('segments:update', debouncedRefresh)
		socket.on('parts:update', debouncedRefresh)
		socket.on('pieces:update', debouncedRefresh)

		return () => {
			cancelled = true
			clearTimeout(timer)
			socket.off('segments:update', debouncedRefresh)
			socket.off('parts:update', debouncedRefresh)
			socket.off('pieces:update', debouncedRefresh)
		}
	}, [rundowns])

	const refreshStatuses = useCallback(async (): Promise<boolean> => {
		if (!hasTemplates) {
			statusRequestSeq.current += 1
			setStatuses({})
			return true
		}
		const seq = ++statusRequestSeq.current
		try {
			const list = await fetchDailyGenerationStatuses()
			const next: Record<string, TemplateDailyStatus> = {}
			for (const status of list) {
				next[status.templateId] = status
			}
			if (seq === statusRequestSeq.current) {
				for (const status of list) {
					if (status.rundown) dispatch(pushRundown(status.rundown))
				}
				setStatuses(next)
			}
			return true
		} catch (error) {
			console.error(error)
			return false
		}
	}, [dispatch, hasTemplates])

	const { generate, isGenerating } = useGenerateDailyRundown(async () => {
		await refreshStatuses()
	})

	useEffect(() => {
		let cancelled = false
		let latestRefreshChain = 0
		let retryTimer: ReturnType<typeof setTimeout> | undefined
		let boundaryTimer: ReturnType<typeof setTimeout> | undefined
		const refreshWithRetry: (chainId: number, retryAttempt?: number) => void = (chainId, retryAttempt = 0) => {
			void refreshStatuses().then((succeeded) => {
				if (cancelled || chainId !== latestRefreshChain) return
				if (succeeded) {
					clearTimeout(retryTimer)
					retryTimer = undefined
					return
				}
				if (retryAttempt >= MAX_STATUS_REFRESH_RETRIES) return
				retryTimer = setTimeout(
					() => {
						retryTimer = undefined
						if (!cancelled && chainId === latestRefreshChain) refreshWithRetry(chainId, retryAttempt + 1)
					},
					Math.min(30000, 2000 * 2 ** retryAttempt)
				)
			})
		}
		const startRefreshChain = () => {
			const chainId = ++latestRefreshChain
			clearTimeout(retryTimer)
			retryTimer = undefined
			refreshWithRetry(chainId)
		}

		startRefreshChain()
		// Current IANA zone offsets are quarter-hour aligned, so quarter-hour ticks cover
		// every status timezone's midnight without assuming the browser's timezone.
		const scheduleDateBoundaryRefresh = () => {
			const now = Date.now()
			const nextTick = (Math.floor(now / DATE_BOUNDARY_REFRESH_INTERVAL_MS) + 1) * DATE_BOUNDARY_REFRESH_INTERVAL_MS + 50
			boundaryTimer = setTimeout(() => {
				startRefreshChain()
				scheduleDateBoundaryRefresh()
			}, nextTick - now)
		}
		scheduleDateBoundaryRefresh()
		return () => {
			cancelled = true
			clearTimeout(retryTimer)
			clearTimeout(boundaryTimer)
		}
	}, [refreshStatuses])

	if (rundowns.length === 0) {
		return (
			<div className="rundown-empty-state">
				<p>No rundowns yet. Create one to get started.</p>
			</div>
		)
	}

	const groups = new Map<string, { label: string; sortKey: number; rundowns: Rundown[] }>()

	for (const rundown of rundowns) {
		const keyTime = rundown.expectedStartTime ?? 0
		const label = formatDateLabel(rundown.expectedStartTime)
		const groupKey = rundown.expectedStartTime
			? String(startOfDay(new Date(rundown.expectedStartTime)))
			: 'undated'
		const existing = groups.get(groupKey)
		if (existing) {
			existing.rundowns.push(rundown)
		} else {
			groups.set(groupKey, {
				label,
				sortKey: groupKey === 'undated' ? -1 : keyTime,
				rundowns: [rundown]
			})
		}
	}

	const sortedGroups = [...groups.values()].sort((a, b) => {
		if (a.sortKey === -1) {
			return 1
		}
		if (b.sortKey === -1) {
			return -1
		}
		return b.sortKey - a.sortKey
	})

	// Pin today to top
	sortedGroups.sort((a, b) => {
		const aToday = a.label === 'Today'
		const bToday = b.label === 'Today'
		if (aToday && !bToday) {
			return -1
		}
		if (bToday && !aToday) {
			return 1
		}
		return 0
	})

	return (
		<div className="rundown-list-grouped">
			{sortedGroups.map((group) => (
				<section
					key={group.label}
					// Single-rundown days tile into columns; a day with several keeps a full row.
					className={group.rundowns.length > 1 ? 'mb-4 rundown-list-grouped__wide' : 'mb-4'}
				>
					<h2 className="mb-3">{group.label}</h2>
					<Row xs={1} md={group.rundowns.length > 1 ? 2 : 1} lg={group.rundowns.length > 1 ? 3 : 1} className="g-3">
						{group.rundowns.map((rundown) => {
							const storyCount = stats[rundown.id]?.partCount ?? 0
							const status = statuses[rundown.id]
							const generatedToday =
								rundown.isTemplate &&
								status?.status === 'completed' &&
								status.rundownId
									? { id: status.rundownId, name: status.rundownName }
									: null
							return (
								<Col key={rundown.id}>
									<Card className="rundown-card h-100">
										<Card.Body className="d-flex flex-column">
											<Card.Title>{rundown.name}</Card.Title>
											<Card.Text className="text-muted small mb-2">
												{rundown.expectedStartTime
													? formatDateTime(rundown.expectedStartTime)
													: 'No scheduled time'}
											</Card.Text>
											<div className="d-flex gap-2 flex-wrap mb-3 small">
												<span className="badge bg-secondary">{storyCount} stories</span>
												{!rundown.isTemplate && (
													<span className={syncClass(rundown, coreStatus)}>
														{syncLabel(rundown, coreStatus)}
													</span>
												)}
											</div>
											{rundown.isTemplate && (
												<div className="small mb-3">
													{generatedToday ? (
														<>
															Generated today ·{' '}
															<Link
																to="/rundown/$rundownId"
																params={{ rundownId: generatedToday.id }}
															>
																{generatedToday.name ?? generatedToday.id}
															</Link>
														</>
													) : (
														<span className="text-muted">{status?.generationEnabled === false ? 'No show scheduled today' : 'Not generated today'}</span>
													)}
													<div className="mt-2">
														<Button
															size="sm"
															variant="outline-secondary"
															disabled={isGenerating(rundown.id)}
															onClick={() => void generate(rundown.id)}
														>
															{isGenerating(rundown.id) ? 'Generating…' : 'Generate now'}
														</Button>
													</div>
												</div>
											)}
											<div className="d-flex gap-2 mt-auto align-self-start">
												<Link
													to="/rundown/$rundownId"
													params={{ rundownId: rundown.id }}
													className="btn btn-primary"
												>
													Open
												</Link>
												<Button
													variant="outline-secondary"
													aria-label={`Settings for ${rundown.name}`}
													title="Rundown settings"
													onClick={() => setSettingsRundownId(rundown.id)}
												>
													<BsGear />
												</Button>
											</div>
										</Card.Body>
									</Card>
								</Col>
							)
						})}
					</Row>
				</section>
			))}
			{settingsRundown ? (
				<RundownPropertiesModal
					rundown={settingsRundown}
					show
					onHide={() => setSettingsRundownId(null)}
				/>
			) : null}
		</div>
	)
}
