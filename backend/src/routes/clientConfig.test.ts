import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
// Initialize db first (tsx CJS circular-import safety, as in coreDiagnostics.test).
import '../background/db.js'
import { parsePosthogConfig, resetPosthogConfigForTests } from '../background/posthogConfig.js'

const noWarn = () => undefined

describe('parsePosthogConfig', () => {
	it('is disabled when POSTHOG_KEY is unset or blank', () => {
		assert.equal(parsePosthogConfig({}, noWarn), null)
		assert.equal(parsePosthogConfig({ POSTHOG_KEY: '  ', POSTHOG_API_HOST: 'http://x' }, noWarn), null)
	})

	it('is disabled (with a warning) when the key is set without an API host', () => {
		const warnings: string[] = []
		assert.equal(parsePosthogConfig({ POSTHOG_KEY: 'phc_x' }, (m) => warnings.push(m)), null)
		assert.equal(warnings.length, 1)
	})

	it('parses the full contract', () => {
		const cfg = parsePosthogConfig(
			{
				POSTHOG_KEY: 'phc_x',
				POSTHOG_API_HOST: 'http://10.0.0.1:3020',
				POSTHOG_UI_HOST: 'https://eu.posthog.com',
				POSTHOG_MASK_TEXT: 'TRUE',
				POSTHOG_ENVIRONMENT: 'prod',
				POSTHOG_SERVER_API_HOST: 'http://internal:8000'
			},
			noWarn
		)
		assert.deepEqual(cfg?.client, {
			key: 'phc_x',
			apiHost: 'http://10.0.0.1:3020',
			uiHost: 'https://eu.posthog.com',
			maskText: true,
			environment: 'prod'
		})
		assert.equal(cfg?.server.host, 'http://internal:8000')
	})

	it('defaults server host to the API host and maskText to false', () => {
		const cfg = parsePosthogConfig({ POSTHOG_KEY: 'k', POSTHOG_API_HOST: 'http://h' }, noWarn)
		assert.equal(cfg?.server.host, 'http://h')
		assert.equal(cfg?.client.maskText, false)
		assert.equal(cfg?.client.uiHost, undefined)
	})
})

describe('GET /api/client-config', () => {
	it('is public, returns { posthog: null } when disabled and only browser-safe keys when enabled', async () => {
		const { default: express } = await import('express')
		const http = await import('node:http')
		const { registerConfigRoutes } = await import('./config.js')
		const app = express()
		registerConfigRoutes(app)
		const server = http.createServer(app)
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
		const { port } = server.address() as import('net').AddressInfo
		const url = `http://127.0.0.1:${port}/api/client-config`
		const saved = { ...process.env }
		try {
			delete process.env.POSTHOG_KEY
			resetPosthogConfigForTests()
			let res = await fetch(url)
			assert.equal(res.status, 200)
			assert.deepEqual(await res.json(), { posthog: null })

			process.env.POSTHOG_KEY = 'phc_x'
			process.env.POSTHOG_API_HOST = 'http://10.0.0.1:3020'
			process.env.POSTHOG_SERVER_API_HOST = 'http://internal:8000'
			delete process.env.POSTHOG_MASK_TEXT
			delete process.env.POSTHOG_UI_HOST
			delete process.env.POSTHOG_ENVIRONMENT
			resetPosthogConfigForTests()
			res = await fetch(url)
			assert.deepEqual(await res.json(), {
				posthog: { key: 'phc_x', apiHost: 'http://10.0.0.1:3020', maskText: false }
			})
		} finally {
			process.env = saved
			resetPosthogConfigForTests()
			await new Promise((r) => server.close(r))
		}
	})
})
