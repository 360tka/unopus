import {
	DBSettings,
	IpcOperationType,
	ApplicationSettings,
	MutationApplicationSettingsCreate,
	MutationApplicationSettingsUpdate,
	MutationTypeManifestCreate,
	type PieceVolumeOverride,
	TypeManifest,
	TypeManifestEntity
} from '../interfaces'
import { db } from '../db'
import { defaultRundownManifest, loadTypeManifestsFromAssets, TYPE_MANIFESTS } from '../manifest'
import {
	insertTypeManifest,
	updateTypeManifest,
	deleteTypeManifest,
	inTransaction,
	assignMissingInstanceIds,
	mutations as typeManifestMutations
} from './typeManifests'
import type { SettingsAck } from './api'
import { mutations as rundownMutations } from './rundowns'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import { liveSocketRole } from '../auth/authStore'
import {
	bindPieceVolumeDefaults,
	dropInertPieceVolumeDefaults,
	readPieceManifestInstances,
	readPieceVolumeDefaults
} from '../pieceVolumeDefaultsStore'
import { isValidHttpUrl, isValidPreviewBaseUrl, normalizeBaseUrl } from '../settingsResolver'
import {
	DEFAULT_DAILY_CLONE_TIMEZONE,
	isValidDailyCloneTime,
	isValidIanaTimeZone
} from '../dailyGenerationTime'
import { DEFAULT_SCRIPT_CPS, normalizeScriptCps } from '../scriptReadingTime'
import { normalizePieceVolumeDefaults } from '../pieceVolumeDefaults'
import type { IluDurationMode } from '../interfaces'

/**
 * Normalize editor settings to valid ranges and defaults.
 */
function normalizeEditorSettings(settings: ApplicationSettings): ApplicationSettings {
	const normalized: ApplicationSettings = { ...settings }

	if (normalized.scriptCps !== undefined && normalized.scriptCps !== null) {
		normalized.scriptCps = normalizeScriptCps(Number(normalized.scriptCps))
	} else {
		normalized.scriptCps = DEFAULT_SCRIPT_CPS
	}

	const mode = normalized.iluDurationMode
	if (mode !== 'auto' && mode !== 'manual') {
		normalized.iluDurationMode = 'auto'
	} else {
		normalized.iluDurationMode = mode as IluDurationMode
	}

	normalized.skipStatusUnlessEditorChecked = normalized.skipStatusUnlessEditorChecked !== false
	normalized.requireEditorCheckForAir = Boolean(normalized.requireEditorCheckForAir)
	normalized.ignoreCoreContentStatus = Boolean(normalized.ignoreCoreContentStatus)
	normalized.showPartScriptExcerpt = normalized.showPartScriptExcerpt !== false
	normalized.pieceVolumeDefaults = normalizePieceVolumeDefaults(normalized.pieceVolumeDefaults)

	return normalized
}

/**
 * Validate daily template settings (timezone, time format, template existence).
 */
