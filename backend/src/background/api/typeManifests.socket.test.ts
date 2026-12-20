import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Server, Socket } from 'socket.io'
import { IpcOperationType } from '../interfaces.js'
import { registerTypeManifestsHandlers } from './typeManifests.js'

type Handler = (action: string, payload: unknown, cb: (r: unknown) => void) => Promise<void>

function call(role: string | undefined, action: string, payload: unknown): Promise<unknown> {
	let handler: Handler | undefined
	const socket = {
		data: { user: role ? { role } : undefined },
		on: (_e: string, h: Handler) => {
			handler = h
		}
	} as unknown as Socket
	registerTypeManifestsHandlers(socket, {} as Server)
	return new Promise((resolve) => void handler!(action, payload, resolve))
}

describe('typeManifests socket role guard', () => {
	for (const action of [
		IpcOperationType.Create,
		IpcOperationType.Update,
		IpcOperationType.Delete,
		'deleteByEntityType'
	]) {
		it(`forbids viewers and anonymous sockets from ${action}`, async () => {
			for (const role of ['viewer', undefined]) {
				const res = await call(role, action, {})
				assert.ok(res instanceof Error)
				assert.match(res.message, /Forbidden/)
			}
		})
	}

	it('lets viewers read and editors past the guard', async () => {
		assert.ok(
			!((await call('viewer', IpcOperationType.Read, { entityType: 'piece' })) instanceof Error)
		)
		const res = await call('editor', IpcOperationType.Update, {})
		assert.doesNotMatch(String((res as Error).message), /Forbidden/)
	})

	it('requires expectedRevision on socket deletes', async () => {
		for (const payload of [
			{ id: 'x', entityType: 'piece' },
			{ id: 'x', entityType: 'piece', expectedRevision: '' }
		]) {
			const res = await call('editor', IpcOperationType.Delete, payload)
			assert.ok(res instanceof Error)
			assert.match(res.message, /expectedRevision is required/)
		}
	})
})
