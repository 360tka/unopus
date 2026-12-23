import { ipcAPI } from '~/lib/IPC'
import type { AppDispatch } from './app'
import { updateConnectionStatus } from './connectionStatus'
import { loadTypeManifest } from './typeManifest'
import { initPlaylists } from './playlists'
import { initRundowns, replaceRundown } from './rundowns'
import { loadSettings } from './settings'
import { pushPiece, refreshPieces } from './pieces'
import { pushPart, refreshParts } from './parts'
import { pushSegment, refreshSegments } from './segments'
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
	// All three reads must succeed before any collection is replaced: a partial refresh would mix
	// old and new rows. On failure keep the previous coherent rows and retry a few times.
	const refreshOpenRundown = (retriesLeft = 3, delayMs = 150) => {
		clearTimeout(refreshTimer)
		refreshTimer = setTimeout(() => {
			dispatch(async (d, getState) => {
				const { segments, parts, pieces } = getState()
				const pushedSince = () => {
					const now = getState()
					return (
						now.segments.pushSeq !== segments.pushSeq ||
						now.parts.pushSeq !== parts.pushSeq ||
						now.pieces.pushSeq !== pieces.pushSeq
					)
				}
				const rundownId = segments.rundownId
				if (!rundownId || parts.rundownId !== rundownId || pieces.rundownId !== rundownId) return
				try {
					const [segmentRows, partRows, pieceRows] = await Promise.all([
						ipcAPI.getSegments({ rundownId }),
						ipcAPI.getParts(rundownId),
						ipcAPI.getPieces(rundownId)
					])
					if (![segmentRows, partRows, pieceRows].every(Array.isArray)) throw new Error('Refresh read failed')
					// A live push landed while reading: these rows may be older than it. Read again — that is
					// not a read failure, so it keeps the retry budget (ends once editing pauses for a read).
					// A foreground load owns a slice: commit all three or none, so read again once it settles.
					const busy = () => {
						const now = getState()
						return [now.segments, now.parts, now.pieces].some(
							(slice, i) => slice.status === 'pending' || slice.loadRequestId !== [segments, parts, pieces][i].loadRequestId
						)
					}
					if (pushedSince() || busy()) return refreshOpenRundown(retriesLeft, 500)
					d(refreshSegments({ rundownId, loadRequestId: segments.loadRequestId, pushSeq: segments.pushSeq, segments: segmentRows }))
					d(refreshParts({ rundownId, loadRequestId: parts.loadRequestId, pushSeq: parts.pushSeq, parts: partRows }))
					d(refreshPieces({ rundownId, loadRequestId: pieces.loadRequestId, pushSeq: pieces.pushSeq, pieces: pieceRows }))
				} catch (error) {
					console.warn('Rundown refresh failed:', error)
					if (retriesLeft > 0) refreshOpenRundown(retriesLeft - 1, 2000)
				}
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
