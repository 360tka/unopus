type Payload = Record<string, unknown>

/**
 * An existing piece with no stored volume only shows the effective default in the form; the form
 * value is just the manifest seed. If the user never touched the field, drop `volume` from the
 * submitted payload so an unrelated save preserves absence. Edited values (incl. 0) and stored
 * values are kept.
 */
export function omitUntouchedVolume(
	merged: Payload,
	stored: Payload | undefined,
	volumeTouched: boolean
): Payload {
	if (stored?.volume !== undefined || volumeTouched || !('volume' in merged)) return merged
	const rest = { ...merged }
	delete rest.volume
	return rest
}
