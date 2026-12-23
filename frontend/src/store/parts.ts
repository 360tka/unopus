import type {
	MutationPartCopy,
	MutationPartMove,
	MutationPartUpdate,
	MutationReorder,
	Part,
	PayloadValue
} from '~backend/background/interfaces.js'
import { createSlice } from '@reduxjs/toolkit'
import { createAppAsyncThunk } from './app'
import { loadPieces } from './pieces'
import { ipcAPI } from '~/lib/IPC'
import { removeRundown } from './rundowns'

export interface LoadPartsPayload {
	rundownId: string
	/** Background refresh: keep the rows on screen until the new ones arrive. */
}
export interface NewPartPayload {
	playlistId: string | null // TODO - this should be handled by the server..
	rundownId: string
	segmentId: string
	name?: string
	rank?: number
	script?: string
	partType?: string | undefined
	duration?: number
	fromPreset?: boolean
	payload?: Record<string, PayloadValue>
}
export interface UpdatePartPayload {
	part: MutationPartUpdate
}
export interface RemovePartPayload {
	id: string
}

export const addNewPart = createAppAsyncThunk(
	'parts/addNewPart',
	async (payload: NewPartPayload, { dispatch, getState }) => {
		const rank: number = payload.rank ?? 0
		const part = (await ipcAPI.addNewPart({
			name: payload.name ?? `Part ${rank + 1}`,
			playlistId: payload.playlistId,
			rundownId: payload.rundownId,
			segmentId: payload.segmentId,
			rank: payload.rank,
			float: false,
			payload: payload.payload ?? {},
			partType: payload.partType ?? '',
			fromPreset: payload.fromPreset
		})) as Part | { error?: string } | undefined

		if (payload.fromPreset) {
			await dispatch(loadPieces({ rundownId: payload.rundownId }))
		}

		// Same contract as copy and move: never insert a refused create into the store as a part.
		if (!part || typeof (part as Part).id !== 'string') {
			// An incomplete part whose cleanup failed must show up so it can be deleted.
			if (getState().parts.rundownId === payload.rundownId) {
				await dispatch(loadParts({ rundownId: payload.rundownId }))
			}
			throw new Error((part as { error?: string } | undefined)?.error || 'Adding part failed')
		}

		return part as Part
	}
)
export const copyPart = createAppAsyncThunk(
	'pieces/copyPart',
	async (payload: MutationPartCopy, { dispatch, getState }) => {
		const partResult = (await ipcAPI.copyPart(payload)) as Part | { error?: string } | undefined
		// Same contract as move: the socket sends `{ error }` when the copy was
		// refused or rolled back — never insert that into the store as a part.
		if (!partResult || typeof (partResult as Part).id !== 'string') {
			// Pieces may have been cloned before a later copy step failed — reload
			// both so the store reflects SQLite truth either way. But only while this
			// rundown is still the active one: reloading after the user navigated away
			// would hijack the shared slices back to the abandoned rundown.
			if (getState().parts.rundownId === payload.rundownId) {
				await dispatch(loadParts({ rundownId: payload.rundownId }))
				if (getState().pieces.rundownId === payload.rundownId) {
					await dispatch(loadPieces({ rundownId: payload.rundownId }))
				}
			}
			throw new Error((partResult as { error?: string } | undefined)?.error || 'Part copy failed')
		}
		const copiedPart = partResult as Part
		// The copy committed — but inserting it into the store only makes sense
		// while its rundown is still the active one.
		if (getState().parts.rundownId === payload.rundownId) {
			dispatch(pushPart(copiedPart))
			if (getState().pieces.rundownId === payload.rundownId) {
				await dispatch(loadPieces({ rundownId: payload.rundownId }))
			}
		}

		return copiedPart
	}
)
export const movePart = createAppAsyncThunk(
	'parts/movePart',
	async (payload: MutationPartMove, { dispatch, getState }) => {
		const partResult = (await ipcAPI.movePart(payload)) as Part | { error?: string } | undefined

		//update parts and pieces — even on failure: a move can be committed locally
		//yet reported as failed (e.g. Core delivery), so the sidebar must reflect SQLite.
		//Guarded like copy: a reload after navigation would hijack the active slices.
		if (getState().parts.rundownId === payload.sourcePart.rundownId) {
			await dispatch(loadParts({ rundownId: payload.sourcePart.rundownId }))
			if (getState().pieces.rundownId === payload.sourcePart.rundownId) {
				await dispatch(loadPieces({ rundownId: payload.sourcePart.rundownId }))
			}
		}

		// The socket sends `{ error }` when the move was refused or rolled back — only a
		// committed destination part may drive navigation.
		if (!partResult || typeof (partResult as Part).id !== 'string') {
			throw new Error((partResult as { error?: string } | undefined)?.error || 'Part move failed')
		}

		return partResult as Part
	}
)
export const updatePart = createAppAsyncThunk(
	'parts/updatePart',
	async (payload: UpdatePartPayload) => {
		return ipcAPI.updatePart(payload.part)
	}
)
export const reorderParts = createAppAsyncThunk(
	'parts/reorderParts',
	async (payload: MutationReorder<MutationPartUpdate>) => {
		return ipcAPI.reorderParts(payload)
	}
)
export const removePart = createAppAsyncThunk(
	'parts/removePart',
	async (payload: RemovePartPayload) => {
		await ipcAPI.deletePart(payload.id)
		return payload
	}
)

