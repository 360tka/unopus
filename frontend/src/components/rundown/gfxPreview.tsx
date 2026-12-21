import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
	buildCasparBridgePreviewUrl,
	buildCasparTemplateDataXml,
	buildQueryPreviewUrl,
	fetchGfxTemplateResolution,
	isSameOriginPreviewBase,
	joinPreviewPath,
	type GfxTemplateResolution
} from '~/lib/gfxPreview'
import { fetchAppConfig } from '~/lib/mediaApi'
import type { Piece, TypeManifest } from '~backend/background/interfaces'
import { resolveSourceEnabled, trimSourceText } from '~/util/sourcePayload'
import { expandWeatherCities } from '~/util/weatherPreview'

const GFX_PREVIEW_MESSAGE = 'sofie-gfx-preview'
const GFX_PREVIEW_READY = 'sofie-gfx-preview-ready'

function buildPreviewPayload(payload: Record<string, unknown>): Record<string, unknown> {
	const previewPayload = { ...payload }
	delete previewPayload.sourceEnabled
	delete previewPayload.iluFallback
	delete previewPayload.iluPrerendered
	// Keep `cities` too: the bundled weather/index.html query stub reads it;
	// gfx/pocasie ignores it and reads the expanded per-region keys.
	if (previewPayload.cities !== undefined) {
		Object.assign(previewPayload, expandWeatherCities(previewPayload.cities))
	}

	const sourceText = trimSourceText(payload.source)
	const sourceEnabled = resolveSourceEnabled(payload.sourceEnabled, sourceText)

	if (!sourceEnabled || !sourceText) {
		delete previewPayload.source
	}

	return previewPayload
}

function buildLegacyPreviewUrl(
	baseUrl: string,
	template: string,
	payload: Record<string, unknown>
): string {
	return buildQueryPreviewUrl(baseUrl, template, payload)
}

function formatQueryString(payload: Record<string, unknown>): string {
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(payload)) {
		if (value === undefined || value === null || value === '') {
			continue
		}
		params.set(key, String(value))
	}
	const query = params.toString()
	return query ? `?${query}` : ''
}

function buildResolvedPreviewUrl(
	baseUrl: string,
	template: string,
	resolution: GfxTemplateResolution,
	payload: Record<string, unknown>
): string {
	if (resolution.mode === 'caspar' && isSameOriginPreviewBase(baseUrl)) {
		return buildCasparBridgePreviewUrl(baseUrl, resolution.relativePath)
	}
	if (resolution.mode === 'query') {
		return joinPreviewPath(baseUrl, resolution.relativePath) + formatQueryString(payload)
	}
	return buildLegacyPreviewUrl(baseUrl, template, payload)
}

