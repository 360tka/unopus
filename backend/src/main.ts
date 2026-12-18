'use strict'

import { initializeDefaults as initializeSettingsDefaults } from './background/api/settings'
import { initPosthogServer, shutdownPosthogServer } from './background/posthogConfig'
import { ControlAPI } from './background'

/**
 * Starts the rundown editor server by initializing settings defaults and the control API.
 */
async function startRundownEditorServer() {
	const portNumber: number | undefined = process.env.PORT
		? parseInt(process.env.PORT, 10)
		: undefined

	initPosthogServer()
	for (const signal of ['SIGTERM', 'SIGINT'] as const) {
		process.once(signal, () => {
			void shutdownPosthogServer().finally(() => process.exit(0))
		})
	}

	await initializeSettingsDefaults()

	const api = new ControlAPI()
	await api.init(portNumber).catch((error) => {
		console.error(error)
		process.exit(1)
	})
}

startRundownEditorServer()
