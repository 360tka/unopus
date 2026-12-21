/**
 * Expand the weather piece's `cities` JSON into the flat per-region keys
 * gfx/pocasie.html reads (`BA_temp`, `BA_name`, `BA_delay`, `BA_img`).
 * On air the blueprint does this (graphics.ts, gfx/pocasie branch); the
 * preview sends the payload straight to the template, so it must do it too.
 */
export function expandWeatherCities(cities: unknown): Record<string, unknown> {
	let rows: unknown = cities
	if (typeof rows === 'string') {
		try {
			rows = JSON.parse(rows)
		} catch {
			return {}
		}
	}
	if (!Array.isArray(rows)) return {}

	const flat: Record<string, unknown> = {}
	for (const row of rows) {
		if (!row || typeof row !== 'object') continue
		const entry = row as Record<string, unknown>
		let region = typeof entry.region === 'string' ? entry.region.trim().toUpperCase() : ''
		// Banská Bystrica was briefly mis-labeled MM — the template card is BB.
		if (region === 'MM') region = 'BB'
		if (!region) continue
		if (entry.temp !== undefined) flat[`${region}_temp`] = entry.temp
		if (entry.name !== undefined) flat[`${region}_name`] = entry.name
		if (entry.delay !== undefined) flat[`${region}_delay`] = entry.delay
		const image = entry.image ?? (typeof entry.condition === 'string' ? entry.condition : undefined)
		if (image !== undefined) flat[`${region}_img`] = image
	}
	return flat
}
