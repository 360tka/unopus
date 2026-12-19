import {
	DBSettings,
	IpcOperationType,
	ApplicationSettings,
	MutationApplicationSettingsCreate,
	MutationApplicationSettingsUpdate,
	TypeManifestEntity
} from '../interfaces'
import { db } from '../db'
import { defaultRundownManifest, loadTypeManifestsFromAssets, TYPE_MANIFESTS } from '../manifest'
import { inTransaction, mutations as typeManifestMutations } from './typeManifests'
import { mutations as rundownMutations } from './rundowns'
import { Server, Socket } from 'socket.io'
import type { AuthenticatedSocket } from '../auth/socketAuth'
import { forbidRundownMutation } from '../auth/roles'
import { liveSocketRole } from '../auth/authStore'
import { readPieceManifestIds, retainPieceVolumeDefaults } from '../pieceVolumeDefaultsStore'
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
			payload,
			{ strictTemplateId: true }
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
				const { error: validationError, normalized } =
					await validateDailyTemplateSettings(parsed)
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
			...payload
		}

		const explicitTemplateId = Object.prototype.hasOwnProperty.call(
			payload,
			'dailyTemplateRundownId'
		)
		const { error: validationError, normalized } = await validateDailyTemplateSettings(
			merged,
			{ strictTemplateId: explicitTemplateId }
		)
		if (validationError) {
			return { error: validationError }
		}

		// Absent field = leave stored overrides untouched; present = replaced wholesale (see UPDATE below).
		const hasVolumeDefaults = Object.prototype.hasOwnProperty.call(payload, 'pieceVolumeDefaults')

		const update: ApplicationSettings = {
			...payload,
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

		const previousTimezone =
			existing?.dailyCloneTimezone?.trim() || DEFAULT_DAILY_CLONE_TIMEZONE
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
				!explicitTemplateId && Boolean(existing?.dailyTemplateRundownId && !normalized.dailyTemplateRundownId)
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

			// A stale form can resubmit overrides whose Piece type was deleted meanwhile (which retired
			// them); keep only ids that are current Piece manifests. The manifest read and the write
			// share one transaction, and a read failure throws, failing the save (never wipes the map).
			inTransaction(() => {
				const params = [JSON.stringify(patch)]
				if (hasVolumeDefaults) {
					const ids = readPieceManifestIds()
					const kept = Object.fromEntries(
						Object.entries(update.pieceVolumeDefaults ?? {}).filter(([id]) => ids.has(id))
					)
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
	async reset(): Promise<{ result?: ApplicationSettings; error?: Error }> {
		try {
			await resetTypeManifestsToDefaults()
		} catch (e) {
			console.error(e)
			return { error: e as Error }
		}
		return await this.read()
	},
	async reloadManifestsFromAssets(
		options?: ReloadTypeManifestsOptions
	): Promise<{ result?: ApplicationSettings; error?: Error }> {
		await upsertTypeManifestsFromAssets(options)
		return await this.read()
	}
}

export interface ReloadTypeManifestsOptions {
	/** When true, delete piece/part/segment types that are not present in /assets/ */
	removeOrphans?: boolean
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
				callback(denied)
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
					const { result, error } = await mutations.reset()
					callback(result || error)
				}
				break
			case 'reloadManifests':
				{
					const { result, error } = await mutations.reloadManifestsFromAssets(
						payload as ReloadTypeManifestsOptions | undefined
					)
					callback(result || error)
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
 * Delete all type manifests and, in the same transaction, retire overrides for Piece ids the
 * reseed will not recreate. The keep-set is the bundled Piece ids (known without a DB read), so a
 * failed read or seed can neither erase bundled overrides nor leave custom-id ones behind.
 */
function deleteAllTypeManifests(keepPieceIds: ReadonlySet<string>): void {
	inTransaction(() => {
		db.prepare(`DELETE FROM typeManifests`).run()
		retainPieceVolumeDefaults(keepPieceIds)
	})
}

/**
 * Seed default type manifests from bundled assets.
 */
async function seedDefaultTypeManifests(): Promise<void> {
	const { error: rundownError } = await typeManifestMutations.create({
		id: 'rundown',
		entityType: TypeManifestEntity.Rundown,
		payload: defaultRundownManifest.payload
	})
	if (rundownError) {
		console.error('Failed to seed rundown typeManifest:', rundownError)
		throw rundownError
	}

	for (const typeManifest of TYPE_MANIFESTS) {
		const { error } = await typeManifestMutations.create(typeManifest)
		if (error) {
			console.error(
				`Failed to seed typeManifest ${typeManifest.entityType}/${typeManifest.id}:`,
				error
			)
			throw error
		}
	}
}

/**
 * Update type manifests from bundled assets, optionally removing orphans.
 */
async function upsertTypeManifestsFromAssets(
	options?: ReloadTypeManifestsOptions
): Promise<void> {
	// Always re-read JSON from disk so Settings → Reload picks up megarepo
	// asset edits without requiring a backend restart.
	const assetManifests = loadTypeManifestsFromAssets()

	const { result: existingManifests } = await typeManifestMutations.read({})
	const existingList = Array.isArray(existingManifests) ? existingManifests : []
	const existingKeys = new Set(
		existingList.map((manifest) => `${manifest.entityType}:${manifest.id}`)
	)

	const assetKeys = new Set<string>([
		`${TypeManifestEntity.Rundown}:${defaultRundownManifest.id}`,
		...assetManifests.map((manifest) => `${manifest.entityType}:${manifest.id}`)
	])

	const rundownKey = `${TypeManifestEntity.Rundown}:${defaultRundownManifest.id}`
	if (existingKeys.has(rundownKey)) {
		const { error: rundownUpdateError } = await typeManifestMutations.update({
			id: defaultRundownManifest.id,
			entityType: TypeManifestEntity.Rundown,
			update: defaultRundownManifest
		})
		if (rundownUpdateError) {
			console.error('Failed to update rundown typeManifest:', rundownUpdateError)
			throw rundownUpdateError
		}
	} else {
		const { error: rundownCreateError } = await typeManifestMutations.create({
			id: defaultRundownManifest.id,
			entityType: TypeManifestEntity.Rundown,
			payload: defaultRundownManifest.payload
		})
		if (rundownCreateError) {
			console.error('Failed to create rundown typeManifest:', rundownCreateError)
			throw rundownCreateError
		}
	}

	for (const typeManifest of assetManifests) {
		const key = `${typeManifest.entityType}:${typeManifest.id}`
		if (existingKeys.has(key)) {
			const { error } = await typeManifestMutations.update({
				id: typeManifest.id,
				entityType: typeManifest.entityType,
				update: typeManifest
			})
			if (error) {
				console.error(`Failed to update typeManifest ${key}:`, error)
				throw error
			}
		} else {
			const { error } = await typeManifestMutations.create(typeManifest)
			if (error) {
				console.error(`Failed to create typeManifest ${key}:`, error)
				throw error
			}
		}
	}

	if (options?.removeOrphans) {
		for (const existing of existingList) {
			const key = `${existing.entityType}:${existing.id}`
			if (assetKeys.has(key)) continue
			const { error } = await typeManifestMutations.delete({
				id: existing.id,
				entityType: existing.entityType
			})
			if (error) {
				console.error(`Failed to delete orphan typeManifest ${key}:`, error)
				throw error
			}
		}
	}
}

/**
 * Reset type manifests to bundled defaults (delete all, then seed).
 */
async function resetTypeManifestsToDefaults(): Promise<void> {
	deleteAllTypeManifests(
		new Set(
			TYPE_MANIFESTS.filter((m) => m.entityType === TypeManifestEntity.Piece).map((m) => m.id)
		)
	)
	await seedDefaultTypeManifests()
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
	if (Array.isArray(existingManifests) && existingManifests.length > 0) {
		return
	}

	await seedDefaultTypeManifests()
}
