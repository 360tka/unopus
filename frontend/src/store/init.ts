import { ipcAPI } from '~/lib/IPC'
import type { AppDispatch } from './app'
import { updateConnectionStatus } from './connectionStatus'
import { loadTypeManifest } from './typeManifest'
import { initPlaylists } from './playlists'
import { initRundowns, replaceRundown } from './rundowns'
import { loadSettings } from './settings'
import { pushPiece } from './pieces'
import { pushPart } from './parts'
import { pushSegment } from './segments'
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

	ipcAPI.onPiecesUpdate((update) => {
		dispatch(pushPiece(update.pieces ? update.pieces : []))
	})
	ipcAPI.onPartsUpdate((update) => {
		dispatch(pushPart(update.parts ? update.parts : []))
	})
	ipcAPI.onSegmentsUpdate((update) => {
		dispatch(pushSegment(update.segments ? update.segments : []))
	})

	getSocket().on('rundowns:update', (rundown: Rundown) => {
		if (rundown && typeof rundown.id === 'string') dispatch(replaceRundown(rundown))
	})
	// Broadcasts missed while disconnected (presenter, times, name) — reload the list on reconnect.
	getSocket().io.on('reconnect', () => {
		ipcAPI
			.getRundowns()
			.then((rundowns) => dispatch(initRundowns(rundowns)))
			.catch((error) => console.error('Error reloading rundowns after reconnect:', error))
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
