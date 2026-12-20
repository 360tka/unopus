import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'

// https://vite.dev/config/
export default defineConfig({
	base: './',
	build: {
		// Only the Docker build opts in: it uploads the maps to PostHog, then deletes them.
		// Everywhere else dist is served as built, so maps would be public.
		sourcemap: process.env.BUILD_SOURCEMAPS === 'true' ? 'hidden' : false
	},
	resolve: {
		alias: {
			'~': path.resolve(__dirname, './src/'),
			'~backend': path.resolve(__dirname, '../backend/src/'),
			'~bootstrap': path.resolve(__dirname, '../node_modules/bootstrap')
		}
	},
	plugins: [
		//
		TanStackRouterVite({ target: 'react', autoCodeSplitting: true }),
		react()
	],
	server: {
		host: '127.0.0.1',
		port: 5173,
		strictPort: true,
		proxy: {
			'/api': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			'/socket.io': {
				target: 'http://127.0.0.1:3010',
				ws: true,
				changeOrigin: true
			},
			'/demo-assets': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			// Backend-hosted GFX editor + its template/font/event endpoints.
			'/preview': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			'/template': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			'/fonts': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			// Licensed brand fonts, served by the backend from the install (never bundled)
			'/brand-fonts': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			},
			'/events': {
				target: 'http://127.0.0.1:3010',
				changeOrigin: true
			}
		}
	}
})
