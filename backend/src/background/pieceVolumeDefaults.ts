import { ManifestFieldType } from './interfaces'
import type { PayloadManifest, TypeManifest } from './interfaces'

/** Payload field id that carries a clip's playout volume (0–1). */
export const VOLUME_FIELD_ID = 'volume'
/** Used when neither a site override nor a manifest default exists. */
export const FALLBACK_CLIP_VOLUME = 1

export function isVolumeField(field: Pick<PayloadManifest, 'id' | 'type'>): boolean {
	return field.id === VOLUME_FIELD_ID && field.type === ManifestFieldType.Number
}

/** True when the piece type manifest exposes a numeric `volume` payload field. */
export function hasVolumeField(manifest: Pick<TypeManifest, 'payload'> | undefined | null): boolean {
	return (manifest?.payload ?? []).some(isVolumeField)
}

/**
 * Sanitise `ApplicationSettings.pieceVolumeDefaults`: keep only non-empty string keys
 * with finite numeric values, clamped to 0–1.
 */
export function normalizePieceVolumeDefaults(raw: unknown): Record<string, number> {
	const out: Record<string, number> = {}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		const id = key.trim()
		if (!id || typeof value !== 'number' || !Number.isFinite(value)) continue
		out[id] = Math.min(1, Math.max(0, value))
	}
	return out
}

/** Drop overrides for piece types that do not have a numeric `volume` field. */
export function filterToVolumePieceTypes(
	defaults: Record<string, number>,
	manifests: ReadonlyArray<Pick<TypeManifest, 'id' | 'payload'>>
): Record<string, number> {
	const out: Record<string, number> = {}
	for (const m of manifests) {
		if (m.id in defaults && hasVolumeField(m)) out[m.id] = defaults[m.id]
	}
	return out
}

/** Effective volume default for a piece type: site override, else manifest default, else 1. */
export function effectiveVolumeDefault(
	manifest: Pick<TypeManifest, 'id' | 'payload'>,
	overrides: Record<string, number> | undefined
): number {
	const override = overrides?.[manifest.id]
	if (typeof override === 'number') return override
	const field = manifest.payload.find(isVolumeField)
	return typeof field?.default === 'number' ? field.default : FALLBACK_CLIP_VOLUME
}

/**
 * Payload defaults for a new piece of this type: manifest `default`s, with the
 * `volume` default replaced by the site-wide override when set.
 */
export function payloadDefaultsForManifest(
	manifest: Pick<TypeManifest, 'id' | 'payload'> | undefined,
	overrides: Record<string, number> | undefined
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
