import { ManifestFieldType } from './interfaces'
import type { PayloadManifest, PieceVolumeOverride, TypeManifest } from './interfaces'

/** Payload field id that carries a clip's playout volume (0–1). */
export const VOLUME_FIELD_ID = 'volume'
/** Used when neither a site override nor a manifest default exists. */
export const FALLBACK_CLIP_VOLUME = 1

export function isVolumeField(field: Pick<PayloadManifest, 'id' | 'type'>): boolean {
	return field.id === VOLUME_FIELD_ID && field.type === ManifestFieldType.Number
}

/** True when the piece type manifest exposes a numeric `volume` payload field. */
export function hasVolumeField(
	manifest: Pick<TypeManifest, 'payload'> | undefined | null
): boolean {
	return (manifest?.payload ?? []).some(isVolumeField)
}

/**
 * Sanitise `ApplicationSettings.pieceVolumeDefaults`: keep only non-empty string keys with a finite
 * volume (clamped to 0–1). Accepts `{ volume, instanceId }` entries and the legacy bare number
 * (which becomes an unbound `{ volume }` entry).
 */
export function normalizePieceVolumeDefaults(raw: unknown): Record<string, PieceVolumeOverride> {
	const out: Record<string, PieceVolumeOverride> = {}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		const id = key.trim()
		if (!id) continue
		const entry =
			value && typeof value === 'object'
				? (value as { volume?: unknown; instanceId?: unknown })
				: { volume: value }
		if (typeof entry.volume !== 'number' || !Number.isFinite(entry.volume)) continue
		const volume = Math.min(1, Math.max(0, entry.volume))
		out[id] =
			typeof entry.instanceId === 'string' && entry.instanceId
				? { volume, instanceId: entry.instanceId }
				: { volume }
	}
	return out
}

/**
 * The site override volume that applies to this manifest instance, if any. Bound entries apply only
 * to the instance they were set for; unbound (legacy) entries apply to any instance of the id.
 */
export function overrideVolumeFor(
	manifest: Pick<TypeManifest, 'id' | 'instanceId'>,
	overrides: Record<string, PieceVolumeOverride> | undefined
): number | undefined {
	const override = overrides?.[manifest.id] as PieceVolumeOverride | number | undefined
	if (typeof override === 'number')
		// legacy bare number: unbound, clamped like normalized ones
		return Number.isFinite(override) ? Math.min(1, Math.max(0, override)) : undefined
	if (!override || typeof override.volume !== 'number') return undefined
	if (override.instanceId !== undefined && override.instanceId !== manifest.instanceId)
		return undefined
	return override.volume
}

/** Effective volume default for a piece type: site override, else manifest default, else 1. */
export function effectiveVolumeDefault(
	manifest: Pick<TypeManifest, 'id' | 'payload' | 'instanceId'>,
	overrides: Record<string, PieceVolumeOverride> | undefined
): number {
	const override = overrideVolumeFor(manifest, overrides)
	if (override !== undefined) return override
	const field = manifest.payload.find(isVolumeField)
	return typeof field?.default === 'number' ? field.default : FALLBACK_CLIP_VOLUME
}

/**
 * Payload defaults for a new piece of this type: manifest `default`s, with the
 * `volume` default replaced by the site-wide override when set.
 */
export function payloadDefaultsForManifest(
	manifest: Pick<TypeManifest, 'id' | 'payload' | 'instanceId'> | undefined,
	overrides: Record<string, PieceVolumeOverride> | undefined
): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {}
	for (const field of manifest?.payload ?? []) {
		if (isVolumeField(field) && manifest) {
			out[field.id] = effectiveVolumeDefault(manifest, overrides)
		} else if (field.default !== undefined) {
			out[field.id] = field.default
		}
	}
	return out
}

/** True when a new piece needs the site volume overrides: numeric `volume` field and no caller-supplied volume. */
export function needsVolumeOverrides(
	manifest: Pick<TypeManifest, 'payload'> | undefined | null,
	callerPayload: Record<string, unknown> | undefined
): boolean {
	return hasVolumeField(manifest) && callerPayload?.[VOLUME_FIELD_ID] === undefined
}
