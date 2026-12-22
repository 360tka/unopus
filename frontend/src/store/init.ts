import { ipcAPI } from '~/lib/IPC'
import type { AppDispatch } from './app'
import { updateConnectionStatus } from './connectionStatus'
import { loadTypeManifest } from './typeManifest'
import { initPlaylists } from './playlists'
import { initRundowns, replaceRundown } from './rundowns'
import { loadSettings } from './settings'
import { loadPieces, pushPiece } from './pieces'
import { loadParts, pushPart } from './parts'
import { loadSegments, pushSegment } from './segments'
import { setPresenceFocuses, type PresenceFocus } from './presence'
import { setRundownPlayoutState, type RundownPlayoutState } from './playout'
import { getSocket } from '~/lib/socket'
import type { Rundown } from '~backend/background/interfaces'

export function initStore(dispatch: AppDispatch): void {
	ipcAPI
		.getPlaylists()
		.then((playlists) => {
			console.log(playlists)
			dispatch(initPlaylists(playlists))
		})
		.catch((error) => {
			console.error('Error fetching playlists:', error)
		})

	ipcAPI
		.getRundowns()
		.then((rundowns) => {
			dispatch(initRundowns(rundowns))
		})
		.catch((error) => {
			console.error('Error fetching rundowns:', error)
		})

	dispatch(loadTypeManifest()).catch((error) => {
		console.error('Error fetching pieces manifest:', error)
	})

	dispatch(loadSettings()).catch((error) => {
		console.error('Error fetching settings:', error)
	})

	ipcAPI
		.getCoreConnectionInfo()
		.then((info) => {
			dispatch(updateConnectionStatus(info))
		})
		.catch((error) => {
			console.error('Error fetching coreConnectionInfo:', error)
		})

	ipcAPI.onCoreConnectionInfo((newInfo) => {
		dispatch(updateConnectionStatus(newInfo))
	})

	// Reload the open rundown without blanking it. Deletes broadcast an empty row list
	// (no ids), and upserts alone never drop a row another editor removed.
	let refreshTimer: ReturnType<typeof setTimeout> | undefined
	// A failed read keeps its old rows: retry, or the editor shows a mix of old and new collections.
	const refreshOpenRundown = (retriesLeft = 3, delayMs = 150) => {
		clearTimeout(refreshTimer)
		refreshTimer = setTimeout(() => {
			void dispatch((d, getState) => {
				const { segments, parts, pieces } = getState()
				return Promise.all([
					segments.rundownId && d(loadSegments({ rundownId: segments.rundownId, silent: true })),
					parts.rundownId && d(loadParts({ rundownId: parts.rundownId, silent: true })),
					pieces.rundownId && d(loadPieces({ rundownId: pieces.rundownId, silent: true }))
				])
			}).then((results) => {
				const failed = results.some((r) => r && r.meta.requestStatus === 'rejected')
				if (failed && retriesLeft > 0) refreshOpenRundown(retriesLeft - 1, 2000)
			})
		}, delayMs)
	}

	ipcAPI.onPiecesUpdate((update) => {
		if (!update.pieces?.length) return refreshOpenRundown()
		dispatch(pushPiece(update.pieces))
	})
	ipcAPI.onPartsUpdate((update) => {
		if (!update.parts?.length) return refreshOpenRundown()
		dispatch(pushPart(update.parts))
	})
	ipcAPI.onSegmentsUpdate((update) => {
		if (!update.segments?.length) return refreshOpenRundown()
		dispatch(pushSegment(update.segments))
	})

	getSocket().on('rundowns:update', (rundown: Rundown) => {
		if (rundown && typeof rundown.id === 'string') dispatch(replaceRundown(rundown))
	})
	// Broadcasts missed while disconnected (deletes, presenter, times, name) — reload on reconnect.
	getSocket().io.on('reconnect', () => {
		ipcAPI
			.getRundowns()
			.then((rundowns) => dispatch(initRundowns(rundowns)))
			.catch((error) => console.error('Error reloading rundowns after reconnect:', error))
		refreshOpenRundown()
	})

	getSocket().on('presence:update', (focuses: PresenceFocus[]) => {
		dispatch(setPresenceFocuses(Array.isArray(focuses) ? focuses : []))
	})

	getSocket().on('playout:update', (update: RundownPlayoutState) => {
		if (update && typeof update.rundownId === 'string') {
			dispatch(setRundownPlayoutState(update))
		}
	})
}
