import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { db } from '../db.js'
import { mutations as rundownMutations } from './rundowns.js'
import { mutations as settingsMutations } from './settings.js'

const TEMPLATE_ID = 'settings-test-daily-template'

async function seedTemplate(): Promise<void> {
	const { error } = await rundownMutations.create({
		id: TEMPLATE_ID,
		name: 'Settings test template',
		playlistId: null,
		sync: false,
		isTemplate: true,
		payload: {}
	})
	if (error) throw error
}

function cleanup(): void {
	for (const table of ['pieces', 'parts', 'segments'] as const) {
		db.prepare(`DELETE FROM ${table} WHERE rundownId = ?`).run(TEMPLATE_ID)
	}
	db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(TEMPLATE_ID)
	db.prepare(`DELETE FROM settings WHERE id = 'settings'`).run()
}

describe('settings daily template validation', () => {
	beforeEach(cleanup)
	afterEach(cleanup)

	it('clears a deleted inherited daily template instead of rejecting unrelated settings', async () => {
		await seedTemplate()
		const created = await settingsMutations.create({ dailyTemplateRundownId: TEMPLATE_ID })
		assert.equal(created.error, undefined)

		db.prepare(`DELETE FROM rundowns WHERE id = ?`).run(TEMPLATE_ID)

		const updated = await settingsMutations.update({ coreUrl: '127.0.0.1' })
		assert.equal(updated.error, undefined)
		assert.equal(updated.result?.dailyTemplateRundownId, undefined)

		const raw = await settingsMutations.readRaw()
		assert.equal(raw.result?.dailyTemplateRundownId, undefined)
		assert.equal(raw.result?.coreUrl, '127.0.0.1')
	})


	it('preserves a concurrently selected template instead of clearing it as stale', async () => {
		const danglingId = 'settings-test-deleted-template'
		await seedTemplate()
		const created = await settingsMutations.create({ dailyTemplateRundownId: TEMPLATE_ID })
		assert.equal(created.error, undefined)
		db.prepare(`UPDATE settings SET document = json_patch(document, json(?)) WHERE id = 'settings'`).run(
			JSON.stringify({ dailyTemplateRundownId: danglingId })
		)

		const originalReadOne = rundownMutations.readOne
		rundownMutations.readOne = async (id: string) => {
			if (id === danglingId) {
				db.prepare(
					`UPDATE settings SET document = json_patch(document, json(?)) WHERE id = 'settings'`
				).run(JSON.stringify({ dailyTemplateRundownId: TEMPLATE_ID }))
			}
			return originalReadOne.call(rundownMutations, id)
		}

		try {
			const updated = await settingsMutations.update({ coreUrl: '127.0.0.1' })
			assert.equal(updated.error, undefined)
			assert.equal(updated.result?.dailyTemplateRundownId, TEMPLATE_ID)
		} finally {
			rundownMutations.readOne = originalReadOne
		}
	})

	it('still accepts an explicitly selected existing template', async () => {
		await seedTemplate()
		const created = await settingsMutations.create({})
		assert.equal(created.error, undefined)
		const updated = await settingsMutations.update({ dailyTemplateRundownId: TEMPLATE_ID })
		assert.equal(updated.error, undefined)
		assert.equal(updated.result?.dailyTemplateRundownId, TEMPLATE_ID)
	})

	it('still rejects an explicitly selected missing daily template', async () => {
		const created = await settingsMutations.create({})
		assert.equal(created.error, undefined)
		const updated = await settingsMutations.update({ dailyTemplateRundownId: 'missing-template' })
		assert.match(updated.error?.message ?? '', /does not exist/)
	})
})

describe('settings showPartScriptExcerpt (site default is boolean only)', () => {
	beforeEach(cleanup)
	afterEach(cleanup)

	it("coerces a 'full' string to the boolean excerpt default; full text is per-account only", async () => {
		await settingsMutations.create({ coreUrl: '127.0.0.1' })
		const updated = await settingsMutations.update({
			showPartScriptExcerpt: 'full' as unknown as boolean
		})
		assert.equal(updated.result?.showPartScriptExcerpt, true)
		const off = await settingsMutations.update({ showPartScriptExcerpt: false })
		assert.equal(off.result?.showPartScriptExcerpt, false)
	})
})