interface PartsState {
	rundownId: string | null
	loadRequestId: string | null
	/** Bumped by every live push: a background refresh read before it must not overwrite it. */
	pushSeq: number
	parts: Part[]
	status: 'idle' | 'pending' | 'succeeded' | 'failed'
	error: string | null
}

export const loadParts = createAppAsyncThunk(
	'parts/loadParts',
	async (payload: LoadPartsPayload) => {
		const parts = await ipcAPI.getParts(payload.rundownId)
		// Socket error responses serialize as plain objects — never let one into
		// the store as if it were the part list.
		if (!Array.isArray(parts)) throw new Error('Loading parts failed')
		return {
			rundownId: payload.rundownId,
			parts
		}
	}
)

const partsSlice = createSlice({
	name: 'parts',
	initialState: {
		rundownId: null,
		loadRequestId: null,
		pushSeq: 0,
		parts: [],
		status: 'idle',
		error: null
	} as PartsState,
	reducers: {
		/**
		 * Background resync (init.ts): all three collections are read first and committed together.
		 * Skipped when another load started meanwhile — its rows are newer, or it owns recovery.
		 */
		refreshParts: (state, action: { type: string; payload: { rundownId: string; loadRequestId: string | null; pushSeq: number; parts: Part[] } }) => {
			if (state.rundownId !== action.payload.rundownId || state.loadRequestId !== action.payload.loadRequestId) return
			if (state.pushSeq !== action.payload.pushSeq) return
			if (state.status === 'pending') return
			state.parts = action.payload.parts
			state.status = 'succeeded'
			state.error = null
		},
		pushPart: (state, action: { type: string; payload: Part | Part[] }) => {
			state.pushSeq++
			const parts = Array.isArray(action.payload) ? action.payload : [action.payload]
			const merged = new Map(state.parts.map((p) => [p.id, p]))

			for (const newPart of parts) merged.set(newPart.id, { ...merged.get(newPart.id), ...newPart })

			state.parts = Array.from(merged.values())
		}
	},
	extraReducers(builder) {
		builder
			.addCase(loadParts.pending, (state, action) => {
				state.loadRequestId = action.meta.requestId
				state.status = 'pending'
				// Keep the requested rundown id through pending/rejected — the route
				// effect keys on it, and nulling it re-dispatches the load in a loop.
				state.rundownId = action.meta.arg.rundownId
				state.parts = []
				state.error = null
			})
			.addCase(loadParts.fulfilled, (state, action) => {
				// A late settlement for a rundown the user has already left must not
				// overwrite the rows of the one now loaded.
				if (action.meta.arg.rundownId !== state.rundownId || action.meta.requestId !== state.loadRequestId) return
				state.status = 'succeeded'
				state.rundownId = action.payload.rundownId
				state.parts = action.payload.parts
				state.error = null
			})
			.addCase(loadParts.rejected, (state, action) => {
				if (action.meta.arg.rundownId !== state.rundownId || action.meta.requestId !== state.loadRequestId) return
				state.status = 'failed'
				state.rundownId = action.meta.arg.rundownId
				state.parts = []
				state.error = action.error.message ?? 'Unknown Error'
			})
			.addCase(addNewPart.fulfilled, (state, action) => {
				// Upsert: create also broadcasts `parts:update` (story-duration sync),
				// so pushPart may already have inserted this id before the thunk settles.
				const index = state.parts.findIndex((part) => part.id === action.payload.id)
				if (index !== -1) {
					state.parts[index] = { ...state.parts[index], ...action.payload }
				} else {
					state.parts.push(action.payload)
				}
			})
			.addCase(updatePart.fulfilled, (state, action) => {
				const index = state.parts.findIndex((part) => part.id === action.payload.id)
				if (index !== -1) {
					state.parts[index] = action.payload
				}
			})
			.addCase(reorderParts.fulfilled, (state, action) => {
				// A reorder acknowledgement carries rows only — status, rundownId, and
				// error belong to loadParts, so a failed full load stays eligible for
				// retry. Rows merge only when the acknowledgement belongs to the
				// rundown this slice currently holds.
				if (state.rundownId !== action.meta.arg.element.rundownId) return
				state.parts = state.parts.map(
					(part) => action.payload.find((newPart) => newPart.id === part.id) ?? part
				)
			})
			.addCase(removePart.fulfilled, (state, action) => {
				const index = state.parts.findIndex((part) => part.id === action.payload.id)
				if (index !== -1) {
					state.parts.splice(index, 1)
				}
			})
			.addCase(removeRundown.fulfilled, (state, action) => {
				// Check if the rundown being removed is the one currently loaded in the parts slice
				if (state.rundownId === action.payload.id) {
					// Reset the state to initial values
					state.rundownId = null
					state.parts = []
					state.status = 'idle'
					state.error = null
				}
			})
	}
})

// Export the auto-generated action creator with the same name
// export const {} = partsSlice.actions

export const { pushPart, refreshParts } = partsSlice.actions
export default partsSlice.reducer
