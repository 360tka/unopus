import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import type { Server, Socket } from 'socket.io'
import { db } from '../db.js'
import { IpcOperationType, TypeManifestEntity } from '../interfaces.js'
import { mutations, registerTypeManifestsHandlers } from './typeManifests.js'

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
			// Acks travel as JSON: the message must survive serialization.
			const wire = JSON.parse(JSON.stringify(res)) as { message?: string }
			assert.match(String(wire.message), /expectedRevision is required/)
		}
	})

	it('requires expectedRevision on socket updates', async () => {
		const res = await call('editor', IpcOperationType.Update, {
			id: 'x',
			entityType: 'piece',
			update: {}
		})
		const wire = JSON.parse(JSON.stringify(res)) as { message?: string }
		assert.match(String(wire.message), /expectedRevision is required/)
	})

	it('reports a stale revision as a wire-visible STALE_MANIFEST error', async () => {
		const id = 'socket-stale-test'
		await mutations.create({ id, entityType: TypeManifestEntity.Piece, name: 'n', payload: [] })
		try {
			const mute = mock.method(console, 'error', () => undefined)
			const del = await call('editor', IpcOperationType.Delete, {
				id,
				entityType: 'piece',
				expectedRevision: 'stale'
			})
			const upd = await call('editor', IpcOperationType.Update, {
				id,
				entityType: 'piece',
				update: { id, name: 'x' },
				expectedRevision: 'stale'
			})
			mute.mock.restore()
			for (const res of [del, upd]) {
				const wire = JSON.parse(JSON.stringify(res)) as { code?: string; message?: string }
				assert.equal(wire.code, 'STALE_MANIFEST')
				assert.match(String(wire.message), /changed since/)
			}
		} finally {
			db.prepare(`DELETE FROM typeManifests WHERE id = ?`).run(id)
		}
	})
})
