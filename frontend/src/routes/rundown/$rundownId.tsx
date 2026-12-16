import { createFileRoute, Outlet } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { AppShell } from '~/components/layout/AppShell'
import { RundownSidebar } from '~/components/rundown/sidebar'
import { useAppDispatch, useAppSelector } from '~/store/app'
import { loadParts } from '~/store/parts'
import { loadPieces } from '~/store/pieces'
import { loadSegments } from '~/store/segments'
import { MyErrorBoundary } from '~/util/errorBoundary'
import { RundownReadinessProvider } from '~/hooks/RundownReadinessContext'
import { ScriptExpandProvider } from '~/hooks/ScriptExpandContext'

export const Route = createFileRoute('/rundown/$rundownId')({
	component: RouteComponent
})

function RouteComponent() {
	const { rundownId } = Route.useParams()

	const dispatch = useAppDispatch()
	// Select primitives individually — a new object from the selector would fail
	// useAppSelector's === check on every store update (e.g. presence:update) and
	// re-render this route, remounting inline DraggableContainer children in a loop.
	const segmentsStatus = useAppSelector((state) => state.segments.status)
	const segmentsRundownId = useAppSelector((state) => state.segments.rundownId)
	const partsStatus = useAppSelector((state) => state.parts.status)
	const partsRundownId = useAppSelector((state) => state.parts.rundownId)
	const piecesStatus = useAppSelector((state) => state.pieces.status)
	const piecesRundownId = useAppSelector((state) => state.pieces.rundownId)

	// Bounded automatic retry: a failed load stays failed (the rejected state keeps
	// the requested rundown id, so the effect does not loop) — retry a few times
	// with a delay, then stop. Navigating to another rundown resets the budget.
	const retryBudgetRef = useRef<{ rundownId: string; attempts: number }>({ rundownId, attempts: 0 })
	useEffect(() => {
		if (retryBudgetRef.current.rundownId !== rundownId) {
			retryBudgetRef.current = { rundownId, attempts: 0 }
		}
		const failed = [segmentsStatus, partsStatus, piecesStatus].some((status) => status === 'failed')
		if (!failed || retryBudgetRef.current.attempts >= 2) return
		retryBudgetRef.current.attempts += 1
		const timer = setTimeout(() => {
			if (segmentsStatus === 'failed') dispatch(loadSegments({ rundownId }))
			if (partsStatus === 'failed') dispatch(loadParts({ rundownId }))
			if (piecesStatus === 'failed') dispatch(loadPieces({ rundownId }))
		}, 3000)
		return () => clearTimeout(timer)
	}, [segmentsStatus, partsStatus, piecesStatus, rundownId, dispatch])

	useEffect(() => {
		if (segmentsStatus === 'idle' || segmentsRundownId !== rundownId) {
			dispatch(loadSegments({ rundownId }))
		}
		if (partsStatus === 'idle' || partsRundownId !== rundownId) {
			dispatch(loadParts({ rundownId }))
		}
		if (piecesStatus === 'idle' || piecesRundownId !== rundownId) {
			dispatch(loadPieces({ rundownId }))
		}
	}, [
		segmentsStatus,
		segmentsRundownId,
		partsStatus,
		partsRundownId,
		piecesStatus,
		piecesRundownId,
		rundownId,
		dispatch
	])

	const rundown = useAppSelector((state) => state.rundowns.find((r) => r.id === rundownId))
	if (!rundown) {
		return (
			<AppShell>
				<div className="app-page p-3">Rundown not found</div>
			</AppShell>
		)
	}

	return (
		<RundownReadinessProvider rundownId={rundown.id}>
			<ScriptExpandProvider>
				<AppShell rundown={rundown}>
					<div className="rundown-script-column">
						<RundownSidebar rundownId={rundown.id} playlistId={rundown.playlistId} />
					</div>

					{/* Part/piece/index child routes stay mounted for presence; UI is inline in the script column. */}
					<div hidden aria-hidden>
						<MyErrorBoundary>
							<Outlet />
						</MyErrorBoundary>
					</div>
				</AppShell>
			</ScriptExpandProvider>
		</RundownReadinessProvider>
	)
}
