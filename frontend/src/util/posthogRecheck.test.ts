import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recheckPosthogConfig, syncPosthogUser } from '../lib/posthog'

test('an open tab stops capturing only when the PostHog config really changed', async (t) => {
	const cfg = { key: 'phc_test', apiHost: 'http://127.0.0.1:9', maskText: false }
	let reply: () => Response = () => Response.json({ posthog: cfg })
	t.mock.method(globalThis, 'fetch', async () => reply())
	const { default: posthog } = await import('posthog-js')
	// The real SDK starts timers that would keep the test process alive.
	t.mock.method(posthog, 'init', () => posthog)
	t.mock.method(posthog, 'register', () => undefined)
	t.mock.method(posthog, 'get_property', () => undefined)
	const setConfig = t.mock.method(posthog, 'set_config', () => undefined)
	syncPosthogUser(null)

	await recheckPosthogConfig()
	reply = () => new Response(null, { status: 502 })
	await recheckPosthogConfig()
	assert.equal(setConfig.mock.callCount(), 0)

	reply = () => Response.json({ posthog: { ...cfg, maskText: true } })
	await recheckPosthogConfig()
	assert.equal(setConfig.mock.callCount(), 1)
})