export function GfxPreview({
	piece,
	manifest,
	payload
}: {
	piece: Piece
	manifest: TypeManifest | undefined
	payload: Record<string, unknown>
}) {
	const [previewBaseUrl, setPreviewBaseUrl] = useState<string | null>(null)
	const [editorBaseUrl, setEditorBaseUrl] = useState<string | null>(null)
	const [mode, setMode] = useState<'preview' | 'editor'>('preview')
	const [gfxEditorAvailable, setGfxEditorAvailable] = useState(false)
	const [gfxEditorConfigured, setGfxEditorConfigured] = useState(false)
	const [resolutionState, setResolutionState] = useState<
		{ template: string; value: GfxTemplateResolution | null } | undefined
	>(undefined)
	const [error, setError] = useState<string | null>(null)
	const [frameFailed, setFrameFailed] = useState(false)
	const [bridgeReady, setBridgeReady] = useState(false)
	const iframeRef = useRef<HTMLIFrameElement>(null)
	const autoPlayedRef = useRef(false)

	const template = manifest?.previewTemplate
	const previewPayload = useMemo(() => buildPreviewPayload(payload), [payload])

	useEffect(() => {
		if (!template) {
			return
		}
		let cancelled = false
		fetchAppConfig()
			.then((config) => {
				if (!cancelled) {
					setPreviewBaseUrl(config.previewBaseUrl)
					setGfxEditorAvailable(config.gfxEditorAvailable)
					setGfxEditorConfigured(config.gfxEditorConfigured)
					setEditorBaseUrl(config.gfxEditorBaseUrl)
				}
			})
			.catch((e) => {
				if (!cancelled) {
					setError((e as Error).message)
				}
			})
		return () => {
			cancelled = true
		}
	}, [template])

	useEffect(() => {
		if (!template) {
			return
		}
		let cancelled = false
		setResolutionState(undefined)
		fetchGfxTemplateResolution(template)
			.then((resolved) => {
				if (!cancelled) {
					setResolutionState({ template, value: resolved })
				}
			})
			.catch(() => {
				if (!cancelled) {
					setResolutionState({ template, value: null })
				}
			})
		return () => {
			cancelled = true
		}
	}, [template])

	// A resolution only applies to the template it was fetched for — while the
	// fetch for a new manifest template is in flight, the previous result must
	// not pair with it (editor link + preview URL would use a stale file).
	const resolution =
		resolutionState !== undefined && resolutionState.template === template ? resolutionState.value : undefined

	const previewUrl = useMemo(() => {
		if (!previewBaseUrl || !template) {
			return null
		}
		if (resolution === undefined) {
			return null
		}
		if (resolution) {
			return buildResolvedPreviewUrl(previewBaseUrl, template, resolution, previewPayload)
		}
		return buildLegacyPreviewUrl(previewBaseUrl, template, previewPayload)
	}, [previewBaseUrl, template, resolution, previewPayload])

	const usesCasparBridge = Boolean(
		resolution?.mode === 'caspar' && previewBaseUrl && isSameOriginPreviewBase(previewBaseUrl)
	)

	// The graphics editor deep-links a template + JSON payload via query params.
	const editorUrl = useMemo(() => {
		// Explicitly configured editor wins; otherwise fall back to the
		// backend-hosted /preview when real templates are available. The bare
		// localhost default means "no editor" — nothing is guaranteed to listen.
		const base = gfxEditorConfigured && editorBaseUrl ? editorBaseUrl : gfxEditorAvailable ? '/preview' : null
		if (!base || !template) {
			return null
		}
		const leaf = resolution?.relativePath
			.replace(/\.html$/, '')
			.replace(/\/index$/, '')
			.split('/')
			.pop()
		const data = JSON.stringify(previewPayload)
		try {
			const url = new URL(base, window.location.origin)
			if (!url.pathname.endsWith('/')) {
				url.pathname += '/'
			}
			url.searchParams.set('template', leaf || template)
			if (data !== '{}') {
				url.searchParams.set('data', data)
			} else {
				url.searchParams.delete('data')
			}
			return url.toString()
		} catch {
			return null
		}
	}, [editorBaseUrl, gfxEditorConfigured, gfxEditorAvailable, template, resolution, previewPayload])

	const isEditor = mode === 'editor' && Boolean(editorUrl)
	const frameUrl = isEditor ? editorUrl : previewUrl

	const postPreviewData = useCallback(
		(action?: 'play' | 'stop' | 'update'): boolean => {
			const target = iframeRef.current?.contentWindow
			if (!usesCasparBridge || isEditor || !bridgeReady || !target) {
				return false
			}
			target.postMessage(
				{
					type: GFX_PREVIEW_MESSAGE,
					xml: buildCasparTemplateDataXml(previewPayload),
					action
				},
				'*'
			)
			return true
		},
		[usesCasparBridge, isEditor, bridgeReady, previewPayload]
	)

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (event.data?.type !== GFX_PREVIEW_READY) {
				return
			}
			if (event.source !== iframeRef.current?.contentWindow) {
				return
			}
			setBridgeReady(true)
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [])

	useEffect(() => {
		setBridgeReady(false)
		setFrameFailed(false)
		autoPlayedRef.current = false
	}, [frameUrl])

	// First payload once the template is loaded plays it in; later edits only
	// update() so typing in the form doesn't restart the animation. Autoplay is
	// done only once the play message was actually sent.
	useEffect(() => {
		if (!bridgeReady) {
			return
		}
		if (postPreviewData(autoPlayedRef.current ? 'update' : 'play')) {
			autoPlayedRef.current = true
		}
	}, [postPreviewData, bridgeReady])

	if (!template) {
		return null
	}

	return (
		<div className="gfx-preview mb-3">
			<div className="d-flex align-items-center justify-content-between mb-2">
				<h3 className="mb-0">GFX Preview</h3>
				{editorUrl ? (
					<div className="btn-group btn-group-sm" role="group" aria-label="GFX preview mode">
						<button
							type="button"
							className={`btn btn-outline-secondary${!isEditor ? ' active' : ''}`}
							onClick={() => setMode('preview')}
						>
							Preview
						</button>
						<button
							type="button"
							className={`btn btn-outline-secondary${isEditor ? ' active' : ''}`}
							onClick={() => setMode('editor')}
						>
							Editor
						</button>
					</div>
				) : null}
			</div>
			{(usesCasparBridge || editorUrl) && (
				<div className="gfx-preview-controls mb-2">
					{usesCasparBridge && !isEditor && (
						<>
							<button type="button" disabled={!bridgeReady} onClick={() => postPreviewData('play')}>
								Play
							</button>
							<button type="button" disabled={!bridgeReady} onClick={() => postPreviewData('stop')}>
								Stop
							</button>
						</>
					)}
					{editorUrl && (
						<a href={editorUrl} target="_blank" rel="noreferrer">
							Open in GFX editor
						</a>
					)}
				</div>
			)}
			{error && <div className="text-warning small mb-2">Preview unavailable: {error}</div>}
			{frameFailed && frameUrl ? (
				<div className="text-warning small mb-2">
					Could not load preview at <code>{frameUrl}</code>
				</div>
			) : null}
			{frameUrl ? (
				<div className={`gfx-preview-frame${isEditor ? ' gfx-preview-frame--editor' : ''}`}>
					<iframe
						ref={iframeRef}
						key={frameUrl}
						title={isEditor ? `GFX editor for ${piece.name}` : `GFX preview for ${piece.name}`}
						src={frameUrl}
						onError={() => setFrameFailed(true)}
						style={{
							position: 'absolute',
							inset: 0,
							width: '100%',
							height: '100%',
							border: 'none'
						}}
					/>
				</div>
			) : (
				<div className="text-muted small">Loading preview…</div>
			)}
		</div>
	)
}
