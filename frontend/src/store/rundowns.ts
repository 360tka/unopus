import type {
	MutationRundownCopy,
	Rundown,
	SerializedRundown
} from '~backend/background/interfaces.js'
import { createSlice } from '@reduxjs/toolkit'
import { createAppAsyncThunk } from './app'
import { ipcAPI } from '~/lib/IPC'
import { assertCreated, errorMessage } from '~/lib/errorMessage'
import { loadPieces } from './pieces'
import { loadParts } from './parts'
import { loadSegments } from './segments'
import { convertOldPartToNew } from '~/util/convertOldPart'

export interface NewRundownPayload {
	playlistId: string | null
	isTemplate?: boolean
}
export interface UpdateRundownPayload {
	rundown: Rundown
}
export interface RemoveRundownPayload {
	id: string
}

// Ids deleted in this session must never re-enter through pushRundown: a status
// or generate response serialized before the delete can resolve after it and
// resurrect the entry. Copies, regenerations and imports always use fresh ids
// (imports bypass pushRundown entirely), so no legitimate flow is blocked; a
// reload re-reads backend truth, so session scope is sufficient.
const deletedRundownIds = new Set<string>()

export const addNewRundown = createAppAsyncThunk(
	'rundowns/addNewRundown',
	async (initialRundown: NewRundownPayload) => {
		return ipcAPI.addNewRundown({
			name: 'New ' + (initialRundown.isTemplate ? 'Template' : 'Rundown'),
			sync: false,
			playlistId: initialRundown.playlistId,
			isTemplate: initialRundown.isTemplate ? true : false,
			payload: {}
		})
	}
)
export const copyRundown = createAppAsyncThunk(
	'rundown/copyRundown',
	async (payload: MutationRundownCopy, { dispatch }) => {
		const rundownResult = await ipcAPI.copyRundown(payload)

		dispatch(pushRundown(rundownResult))
		await dispatch(loadPieces({ rundownId: payload.id }))
		await dispatch(loadParts({ rundownId: payload.id }))
		await dispatch(loadSegments({ rundownId: payload.id }))

		return rundownResult
	}
)
export const updateRundown = createAppAsyncThunk<
	Rundown,
	UpdateRundownPayload,
	{ rejectValue: { result?: Rundown; error: string } }
>(
	'rundowns/updateRundown',
	async (payload: UpdateRundownPayload, { rejectWithValue }) => {
		const response = await ipcAPI.updateRundown(payload.rundown)
		if (response.error !== undefined || !response.result?.id) {
			return rejectWithValue({
				result: response.result,
				error: response.error ?? 'Update was rejected by the server'
			})
		}
		return response.result
	}
)
export const removeRundown = createAppAsyncThunk(
	'rundowns/removeRundown',
	async (payload: RemoveRundownPayload) => {
		const response = await ipcAPI.deleteRundown(payload.id)
		if (response?.result !== true) {
			throw new Error(response?.error ?? 'Delete was rejected by the server')
		}
		if (response.error) {
			console.warn('Rundown deleted, but removing it from Sofie Core failed:', response.error)
		}
		deletedRundownIds.add(payload.id)
		return payload
	}
)