async function validateDailyTemplateSettings(
	settings: ApplicationSettings,
	{ strictTemplateId = false }: { strictTemplateId?: boolean } = {}
): Promise<{ error?: Error; normalized: ApplicationSettings }> {
	const normalized: ApplicationSettings = normalizeEditorSettings({ ...settings })

	const trimmedTimezone = normalized.dailyCloneTimezone?.trim()
	if (!trimmedTimezone) {
		normalized.dailyCloneTimezone = DEFAULT_DAILY_CLONE_TIMEZONE
	} else if (!isValidIanaTimeZone(trimmedTimezone)) {
		return {
			error: new Error(
				`Invalid dailyCloneTimezone "${normalized.dailyCloneTimezone}" — must be a valid IANA time zone`
			),
			normalized
		}
	} else {
		normalized.dailyCloneTimezone = trimmedTimezone
	}

	if (normalized.dailyCloneTime !== undefined && normalized.dailyCloneTime !== '') {
		const trimmed = normalized.dailyCloneTime.trim()
		if (!isValidDailyCloneTime(trimmed)) {
			return {
				error: new Error(
					`Invalid dailyCloneTime "${normalized.dailyCloneTime}" — expected HH:mm (00:00–23:59)`
				),
				normalized
			}
		}
		normalized.dailyCloneTime = trimmed
	} else if (normalized.dailyCloneTime === '') {
		normalized.dailyCloneTime = undefined
	}

	if (normalized.dailyCloneWeekdays !== undefined) {
		if (!Array.isArray(normalized.dailyCloneWeekdays)) {
			return {
				error: new Error('Invalid dailyCloneWeekdays — expected an array of ISO weekdays 1–7'),
				normalized
			}
		}
		const weekdays = [...new Set(normalized.dailyCloneWeekdays.map(Number))].sort((a, b) => a - b)
		if (weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
			return {
				error: new Error('Invalid dailyCloneWeekdays — expected integers 1–7 (Monday–Sunday)'),
				normalized
			}
		}
		normalized.dailyCloneWeekdays = weekdays
	}

	for (const key of ['dailyClonePastDays', 'dailyCloneAheadDays'] as const) {
		const value = normalized[key]
		if (value === undefined || value === null) {
			delete normalized[key]
			continue
		}
		const num = Number(value)
		if (!Number.isInteger(num) || num < 0 || num > 30) {
			return {
				error: new Error(`Invalid ${key} "${value}" — expected an integer 0–30`),
				normalized
			}
		}
		if (num === 0) {
			delete normalized[key]
		} else {
			normalized[key] = num
		}
	}

	const templateId = normalized.dailyTemplateRundownId?.trim()
	if (templateId) {
		const { result, error } = await rundownMutations.readOne(templateId)
		if (error || !result || !result.isTemplate) {
			if (strictTemplateId) {
				if (error || !result) {
					return {
						error: new Error(`dailyTemplateRundownId "${templateId}" does not exist`),
						normalized
					}
				}
				return {
					error: new Error(
						`dailyTemplateRundownId "${templateId}" must reference a template rundown (isTemplate=true)`
					),
					normalized
				}
			}
			normalized.dailyTemplateRundownId = undefined
		} else {
			normalized.dailyTemplateRundownId = templateId
		}
	} else {
		normalized.dailyTemplateRundownId = undefined
	}

	return { normalized }
}

