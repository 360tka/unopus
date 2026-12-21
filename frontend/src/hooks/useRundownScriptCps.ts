import { useEffect, useSyncExternalStore } from 'react'
import { fetchPresenters, type Presenter } from '~/lib/authApi'
import { getSocket } from '~/lib/socket'
import { useAppSelector } from '~/store/app'
import { resolveEffectiveScriptCps } from '~/util/scriptReadingTime'

// One shared presenter list for every counter on the page.
let presenters: Presenter[] = []
let loaded = false
let generation = 0
const listeners = new Set<() => void>()

/** Re-fetch presenters; driven by the server's `presenters:changed` broadcast. */
export function refreshPresenters(): Promise<void> {
	loaded = true
	const mine = ++generation
	return fetchPresenters()
		.then((list) => {
			if (mine !== generation) return // a newer refresh owns the cache
			presenters = list
			listeners.forEach((l) => l())
		})
		.catch((error) => {
			if (mine === generation) loaded = false
			console.error('Error fetching presenters:', error)
		})
}

function onPresentersChanged() {
	void refreshPresenters()
}

function subscribe(listener: () => void) {
	// Server says a presenter's CPS/role changed (any client) — keep every tab on the same time.
	// Also on (re)connect: recovers a failed first load and any broadcast missed while offline.
	if (listeners.size === 0) {
		getSocket().on('presenters:changed', onPresentersChanged)
		getSocket().on('connect', onPresentersChanged)
	}
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
		if (listeners.size === 0) {
			getSocket().off('presenters:changed', onPresentersChanged)
			getSocket().off('connect', onPresentersChanged)
		}
	}
}

export function usePresenters(): Presenter[] {
	useEffect(() => {
		if (!loaded) void refreshPresenters()
	}, [])
	return useSyncExternalStore(subscribe, () => presenters)
}

/**
 * Reading speed of the rundown's presenter (everyone sees the same times),
 * else site default. Mirrors backend resolveRundownScriptCps.
 */
export function useRundownScriptCps(rundownId: string): number {
	const list = usePresenters()
	const presenterId = useAppSelector((s) => s.rundowns.find((r) => r.id === rundownId)?.presenterId)
	const settingsCps = useAppSelector((s) => s.settings.settings?.scriptCps)
	const userScriptCps = list.find((p) => p.id === presenterId)?.scriptCps
	return resolveEffectiveScriptCps({ userScriptCps, settingsCps })
}
