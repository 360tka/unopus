import fsSync from 'node:fs'
import path from 'path'
import process from 'node:process'
import { getDemoAssetsRepoRoot, getIngestMediaRoot } from './media.js'

/**
 * 360tka brand fonts (Bauplan + Diform) are commercially licensed, so they are
 * never committed to this public repository nor baked into its Docker image.
 * Each installation supplies its own licensed copies at runtime; the UI falls
 * back to the system font stack when they are missing.
 */

/** Subfolder under the ingest media root (the NAS share) holding the font files. */
export const BRAND_FONTS_INGEST_SUBDIR = 'brand-fonts'

/** The only files `/brand-fonts/:file` will ever serve (also blocks path traversal). */
export const BRAND_FONT_FILES: Record<string, string> = {
	'Bauplan-Regular.woff2': 'Bauplan',
	'Bauplan-Heavy.woff2': 'Bauplan',
	'Diform-Regular.woff2': 'Diform',
	'Diform-RegularItalic.woff2': 'Diform',
	'Diform-Bold.woff2': 'Diform'
}

/**
 * Ordered directories searched for brand fonts — first hit wins per file.
 *
 * 1. `BRAND_FONTS_DIR` env (explicit bind mount)
 * 2. `{INGEST_MEDIA_ROOT}/brand-fonts/` (copy the files onto the NAS share)
 * 3. sofie-demo-assets `fonts/` or older `public/fonts/` (megarepo dev, or a
 *    `DEMO_ASSETS_ROOT` mount)
 */
export function resolveBrandFontDirs(): string[] {
	const dirs: string[] = []
	const add = (candidate: string | undefined) => {
		const trimmed = candidate?.trim()
		if (!trimmed) {
			return
		}
		const resolved = path.resolve(trimmed)
		if (!dirs.includes(resolved) && fsSync.existsSync(resolved)) {
			dirs.push(resolved)
		}
	}
	add(process.env.BRAND_FONTS_DIR)
	add(path.join(getIngestMediaRoot(), BRAND_FONTS_INGEST_SUBDIR))
	const demoAssets = getDemoAssetsRepoRoot()
	if (demoAssets) {
		add(path.join(demoAssets, 'fonts'))
		add(path.join(demoAssets, 'public', 'fonts'))
	}
	return dirs
}

/**
 * Absolute path of a whitelisted brand font file, or undefined.
 * Accepts a flat folder (`Diform-Bold.woff2`) or the sofie-demo-assets layout
 * (`Diform/WOFF2/Diform-Bold.woff2`).
 */
export function findBrandFontFile(
	fileName: string,
	dirs: string[] = resolveBrandFontDirs()
): string | undefined {
	const family = Object.prototype.hasOwnProperty.call(BRAND_FONT_FILES, fileName)
		? BRAND_FONT_FILES[fileName]
		: undefined
	if (!family) {
		return undefined
	}
	for (const dir of dirs) {
		for (const candidate of [path.join(dir, fileName), path.join(dir, family, 'WOFF2', fileName)]) {
			if (fsSync.existsSync(candidate)) {
				return candidate
			}
		}
	}
	return undefined
}

/** One-line startup summary so ops can tell whether brand fonts are live. */
export function describeBrandFonts(): string {
	const dirs = resolveBrandFontDirs()
	const found = Object.keys(BRAND_FONT_FILES).filter((f) => findBrandFontFile(f, dirs))
	if (found.length === 0) {
		return `Brand fonts: not found (UI uses system fonts). Put licensed Bauplan/Diform .woff2 files in {INGEST_MEDIA_ROOT}/${BRAND_FONTS_INGEST_SUBDIR}/ or set BRAND_FONTS_DIR.`
	}
	return `Brand fonts: ${found.length}/${Object.keys(BRAND_FONT_FILES).length} files found (searched: ${dirs.join(', ')})`
}
