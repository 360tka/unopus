import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { RouterProvider, createHashHistory, createRouter } from '@tanstack/react-router'
import { Provider } from 'react-redux'
import { store } from '~/store/store.js'
import { ThemeProvider } from '~/theme/ThemeProvider'
import { initTheme } from '~/theme/theme'

// Import the generated route tree
import { routeTree } from './routeTree.gen'
import { DndProvider } from 'react-dnd'
import { HTML5Backend } from 'react-dnd-html5-backend'
import './main.scss'
import { captureException, initPosthog } from '~/lib/posthog'

initTheme()
void initPosthog()

// Create a new router instance
const hashHistory = createHashHistory() // Use hash history, to make it work properly in packaged Electron
const router = createRouter({
	routeTree,
	history: hashHistory,
	defaultOnCatch: (error) => captureException(error, { source: 'router' }),
	context: {
		store
	}
})

// Register the router instance for type safety
declare module '@tanstack/react-router' {
	interface Register {
		router: typeof router
	}
}

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<Provider store={store}>
			<ThemeProvider>
				<DndProvider backend={HTML5Backend}>
					<RouterProvider router={router} />
				</DndProvider>
			</ThemeProvider>
		</Provider>
	</StrictMode>
)