export const importRundown = createAppAsyncThunk(
	'rundowns/importRundown',
	async (rundown: SerializedRundown) => {
		const createdRundown = assertCreated(
			await ipcAPI.addNewRundown({
				...rundown.rundown,
				sync: false,
				isTemplate: rundown.isTemplate ?? false
			}),
			'Adding rundown failed'
		)

		// The rest of the rundown is still imported when an item is refused; the caller reports these.
		const failures: string[] = []
		const check = (ack: { id: string }, label: string) => {
			try {
				assertCreated(ack, 'refused by the server')
			} catch (e) {
				failures.push(`${label}: ${errorMessage(e, 'failed')}`)
			}
		}

		// Note: we don't need to update the stores, that will happen when opening the rundown

		// We need to override the ranks, because for the reordering function to work correctly ranks should be the index of the segment/part
		const orderedSegments = [...rundown.segments].sort((a, b) => a.rank - b.rank)
		await Promise.all(
			orderedSegments.map(async (segment, index) =>
				check(await ipcAPI.addNewSegment({ ...segment, rank: index }), `segment "${segment.name}"`)
			)
		)

		// Group parts by segmentId
		const partsGroupedBySegment: Record<string, typeof rundown.parts> = {}
		for (const part of rundown.parts) {
			if (!partsGroupedBySegment[part.segmentId]) {
				partsGroupedBySegment[part.segmentId] = []
			}
			partsGroupedBySegment[part.segmentId].push(part)
		}

		// override part.rank based on index
		const orderedParts: typeof rundown.parts = []

		for (const segment of orderedSegments) {
			const parts = partsGroupedBySegment[segment.id]
			if (parts) {
				const sortedParts = parts
					.sort((a, b) => a.rank - b.rank) // Sort current segment's parts by original rank
					.map((part, index) => {
						const convertedPart = convertOldPartToNew(part)
						return {
							...convertedPart,
							rank: index // Override rank with index
						}
					})
				orderedParts.push(...sortedParts)
			}
		}

		await Promise.all(
			orderedParts.map(async (part) =>
				check(await ipcAPI.addNewPart(part), `part "${part.name}"`)
			)
		)
		await Promise.all(
			rundown.pieces.map(async (piece) =>
				check(await ipcAPI.addNewPiece(piece), `piece "${piece.name}"`)
			)
		)

		return { rundown: createdRundown, failures }
	}
)

const rundownsSlice = createSlice({
	name: 'rundowns',
	initialState: [] as Rundown[],
	reducers: {
		initRundowns: (_state, action: { type: string; payload: Rundown[] }) => {
			console.log('initRundowns', action)
			return action.payload
		},
		/** Server broadcast of a saved rundown: replace the stored copy (never resurrect deleted ones). */
		replaceRundown: (state, action: { type: string; payload: Rundown }) => {
			const index = state.findIndex((rundown) => rundown.id === action.payload.id)
			if (index !== -1) state[index] = action.payload
		},
		pushRundown: (state, action: { type: string; payload: Rundown | Rundown[] }) => {
			const rundowns = Array.isArray(action.payload) ? action.payload : [action.payload]
			for (const rundown of rundowns) {
				if (deletedRundownIds.has(rundown.id)) continue
				// Insert-only: entries already in the store are at least as fresh as any
				// response carrying them (every edit routes through this store), and a
				// stale response object spread into updateRundown would write reverted
				// fields back to the server. Copies/regenerations use fresh ids anyway.
				if (state.some((existing) => existing.id === rundown.id)) continue
				state.push(rundown)
			}
		}
	},
	extraReducers(builder) {
		builder
			.addCase(addNewRundown.fulfilled, (state, action) => {
				state.push(action.payload)
			})
			.addCase(updateRundown.fulfilled, (state, action) => {
				const index = state.findIndex((rundown) => rundown.id === action.payload.id)
				if (index !== -1) {
					state[index] = action.payload
				}
			})
			.addCase(updateRundown.rejected, (state, action) => {
				// A Core failure does not roll back the successful database update.
				const saved = action.payload?.result
				if (!saved) return
				const index = state.findIndex((rundown) => rundown.id === saved.id)
				if (index !== -1) state[index] = saved
			})
			.addCase(removeRundown.fulfilled, (state, action) => {
				const index = state.findIndex((rundown) => rundown.id === action.payload.id)
				if (index !== -1) {
					state.splice(index, 1)
				}
			})
			.addCase(importRundown.fulfilled, (state, action) => {
				// This must be a new rundown
				state.push(action.payload.rundown)
			})
	}
})

// Export the auto-generated action creator with the same name
export const { initRundowns } = rundownsSlice.actions
export const { pushRundown, replaceRundown } = rundownsSlice.actions

export default rundownsSlice.reducer
