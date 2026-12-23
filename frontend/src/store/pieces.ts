import type {
	MutationPieceCloneFromParToPart,
	MutationPieceCopy,
	MutationPieceUpdate,
	MutationReorder,
	PayloadValue,
	Piece
} from '~backend/background/interfaces.js'
import { createSlice } from '@reduxjs/toolkit'
import { createAppAsyncThunk } from './app'
import { ipcAPI } from '~/lib/IPC'
import { assertCreated } from '~/lib/errorMessage'
import { removeRundown } from './rundowns'

export interface LoadPiecesPayload {
	rundownId: string
	/** Background refresh: keep the rows on screen until the new ones arrive. */
}
export interface NewPiecePayload {
	playlistId: string | null // TODO - this should be handled by the server..
	rundownId: string
	segmentId: string
	partId: string

	name: string
	pieceType: string
	payload?: Record<string, PayloadValue>
}
export interface UpdatePiecePayload {
	piece: Piece
}
export interface RemovePiecePayload {
	id: string
}

export const addNewPiece = createAppAsyncThunk(
	'pieces/addNewPiece',
	async (payload: NewPiecePayload) => {
		const piece = await ipcAPI.addNewPiece({
			name: payload.name,
			playlistId: payload.playlistId,
			rundownId: payload.rundownId,
			segmentId: payload.segmentId,
			partId: payload.partId,
			pieceType: payload.pieceType,
			payload: payload.payload ?? {}
		})
		return assertCreated(piece, 'Adding piece failed')
	}
)
export const copyPiece = createAppAsyncThunk(
	'pieces/copyPiece',
	async (payload: MutationPieceCopy, { dispatch }) => {
		const pieceResult = await ipcAPI.copyPiece(payload)
		dispatch(pushPiece(pieceResult))

		return pieceResult
	}
)
export const updatePiece = createAppAsyncThunk(
	'pieces/updatePiece',
	async (payload: UpdatePiecePayload) => {
		return ipcAPI.updatePiece(payload.piece)
	}
)
export const reorderPieces = createAppAsyncThunk(
	'pieces/reorderPieces',
	async (payload: MutationReorder<MutationPieceUpdate>) => {
		return ipcAPI.reorderPieces(payload)
	}
)
export const removePiece = createAppAsyncThunk(
	'pieces/removePiece',
	async (payload: RemovePiecePayload) => {
		await ipcAPI.deletePiece(payload.id)
		return payload
	}
)
export const clonePiecesFromPartToPart = createAppAsyncThunk(
	'pieces/clonePiecesFromPartToPart',
	async (payload: MutationPieceCloneFromParToPart) => {
		return ipcAPI.clonePiecesFromPartToPart(payload)
	}
)

interface PiecesState {
	rundownId: string | null
	loadRequestId: string | null
	/** Bumped by every live push: a background refresh read before it must not overwrite it. */
	pushSeq: number
	pieces: Piece[]
	status: 'idle' | 'pending' | 'succeeded' | 'failed'
	error: string | null
}

export const loadPieces = createAppAsyncThunk(
	'pieces/loadPieces',
	async (payload: LoadPiecesPayload) => {
		const pieces = await ipcAPI.getPieces(payload.rundownId)
		if (!Array.isArray(pieces)) throw new Error('Loading pieces failed')
		return {
			rundownId: payload.rundownId,
			pieces
		}
	}
)

const piecesSlice = createSlice({
	name: 'pieces',
	initialState: {
		rundownId: null,
		loadRequestId: null,
		pushSeq: 0,
		pieces: [],
		status: 'idle',
		error: null
	} as PiecesState,
	reducers: {
		/**
		 * Background resync (init.ts): all three collections are read first and committed together.
		 * Skipped when another load started meanwhile — its rows are newer, or it owns recovery.
		 */
		refreshPieces: (state, action: { type: string; payload: { rundownId: string; loadRequestId: string | null; pushSeq: number; pieces: Piece[] } }) => {
			if (state.rundownId !== action.payload.rundownId || state.loadRequestId !== action.payload.loadRequestId) return
			if (state.pushSeq !== action.payload.pushSeq) return
			if (state.status === 'pending') return
			state.pieces = action.payload.pieces
			state.status = 'succeeded'
			state.error = null
		},
		pushPiece: (state, action: { type: string; payload: Piece | Piece[] }) => {
			state.pushSeq++
			const pieces = Array.isArray(action.payload) ? action.payload : [action.payload]
			const merged = new Map(state.pieces.map((p) => [p.id, p]))

			for (const newPiece of pieces)
				merged.set(newPiece.id, { ...merged.get(newPiece.id), ...newPiece })

			state.pieces = Array.from(merged.values())
		}
	},
	extraReducers(builder) {
		builder
			.addCase(loadPieces.pending, (state, action) => {
				state.loadRequestId = action.meta.requestId
				state.status = 'pending'
				// Keep the requested rundown id through pending/rejected — the route
				// effect keys on it, and nulling it re-dispatches the load in a loop.
				state.rundownId = action.meta.arg.rundownId
				state.pieces = []
				state.error = null
			})
			.addCase(loadPieces.fulfilled, (state, action) => {
				// A late settlement for a rundown the user has already left must not
				// overwrite the rows of the one now loaded.
				if (action.meta.arg.rundownId !== state.rundownId || action.meta.requestId !== state.loadRequestId) return
				state.status = 'succeeded'
				state.rundownId = action.payload.rundownId
				state.pieces = action.payload.pieces
				state.error = null
			})
			.addCase(loadPieces.rejected, (state, action) => {
				if (action.meta.arg.rundownId !== state.rundownId || action.meta.requestId !== state.loadRequestId) return
				state.status = 'failed'
				state.rundownId = action.meta.arg.rundownId
				state.pieces = []
				state.error = action.error.message ?? 'Unknown Error'
			})
			.addCase(addNewPiece.fulfilled, (state, action) => {
				// Upsert: backend may already have pushed this piece via `pieces:update`.
				const index = state.pieces.findIndex((piece) => piece.id === action.payload.id)
				if (index !== -1) {
					state.pieces[index] = { ...state.pieces[index], ...action.payload }
				} else {
					state.pieces.push(action.payload)
				}
			})
			.addCase(updatePiece.fulfilled, (state, action) => {
				const index = state.pieces.findIndex((piece) => piece.id === action.payload.id)
				if (index !== -1) {
					state.pieces[index] = action.payload
				}
			})
			.addCase(reorderPieces.fulfilled, (state, action) => {
				for (const updatedPiece of action.payload) {
					const index = state.pieces.findIndex((piece) => piece.id === updatedPiece.id)
					if (index !== -1) {
						state.pieces[index] = updatedPiece
					}
				}
			})
			.addCase(removePiece.fulfilled, (state, action) => {
				const index = state.pieces.findIndex((piece) => piece.id === action.payload.id)
				if (index !== -1) {
					state.pieces.splice(index, 1)
				}
			})
			.addCase(clonePiecesFromPartToPart.fulfilled, (state, action) => {
				action.payload.map((piece) => {
					state.pieces.push(piece)
				})
			})
			.addCase(removeRundown.fulfilled, (state, action) => {
				// Check if the rundown being removed is the one currently loaded in the pieces slice
				if (state.rundownId === action.payload.id) {
					// Reset the state to initial values
					state.rundownId = null
					state.pieces = []
					state.status = 'idle'
					state.error = null
				}
			})
	}
})

// Export the auto-generated action creator with the same name
// export const {} = piecesSlice.actions

export const { pushPiece, refreshPieces } = piecesSlice.actions
export default piecesSlice.reducer
