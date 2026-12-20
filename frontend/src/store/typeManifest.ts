import type { TypeManifest, TypeManifestEntity } from '~backend/background/interfaces.js'
import { createSlice, nanoid } from '@reduxjs/toolkit'
import { createAppAsyncThunk } from './app'
import { ipcAPI } from '~/lib/IPC'

export interface ImportTypeManifestPayload {
	typeManifest: TypeManifest
}
export interface UpdateTypeManifestPayload {
	originalId: string
	typeManifest: TypeManifest
	/** `revision` of the manifest the operator loaded (stale-tab guard). */
	expectedRevision?: string
}
export interface RemoveTypeManifestPayload {
	id: string
	entityType: TypeManifestEntity
	/** `revision` of the manifest the operator reviewed (stale-tab guard). */
	expectedRevision?: string
}
export interface RemoveTypeManifestsByEntityTypePayload {
	entityType: TypeManifestEntity
}

/** Must match the backend's STALE_MANIFEST_CODE: the write named a manifest revision that is no longer current. */
export const STALE_MANIFEST_CODE = 'STALE_MANIFEST'

/** Failure acks arrive as an Error (e.g. Forbidden) or a plain `{ message, code? }` object. */
function ackFailure(ack: unknown, fallback: string): Error {
	const { message, code } = (ack && typeof ack === 'object' ? ack : {}) as {
		message?: unknown
		code?: unknown
	}
	return Object.assign(new Error(typeof message === 'string' && message ? message : fallback), {
		...(typeof code === 'string' ? { code } : {})
	})
}

/** True for an error (thrown value, incl. an unwrapped thunk rejection) caused by a stale revision. */
export function isStaleManifestError(e: unknown): boolean {
	return (
		typeof e === 'object' && e !== null && (e as { code?: unknown }).code === STALE_MANIFEST_CODE
	)
}

/** Server acks carry `true` on success; failures arrive as an error object. */
function assertDeleteAck(ack: unknown): void {
	if (ack !== true) {
		throw ackFailure(ack, 'Delete was rejected by the server (insufficient permissions?)')
	}
}

function assertManifestAck<T>(ack: T): T {
	if (!ack || typeof ack !== 'object' || !('id' in ack) || !(ack as { id?: unknown }).id) {
		throw ackFailure(ack, 'Change was rejected by the server (insufficient permissions?)')
	}
	return ack
}

export const addNewTypeManifest = createAppAsyncThunk(
	'typeManifest/addNewTypeManifest',
	async (entityType: TypeManifestEntity) => {
		return assertManifestAck(
			await ipcAPI.addNewTypeManifest({
				id: nanoid(),
				name: `New ${entityType} type`,
				shortName: '',
				colour: '#000000',
				payload: [],
				entityType
			})
		)
	}
)
export const importTypeManifest = createAppAsyncThunk(
	'typeManifest/importTypesManifest',
	async (payload: ImportTypeManifestPayload) => {
		return assertManifestAck(await ipcAPI.addNewTypeManifest(payload.typeManifest))
	}
)
export const updateTypeManifest = createAppAsyncThunk(
	'typeManifest/updateTypeManifest',
	async (payload: UpdateTypeManifestPayload) => {
		const newDoc = assertManifestAck(
			await ipcAPI.updateTypeManifest(
				payload.originalId,
				payload.typeManifest,
				payload.expectedRevision
			)
		)
		return {
			newDoc,
			oldId: payload.originalId
		}
	}
)
export const removeTypeManifest = createAppAsyncThunk(
	'typeManifest/removeTypeManifest',
	async (payload: RemoveTypeManifestPayload) => {
		assertDeleteAck(
			await ipcAPI.removeTypeManifest(payload.id, payload.entityType, payload.expectedRevision)
		)
		return payload
	}
)
export const removeTypeManifestsByEntityType = createAppAsyncThunk(
	'typeManifest/removeTypeManifestsByEntityType',
	async (payload: RemoveTypeManifestsByEntityTypePayload) => {
		assertDeleteAck(await ipcAPI.removeTypeManifestsByEntityType(payload.entityType))
		return payload
	}
)

interface TypeManifestState {
	manifests: TypeManifest[] | null
	status: 'idle' | 'pending' | 'succeeded' | 'failed'
	error: string | null
}

export const loadTypeManifest = createAppAsyncThunk('typeManifest/loadTypeManifest', async () => {
	return ipcAPI.getTypeManifests()
})

const typeManifestSlice = createSlice({
	name: 'typemanifest',
	initialState: {
		manifests: null,
		status: 'idle',
		error: null
	} as TypeManifestState,
	reducers: {
		// inittypeManifest: (_state, action: { type: string; payload: Setting[] }) => {
		// 	console.log('inittypeManifest', action)
		// 	return action.payload
		// }
	},
	extraReducers(builder) {
		builder
			.addCase(loadTypeManifest.pending, (state) => {
				state.status = 'pending'
				state.manifests = null
				state.error = null
			})
			.addCase(loadTypeManifest.fulfilled, (state, action) => {
				state.status = 'succeeded'
				state.manifests = action.payload
				state.error = null
			})
			.addCase(loadTypeManifest.rejected, (state, action) => {
				state.status = 'failed'
				state.manifests = null
				state.error = action.error.message ?? 'Unknown Error'
			})
			.addCase(importTypeManifest.fulfilled, (state, action) => {
				if (!state.manifests) throw new Error('Manifest is not loaded')

				state.manifests.push(action.payload)
			})
			.addCase(addNewTypeManifest.fulfilled, (state, action) => {
				if (!state.manifests) throw new Error('Manifest is not loaded')

				state.manifests.push(action.payload)
			})
			.addCase(updateTypeManifest.fulfilled, (state, action) => {
				if (!state.manifests) throw new Error('Manifest is not loaded')

				let index = state.manifests.findIndex(
					(setting) =>
						setting.id === action.payload.newDoc.id &&
						setting.entityType === action.payload.newDoc.entityType
				)
				if (index === -1) {
					index = state.manifests.findIndex(
						(setting) =>
							setting.id === action.payload.oldId &&
							setting.entityType === action.payload.newDoc.entityType
					)
				}

				if (index !== -1) {
					state.manifests[index] = action.payload.newDoc
				}
			})
			.addCase(removeTypeManifest.fulfilled, (state, action) => {
				if (!state.manifests) throw new Error('Manifest is not loaded')

				const index = state.manifests.findIndex(
					(setting) =>
						setting.id === action.payload.id && setting.entityType === action.payload.entityType
				)
				if (index !== -1) {
					state.manifests.splice(index, 1)
				}
			})
			.addCase(removeTypeManifestsByEntityType.fulfilled, (state, action) => {
				if (!state.manifests) throw new Error('Manifest is not loaded')

				state.manifests = state.manifests.filter((m) => m.entityType !== action.payload.entityType)
			})
	}
})

// Export the auto-generated action creator with the same name
// export const {} = typeManifestSlice.actions

export default typeManifestSlice.reducer
