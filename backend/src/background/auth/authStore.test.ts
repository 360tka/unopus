import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import { db } from '../db.js'
import { resolveRundownScriptCps } from '../rundownScriptCps.js'
import {
	createUser,
	getPresenterScriptCps,
	initAuthTables,
	listPresenters,
	updateUserProfile
} from './authStore.js'

describe('updateUserProfile script row text scale', () => {
	it('persists, validates, and clears the personal scale', () => {
		const user = createUser({
			username: `scale-${randomUUID()}`,
			password: 'test-password',
			displayName: 'Scale Test',
			role: 'viewer'
		})

		const updated = updateUserProfile(user.id, { scriptRowTextScale: 1.5 })
		assert.equal(updated?.scriptRowTextScale, 1.5)

		assert.equal(updateUserProfile(user.id, { scriptRowTextScale: 0.99 }), null)
		assert.equal(updateUserProfile(user.id, { scriptRowTextScale: 2.01 }), null)

		const cleared = updateUserProfile(user.id, { scriptRowTextScale: null })
		assert.equal(cleared?.scriptRowTextScale, null)
	})
})

describe('presenter role', () => {
	it('migrates an old users table so presenters can be created, keeping rows', () => {
		// Recreate the pre-presenter CHECK, then re-run init.
		const keep = createUser({
			username: `keep-${randomUUID()}`,
			password: 'test-password',
			displayName: 'Keep Me',
			role: 'editor'
		})
		db.exec(`UPDATE users SET script_cps = 17 WHERE id = '${keep.id}'`)
		const sql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'users'`).get() as { sql: string }).sql
		db.exec(`
			BEGIN;
			CREATE TABLE users_old AS SELECT * FROM users;
			DROP TABLE sessions;
			DROP TABLE users;
			${sql.replace(/'viewer', 'editor', 'presenter', 'admin'/, "'viewer', 'editor', 'admin'")};
			INSERT INTO users SELECT * FROM users_old;
			DROP TABLE users_old;
			CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
			COMMIT;
		`)
		assert.throws(() =>
			createUser({ username: `p-${randomUUID()}`, password: 'test-password', displayName: 'X', role: 'presenter' })
		)

		initAuthTables()

		const presenter = createUser({
			username: `p-${randomUUID()}`,
			password: 'test-password',
			displayName: 'Anna Presenter',
			role: 'presenter'
		})
		const kept = db.prepare(`SELECT display_name, script_cps FROM users WHERE id = ?`).get(keep.id) as {
			display_name: string
			script_cps: number
		}
		assert.equal(kept.display_name, 'Keep Me')
		assert.equal(kept.script_cps, 17)
		assert.ok(listPresenters().some((p) => p.id === presenter.id))
	})

	it('only presenters provide a script CPS', () => {
		const presenter = createUser({
			username: `p-${randomUUID()}`,
			password: 'test-password',
			displayName: 'Bea Presenter',
			role: 'presenter'
		})
		const editor = createUser({
			username: `e-${randomUUID()}`,
			password: 'test-password',
			displayName: 'Ed Editor',
			role: 'editor'
		})
		updateUserProfile(presenter.id, { scriptCps: 12 })
		updateUserProfile(editor.id, { scriptCps: 20 })

		assert.equal(getPresenterScriptCps(presenter.id), 12)
		assert.equal(getPresenterScriptCps(editor.id), undefined)
		assert.equal(getPresenterScriptCps(null), undefined)
		assert.ok(!listPresenters().some((p) => p.id === editor.id))

		const rundownId = randomUUID()
		db.prepare(`INSERT INTO rundowns (id, document) VALUES (?, ?)`).run(
			rundownId,
			JSON.stringify({ id: rundownId, presenterId: presenter.id })
		)
		assert.equal(resolveRundownScriptCps(rundownId), 12)
		db.prepare(`UPDATE rundowns SET document = ? WHERE id = ?`).run(JSON.stringify({ id: rundownId }), rundownId)
		assert.equal(resolveRundownScriptCps(rundownId), resolveRundownScriptCps('missing-rundown'))
	})
})
