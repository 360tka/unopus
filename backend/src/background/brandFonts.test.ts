import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { describeBrandFonts, findBrandFontFile, resolveBrandFontDirs } from './brandFonts.js'

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'brand-fonts-'))
}

describe('brand fonts', () => {
	it('finds whitelisted files in a flat folder', () => {
		const dir = tmpDir()
		fs.writeFileSync(path.join(dir, 'Diform-Bold.woff2'), 'x')
		assert.equal(findBrandFontFile('Diform-Bold.woff2', [dir]), path.join(dir, 'Diform-Bold.woff2'))
	})

	it('finds files in the sofie-demo-assets <Family>/WOFF2 layout', () => {
		const dir = tmpDir()
		fs.mkdirSync(path.join(dir, 'Bauplan', 'WOFF2'), { recursive: true })
		const file = path.join(dir, 'Bauplan', 'WOFF2', 'Bauplan-Heavy.woff2')
		fs.writeFileSync(file, 'x')
		assert.equal(findBrandFontFile('Bauplan-Heavy.woff2', [dir]), file)
	})

	it('first directory wins', () => {
		const a = tmpDir()
		const b = tmpDir()
		fs.writeFileSync(path.join(a, 'Diform-Regular.woff2'), 'a')
		fs.writeFileSync(path.join(b, 'Diform-Regular.woff2'), 'b')
		assert.equal(
			findBrandFontFile('Diform-Regular.woff2', [a, b]),
			path.join(a, 'Diform-Regular.woff2')
		)
	})

	it('refuses anything outside the whitelist, including traversal', () => {
		const dir = tmpDir()
		fs.writeFileSync(path.join(dir, 'secret.txt'), 'x')
		for (const name of [
			'secret.txt',
			'../secret.txt',
			'..%2Fsecret.txt',
			'toString',
			'__proto__'
		]) {
			assert.equal(findBrandFontFile(name, [dir]), undefined, name)
		}
	})

	it('BRAND_FONTS_DIR is searched first', () => {
		const dir = tmpDir()
		const prev = process.env.BRAND_FONTS_DIR
		process.env.BRAND_FONTS_DIR = dir
		try {
			assert.equal(resolveBrandFontDirs()[0], path.resolve(dir))
			assert.match(describeBrandFonts(), /not found|files found/)
		} finally {
			if (prev === undefined) delete process.env.BRAND_FONTS_DIR
			else process.env.BRAND_FONTS_DIR = prev
		}
	})
})