export const mutations = {
	async create(
		payload: MutationApplicationSettingsCreate
	): Promise<{ result?: ApplicationSettings; error?: Error }> {
		const { error: validationError, normalized } = await validateDailyTemplateSettings(
			payload as ApplicationSettings,
			{
				strictTemplateId: true
			}
		)
		if (validationError) {
			return { error: validationError }
		}

		// Normalise only: eligibility (known piece type with a numeric `volume` field) is applied
		// at use time, so stale ids stay inert instead of being pruned by a manifest read here.
		const document = {
			...normalized,
			pieceVolumeDefaults: normalizePieceVolumeDefaults(normalized.pieceVolumeDefaults)
		}

		try {
			const stmt = db.prepare(`
				INSERT INTO settings (id,document)
				VALUES ('settings',json(?));
			`)

			const result = stmt.run(JSON.stringify(document))
			if (result.changes === 0) throw new Error('No rows were inserted')

			return this.read()
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async read(): Promise<{ result?: ApplicationSettings; error?: Error }> {
		try {
			const stmt = db.prepare(`
				SELECT *
				FROM settings
				WHERE id = 'settings'
				LIMIT 1;
			`)

			const result = stmt.get() as DBSettings | undefined

			if (result) {
				const parsed = JSON.parse(result.document) as ApplicationSettings
				const { error: validationError, normalized } = await validateDailyTemplateSettings(parsed)
				// Non-strict: dangling template ids are cleared; only time/timezone errors surface.
				if (validationError) {
					return { error: validationError }
				}
				if (!parsed.dailyCloneTimezone && normalized.dailyCloneTimezone) {
					db.prepare(
						`
						UPDATE settings
						SET document = (SELECT json_patch(settings.document, json(?)) FROM settings WHERE id = 'settings')
						WHERE id = 'settings'
					`
					).run(JSON.stringify({ dailyCloneTimezone: normalized.dailyCloneTimezone }))
				}
				return {
					result: normalized
				}
			} else {
				return {}
			}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	async update(
		payload: MutationApplicationSettingsUpdate
	): Promise<{ result?: ApplicationSettings; error?: Error }> {
		const { result: existing } = await this.readRaw()
		const merged: ApplicationSettings = {
			...(existing ?? {}),
			...(payload as ApplicationSettings)
		}

		const explicitTemplateId = Object.prototype.hasOwnProperty.call(
			payload,
			'dailyTemplateRundownId'
		)
		const { error: validationError, normalized } = await validateDailyTemplateSettings(merged, {
			strictTemplateId: explicitTemplateId
		})
		if (validationError) {
			return { error: validationError }
		}

		// Absent field = leave stored overrides untouched; present = replaced wholesale (see UPDATE below).
		const hasVolumeDefaults = Object.prototype.hasOwnProperty.call(payload, 'pieceVolumeDefaults')

		const update: ApplicationSettings = {
			...(payload as ApplicationSettings),
			scriptCps: normalized.scriptCps,
			iluDurationMode: normalized.iluDurationMode,
			showPartScriptExcerpt: normalized.showPartScriptExcerpt,
			pieceVolumeDefaults: hasVolumeDefaults
				? normalizePieceVolumeDefaults(payload.pieceVolumeDefaults)
				: undefined,
			skipStatusUnlessEditorChecked: normalized.skipStatusUnlessEditorChecked,
			requireEditorCheckForAir: normalized.requireEditorCheckForAir,
			ignoreCoreContentStatus: normalized.ignoreCoreContentStatus,
			dailyCloneTimezone: normalized.dailyCloneTimezone,
			dailyCloneTime: normalized.dailyCloneTime,
			dailyTemplateRundownId: normalized.dailyTemplateRundownId,
			dailyCloneWeekdays: normalized.dailyCloneWeekdays
		}

		if (update.previewBaseUrl !== undefined && update.previewBaseUrl !== '') {
			const normalizedUrl = normalizeBaseUrl(update.previewBaseUrl)
			if (!isValidPreviewBaseUrl(normalizedUrl)) {
				return {
					error: new Error(
						'Preview base URL must be a valid http(s) URL or a same-origin path such as /demo-assets or gfx/'
					)
				}
			}
			update.previewBaseUrl = normalizedUrl
		}

		if (update.gfxEditorBaseUrl !== undefined && update.gfxEditorBaseUrl !== '') {
			const normalizedUrl = normalizeBaseUrl(update.gfxEditorBaseUrl)
			if (!isValidHttpUrl(normalizedUrl)) {
				return {
					error: new Error('GFX editor URL must be a valid http(s) URL')
				}
			}
			update.gfxEditorBaseUrl = normalizedUrl
		}

		if (update.whisperUrl !== undefined && update.whisperUrl !== '') {
			const normalizedUrl = normalizeBaseUrl(update.whisperUrl)
			if (!isValidHttpUrl(normalizedUrl)) {
				return {
					error: new Error('Whisper URL must be a valid http(s) URL')
				}
			}
			update.whisperUrl = normalizedUrl
		}

		const previousTimezone = existing?.dailyCloneTimezone?.trim() || DEFAULT_DAILY_CLONE_TIMEZONE
		const nextTimezone = normalized.dailyCloneTimezone?.trim() || DEFAULT_DAILY_CLONE_TIMEZONE
		const templateId = normalized.dailyTemplateRundownId?.trim()

		try {
			// One statement: patch the other fields, then replace the volume map wholesale with
			// json_set (json_patch would deep-merge it). No prior read decides what gets removed.
			const patchedDocument = `(SELECT json_patch(settings.document, json(?)) FROM settings WHERE id = 'settings')`
			const stmt = db.prepare(`
				UPDATE settings
				SET document = ${
					hasVolumeDefaults
						? `json_set(${patchedDocument}, '$.pieceVolumeDefaults', json(?))`
						: patchedDocument
				}
				WHERE id = 'settings';
			`)

			// json_patch cannot remove keys with undefined — encode explicit clears as JSON null.
			const clearInheritedTemplateId =
				!explicitTemplateId &&
				Boolean(existing?.dailyTemplateRundownId && !normalized.dailyTemplateRundownId)
			const patch: Record<string, unknown> = { ...update }
			delete patch.pieceVolumeDefaults
			if (!explicitTemplateId) {
				delete patch.dailyTemplateRundownId
			}
			for (const key of [
				'dailyTemplateRundownId',
				'dailyCloneTime',
				'dailyCloneTimezone',
				'previewBaseUrl',
				'gfxEditorBaseUrl',
				'whisperUrl',
				'whisperLanguage',
				'ingestMediaRoot',
				'imeteoApiKey',
				'imeteoForecastDay'
			] as const) {
				if (key in payload && (payload[key] === undefined || payload[key] === '')) {
					patch[key] = null
				}
			}

			// A stale form can resubmit overrides for a Piece type that was deleted, or deleted and
			// recreated under the same id (a different instance). Keep only entries bound to the
			// CURRENT instance of a current Piece manifest; an unbound entry (legacy bare number) is
			// bound to it. A stale entry is ignored, so it leaves the current instance's stored override
			// as is; only an id absent from the submitted map is a removal. The manifest read and the
			// write share one transaction, and a read failure throws, failing the save (never wipes the map).
			inTransaction(() => {
				const params = [JSON.stringify(patch)]
				if (hasVolumeDefaults) {
					const instances = readPieceManifestInstances()
					const stored = readPieceVolumeDefaults()
					const kept: Record<string, PieceVolumeOverride> = {}
					for (const [id, entry] of Object.entries(update.pieceVolumeDefaults ?? {})) {
						if (!instances.has(id)) continue
						const current = instances.get(id)
						if (entry.instanceId !== undefined && entry.instanceId !== current) {
							if (stored[id] && stored[id].instanceId === current) kept[id] = stored[id]
							continue
						}
						kept[id] = current
							? { volume: entry.volume, instanceId: current }
							: { volume: entry.volume }
					}
					params.push(JSON.stringify(kept))
				}
				stmt.run(...params)
			})
			if (clearInheritedTemplateId && existing?.dailyTemplateRundownId) {
				db.prepare(
					`
					UPDATE settings
					SET document = json_remove(document, ?)
					WHERE id = 'settings' AND json_extract(document, ?) = ?
				`
				).run(
					'$.dailyTemplateRundownId',
					'$.dailyTemplateRundownId',
					existing.dailyTemplateRundownId
				)
			}

			if (templateId && previousTimezone !== nextTimezone) {
				const { reconcileForeignTimezoneInProgress } = await import('./dailyGeneration')
				reconcileForeignTimezoneInProgress(templateId, nextTimezone)
			}

			return this.read()
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	/** Raw read without validation (avoids recursion from validated read). */
	async readRaw(): Promise<{ result?: ApplicationSettings; error?: Error }> {
		try {
			const stmt = db.prepare(`
				SELECT *
				FROM settings
				WHERE id = 'settings'
				LIMIT 1;
			`)

			const result = stmt.get() as DBSettings | undefined
			if (result) {
				return { result: JSON.parse(result.document) as ApplicationSettings }
			}
			return {}
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
	},
	/**
	 * Reset type manifests. The transaction outcome (`error`) is separate from the post-commit settings
	 * read: if the reset committed but the read fails, `warning` is set and `error` is not.
	 */
	async reset(): Promise<ManifestWriteOutcome> {
		let usedStartupSnapshot: boolean
		try {
			usedStartupSnapshot = resetTypeManifestsToDefaults()
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
		return { ...(await this.readAfterCommit()), usedStartupSnapshot }
	},
	async reloadManifestsFromAssets(
		options?: ReloadTypeManifestsOptions
	): Promise<ManifestWriteOutcome> {
		try {
			upsertTypeManifestsFromAssets(options)
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
		return this.readAfterCommit()
	},
	async readAfterCommit(): Promise<{ result?: ApplicationSettings; warning?: string }> {
		const { result, error } = await this.read()
		return error
			? { warning: `Changes were saved, but settings could not be re-read: ${error.message}` }
			: { result }
	}
}

export interface ManifestWriteOutcome {
	/** Set only when the manifest transaction failed (and rolled back). */
	error?: Error
	result?: ApplicationSettings
	/** The transaction committed but a later read failed. */
	warning?: string
	usedStartupSnapshot?: boolean
}

export interface ReloadTypeManifestsOptions {
	/** When true, delete piece/part/segment types that are not present in /assets/ */
	removeOrphans?: boolean
}

function ackOf({ error, usedStartupSnapshot, warning }: ManifestWriteOutcome): SettingsAck {
	if (error) return { ok: false, error: error.message || 'Unknown error' }
	return {
		ok: true,
		...(usedStartupSnapshot ? { usedStartupSnapshot: true } : {}),
		...(warning ? { warning } : {})
	}
}

/**
 * Register Socket.IO handlers for settings CRUD operations.
 */
export function registerSettingsHandlers(socket: Socket, _io: Server) {
	socket.on('settings', async (action, payload, callback) => {
		if (action !== IpcOperationType.Read) {
			// Re-check the role at write time: the handshake role is stale after a demotion/deactivation.
			const sessionUser = (socket as AuthenticatedSocket).data.user
			const denied = forbidRundownMutation(liveSocketRole(sessionUser))
			if (denied) {
				callback(
					action === 'reset' || action === 'reloadManifests' ? ackOf({ error: denied }) : denied
				)
				return
			}
		}
		switch (action) {
			case IpcOperationType.Create:
				{
					const { result, error } = await mutations.create(payload)
					callback(result || error)
				}
				break
			case IpcOperationType.Read:
				{
					const { result, error } = await mutations.read()
					callback(result || error)
				}
				break
			case IpcOperationType.Update:
				{
					const { result, error } = await mutations.update(payload)
					callback(result || error)
				}
				break
			case 'reset':
				{
					callback(ackOf(await mutations.reset()))
				}
				break
			case 'reloadManifests':
				{
					callback(
						ackOf(
							await mutations.reloadManifestsFromAssets(
								payload as ReloadTypeManifestsOptions | undefined
							)
						)
					)
				}
				break
			default:
				callback(new Error(`Unknown operation type ${action}`))
		}
	})
}

const DEFAULT_SETTINGS: ApplicationSettings = {
	coreUrl: '127.0.0.1',
	corePort: 3000,
	dailyCloneTimezone: DEFAULT_DAILY_CLONE_TIMEZONE,
	scriptCps: DEFAULT_SCRIPT_CPS,
	iluDurationMode: 'auto',
	showPartScriptExcerpt: true,
	pieceVolumeDefaults: {},
	skipStatusUnlessEditorChecked: true,
	requireEditorCheckForAir: false,
	ignoreCoreContentStatus: false
}

/**
 * Seed the rundown manifest plus the given asset snapshot. Synchronous and transaction-free so a
 * caller can run it inside one `inTransaction`.
 */
function seedDefaultTypeManifests(assetManifests: TypeManifest[]): void {
	insertTypeManifest({
		id: 'rundown',
		entityType: TypeManifestEntity.Rundown,
		payload: defaultRundownManifest.payload
	})
	for (const typeManifest of assetManifests) insertTypeManifest(typeManifest)
}

/**
 * Update type manifests from bundled assets, optionally removing orphans. All writes (upserts and
 * orphan deletes with their override pruning) run in ONE transaction: any failure rolls back the lot.
 */
function upsertTypeManifestsFromAssets(options?: ReloadTypeManifestsOptions): void {
	// Always re-read JSON from disk so Settings → Reload picks up megarepo
	// asset edits without requiring a backend restart.
	const assetManifests = loadTypeManifestsFromAssets()
	const rundown = {
		id: defaultRundownManifest.id,
		entityType: TypeManifestEntity.Rundown,
		payload: defaultRundownManifest.payload
	}
	const keyOf = (m: { entityType: string; id: string }) => `${m.entityType}:${m.id}`

	inTransaction(() => {
		const existingList = (
			db.prepare(`SELECT id, entityType FROM typeManifests`).all() as Array<{
				id: string
				entityType: TypeManifestEntity
			}>
		).map((row) => ({ id: row.id, entityType: row.entityType }))
		const existingKeys = new Set(existingList.map(keyOf))

		// The rundown manifest is replaced wholesale from the bundled default.
		const upserts = [
			{ ...rundown, update: defaultRundownManifest },
			...assetManifests.map((m) => ({ ...m, update: m }))
		]
		for (const { update, ...manifest } of upserts) {
			if (existingKeys.has(keyOf(manifest))) {
				updateTypeManifest({ id: manifest.id, entityType: manifest.entityType, update })
			} else {
				insertTypeManifest(manifest as MutationTypeManifestCreate)
			}
		}

		if (options?.removeOrphans) {
			const assetKeys = new Set([keyOf(rundown), ...assetManifests.map(keyOf)])
			for (const existing of existingList) {
				if (!assetKeys.has(keyOf(existing))) deleteTypeManifest(existing)
			}
		}
	})
}

/**
 * Reset type manifests to the current asset files in ONE transaction: drop overrides that were
 * already inert (so rebinding can't revive them), delete, reseed (every type is
 * a NEW instance), then rebind the overrides of Piece ids that exist again (others are dropped). Any
 * failure rolls everything back. The assets are read once, up front, and that snapshot drives the
 * reseed.
 */
function resetTypeManifestsToDefaults(): boolean {
	let assetManifests: TypeManifest[]
	let usedStartupSnapshot = false
	try {
		assetManifests = loadTypeManifestsFromAssets()
	} catch (e) {
		// Live files unreadable/malformed: use the boot snapshot instead.
		console.warn('Reset: asset files unreadable, using the startup snapshot instead:', e)
		assetManifests = TYPE_MANIFESTS
		usedStartupSnapshot = true
	}
	inTransaction(() => {
		dropInertPieceVolumeDefaults()
		db.prepare(`DELETE FROM typeManifests`).run()
		seedDefaultTypeManifests(assetManifests)
		bindPieceVolumeDefaults()
	})
	return usedStartupSnapshot
}

/**
 * Initialize default settings and type manifests if they don't exist.
 */
export async function initializeDefaults() {
	const { result: settings } = await mutations.readRaw()
	if (!settings) {
		await mutations.create(DEFAULT_SETTINGS)
	}

	const { result: existingManifests } = await typeManifestMutations.read({})
	if (!Array.isArray(existingManifests) || existingManifests.length === 0) {
		inTransaction(() => seedDefaultTypeManifests(loadTypeManifestsFromAssets()))
	}

	// Idempotent upgrade, after seeding so an empty table can't drop bundled-id overrides:
	// instance ids for pre-instance rows, then bind legacy bare-number overrides to the
	// instance of their (current) Piece type; overrides with no Piece type are dropped.
	inTransaction(() => {
		assignMissingInstanceIds()
		bindPieceVolumeDefaults({ onlyUnbound: true })
	})
}
