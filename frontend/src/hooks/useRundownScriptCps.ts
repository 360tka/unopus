import { useEffect, useSyncExternalStore } from 'react'
import { fetchPresenters, type Presenter } from '~/lib/authApi'
import { useAppSelector } from '~/store/app'
import { resolveEffectiveScriptCps } from '~/util/scriptReadingTime'

// One shared presenter list for every counter on the page.
let presenters: Presenter[] = []
let loaded = false
const listeners = new Set<() => void>()

/** Re-fetch presenters (after a profile CPS save or role change). */
export function refreshPresenters(): Promise<void> {
	loaded = true
	return fetchPresenters()
		.then((list) => {
			presenters = list
			listeners.forEach((l) => l())
		})
		.catch((error) => {
			loaded = false
			console.error('Error fetching presenters:', error)
		})
}

function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => listeners.delete(listener)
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
