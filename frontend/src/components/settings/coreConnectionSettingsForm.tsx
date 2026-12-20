import { useForm } from '@tanstack/react-form'
import { useState } from 'react'
import { Alert, Button, ButtonGroup, Form } from 'react-bootstrap'
import type { ApplicationSettings } from '~backend/background/interfaces'
import { CoreConnectionStatus, TypeManifestEntity } from '~backend/background/interfaces'
import { effectiveVolumeDefault, hasVolumeField, overrideVolumeFor } from '~backend/background/pieceVolumeDefaults'
import { FieldInfo } from '../form'
import { useAppDispatch, useAppSelector } from '~/store/app'
import { loadSettings, updateSettings } from '~/store/settings'
import { ipcAPI } from '~/lib/IPC'
import { useToasts } from '../toasts/useToasts'
import { friendlyLabel } from '~/util/fieldLabels'
import { clearPreviewBaseUrlCache } from '~/lib/mediaApi'

/** Empty string clears the stored override (backend json_patch removes the key). */
function normalizeOptionalUrl(value: string | undefined): string {
	const trimmed = value?.trim()
	if (!trimmed) return ''
	return trimmed.replace(/\/+$/, '')
}


const GENERATION_WEEKDAYS = [
	[1, 'Monday'],
	[2, 'Tuesday'],
	[3, 'Wednesday'],
	[4, 'Thursday'],
	[5, 'Friday'],
	[6, 'Saturday'],
	[7, 'Sunday']
] as const

export function CoreConnectionSettingsForm({ settings }: { settings: ApplicationSettings }) {
	const dispatch = useAppDispatch()
	const toasts = useToasts()
	const connectionStatus = useAppSelector((s) => s.coreConnectionStatus)
	const rundowns = useAppSelector((s) => s.rundowns)
	const templateRundowns = rundowns.filter((rundown) => rundown.isTemplate)
	const pieceManifests = useAppSelector((s) => s.typeManifests.manifests)
	const volumePieceTypes = (pieceManifests ?? []).filter(
		(m) => m.entityType === TypeManifestEntity.Piece && hasVolumeField(m)
	)
	const [testMessage, setTestMessage] = useState<string | null>(null)
	const [testVariant, setTestVariant] = useState<'success' | 'danger'>('success')
	const [testing, setTesting] = useState(false)

	/** Test Connection never carries volume policy; only Save sends it (when dirty). */
	/**
	 * Only send `pieceVolumeDefaults` when the operator edited it; the backend treats an absent
	 * field as "leave unchanged", so a stale form can't revert another operator's overrides.
	 * (Detecting concurrent edits to the same group is out of scope.)
	 */
	const withoutVolumeDefaults = (values: ApplicationSettings): ApplicationSettings => {
		const rest = { ...values }
		delete rest.pieceVolumeDefaults
		return rest
	}

	const withVolumeDefaultsIfEdited = (values: ApplicationSettings): ApplicationSettings => {
		if (form.getFieldMeta('pieceVolumeDefaults')?.isDirty) return values
		return withoutVolumeDefaults(values)
	}

	const form = useForm({
		defaultValues: settings,
		onSubmit: async (values) => {
			try {
				const nextSettings: ApplicationSettings = {
					...withVolumeDefaultsIfEdited(values.value),
					ingestMediaRoot: values.value.ingestMediaRoot?.trim() || '',
					previewBaseUrl: normalizeOptionalUrl(values.value.previewBaseUrl),
					gfxEditorBaseUrl: normalizeOptionalUrl(values.value.gfxEditorBaseUrl),
					whisperUrl: normalizeOptionalUrl(values.value.whisperUrl),
					whisperLanguage: values.value.whisperLanguage?.trim() || ''
				}
				const updatedSettings = await dispatch(
					updateSettings({ settings: nextSettings })
				).unwrap()
				if (
					!updatedSettings ||
					typeof updatedSettings !== 'object' ||
					Object.keys(updatedSettings).length === 0
				) {
					throw new Error('Update was rejected by the server')
				}
				clearPreviewBaseUrlCache()
				form.reset(updatedSettings)
			} catch (e) {
				console.error(e)
				toasts.show({
					headerContent: 'Saving settings',
					bodyContent: e instanceof Error ? e.message : 'Encountered an unexpected error'
				})
				// The write may have committed before the failure (lost ack, failed reconcile):
				// show the server's actual state rather than the unsaved form.
				try {
					const actual = await dispatch(loadSettings()).unwrap()
					if (actual && typeof actual === 'object' && Object.keys(actual).length > 0) {
						form.reset(actual)
					}
				} catch (reloadError) {
					console.error(reloadError)
				}
			}
		}
	})

	const testConnection = async () => {
		setTesting(true)
		setTestMessage(null)
		try {
			await dispatch(updateSettings({ settings: withoutVolumeDefaults(form.state.values) })).unwrap()
			const info = await ipcAPI.getCoreConnectionInfo()
			if (info.status === CoreConnectionStatus.CONNECTED) {
				setTestVariant('success')
				setTestMessage('Connected to Sofie Core')
			} else {
				setTestVariant('danger')
				setTestMessage(
					'Could not connect — check the URL and make sure Sofie Core is running.'
				)
			}
		} catch (error) {
			console.error('Core connection test failed:', error)
			setTestVariant('danger')
			setTestMessage('Could not connect — check the URL and make sure Sofie Core is running.')
		} finally {
			setTesting(false)
		}
	}

	return (
		<div>
			<Form
				onSubmit={(e) => {
					e.preventDefault()
					e.stopPropagation()
					form.handleSubmit()
				}}
			>
				<form.Field
					name="coreUrl"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('coreUrl')}</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value}
									onBlur={field.handleBlur}
									placeholder="127.0.0.1"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>
				<form.Field
					name="corePort"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('corePort')}</Form.Label>
								<Form.Control
									name={field.name}
									type="number"
									value={field.state.value}
									onBlur={field.handleBlur}
									placeholder="3000"
									onChange={(e) => field.handleChange(Number(e.target.value))}
								/>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="ingestMediaRoot"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('ingestMediaRoot')}</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="../ingest"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Clips are listed from{' '}
									<code>
										&lt;ingest root&gt;/clips/
									</code>{' '}
									(also <code>loops/</code>, <code>wipes/</code>). File name / ILU clip fields
									use two-level paths like <code>clips/foo.mp4</code> — same layout Sofie Package
									Manager expects. Overrides <code>INGEST_MEDIA_ROOT</code> in backend{' '}
									<code>.env</code> when set. In Docker this is often <code>/app/ingest</code> —
									mount your media tree there or change this setting.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>
				<form.Field
					name="previewBaseUrl"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('previewBaseUrl')}</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="/demo-assets"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Base URL for GFX preview iframe templates (must serve{' '}
									<code>&lt;template&gt;/index.html</code> files). Leave empty to use bundled
									stubs at <code>/demo-assets</code> on the same host. Templates can also live
									under <code>{'{ingest}'}/gfx-templates/</code> on the NAS or at{' '}
									<code>GFX_TEMPLATES_ROOT</code> (Docker bind mount) — no separate preview
									server needed. Avoid <code>http://localhost:…</code> in production. Overrides{' '}
									<code>PREVIEW_BASE_URL</code> in backend <code>.env</code> when set.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>
				<form.Field
					name="gfxEditorBaseUrl"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('gfxEditorBaseUrl')}</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="http://localhost:8080/preview"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Optional external graphics editor URL. Leave empty to use the bundled
									same-origin editor at <code>/preview</code> when templates are available. Shown in
									the GFX preview panel's Editor tab — the piece's template and data are deep-linked
									into it. Overrides <code>GFX_EDITOR_URL</code> in backend <code>.env</code> when set.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>
				<form.Field
					name="whisperUrl"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('whisperUrl')}</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="http://localhost:8000"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Base URL of a self-hosted Whisper server (faster-whisper-server /
									whisper.cpp, <code>POST /v1/audio/transcriptions</code>). When set, clip
									fields get a Transcribe button that appends the transcript to the story
									script. Empty falls back to <code>WHISPER_URL</code> in backend{' '}
									<code>.env</code> — the feature stays hidden only when neither is set.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>
				<form.Field
					name="whisperLanguage"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('whisperLanguage')}
								</Form.Label>
								<Form.Control
									name={field.name}
									type="text"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="sk"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Optional language hint sent to the Whisper server (e.g.{' '}
									<code>sk</code>). Empty falls back to <code>WHISPER_LANGUAGE</code> in
									backend <code>.env</code>; the server auto-detects only when neither is
									set.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<hr className="my-4" />
				<h3 className="h5">Daily template clone</h3>
				<p className="text-muted small">
					When a template and clone time are set, the backend clones that template once per day
					after the configured wall-clock time (idempotent — safe to restart). Leave either blank
					to keep the feature inert.
				</p>

				<form.Field
					name="dailyTemplateRundownId"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('dailyTemplateRundownId')}
								</Form.Label>
								<Form.Select
									id={field.name}
									name={field.name}
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.value || undefined)}
								>
									<option value="">— Not configured —</option>
									{templateRundowns.map((rundown) => (
										<option key={rundown.id} value={rundown.id}>
											{rundown.name}
										</option>
									))}
								</Form.Select>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="dailyCloneTime"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('dailyCloneTime')}</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="time"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.value || undefined)}
								/>
								<Form.Text className="text-muted">
									Local wall-clock time (<code>HH:mm</code>) in the timezone below. No default —
									leave empty to disable scheduled cloning.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="dailyCloneTimezone"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('dailyCloneTimezone')}
								</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="text"
									value={field.state.value ?? 'Europe/Bratislava'}
									onBlur={field.handleBlur}
									placeholder="Europe/Bratislava"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									IANA timezone (default <code>Europe/Bratislava</code>).
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="dailyClonePastDays"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('dailyClonePastDays')}</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="number"
									min={0}
									max={30}
									step={1}
									value={field.state.value ?? 0}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(Number(e.target.value))}
								/>
								<Form.Text className="text-muted">
									Backfill: keep this many days before today generated (0–30, default 0).
									Missing past days are cloned on any scheduler tick.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="dailyCloneAheadDays"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('dailyCloneAheadDays')}</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="number"
									min={0}
									max={30}
									step={1}
									value={field.state.value ?? 0}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(Number(e.target.value))}
								/>
								<Form.Text className="text-muted">
									Ahead: pre-generate this many days after today (0–30, default 0).
									Future days are cloned on any scheduler tick.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>


				<form.Field
					name="dailyCloneWeekdays"
					children={(field) => {
						const selected = field.state.value ?? [1, 2, 3, 4, 5, 6, 7]
						return (
							<>
								<Form.Group className="mb-3">
									<Form.Label>{friendlyLabel('dailyCloneWeekdays')}</Form.Label>
									<div className="d-flex flex-wrap gap-3">
										{GENERATION_WEEKDAYS.map(([day, label]) => (
											<Form.Check
												key={day}
												id={`dailyCloneWeekdays-${day}`}
												type="checkbox"
												label={label}
												checked={selected.includes(day)}
												onChange={(e) => {
													const next = e.target.checked
														? [...selected, day]
														: selected.filter((selectedDay) => selectedDay !== day)
													field.handleChange([...new Set(next)].sort((a, b) => a - b))
												}}
											/>
										))}
									</div>
									<Form.Text className="text-muted">
										Scheduled generation only creates rundowns for checked broadcast weekdays.
										Uncheck every day to disable scheduled generation; Generate now remains manual.
									</Form.Text>
								</Form.Group>
								<FieldInfo field={field} />
							</>
						)
					}}
				/>

				<hr className="my-4" />
				<h3 className="h5">Script timing &amp; editorial</h3>
				<p className="text-muted small">
					Reading-time estimates drive story length for Headline, ILU, SJV, and ŠPORT.
					Headline / ILU stories are always manual. SYN AUTO uses the linked clip's trimmed
					file duration; SJV / ŠPORT use script time for planning but never auto-take.
					AUTO off means until next take (duration is kept for planning; Sofie does not
					auto-take). Each user can set their own CPS under Settings → Profile;
					when unset, this site default applies.
				</p>

				<form.Field
					name="scriptCps"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('scriptCps')}</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="number"
									min={5}
									max={40}
									step={1}
									value={field.state.value ?? 15}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(Number(e.target.value))}
								/>
								<Form.Text className="text-muted">
									Default characters per second for script → mm:ss estimates (5–40). Default 15.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="iluDurationMode"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('iluDurationMode')}</Form.Label>
								<Form.Select
									id={field.name}
									name={field.name}
									value={field.state.value ?? 'auto'}
									onBlur={field.handleBlur}
									onChange={(e) =>
										field.handleChange(e.target.value === 'manual' ? 'manual' : 'auto')
									}
								>
									<option value="auto">Auto — Sofie may take after duration</option>
									<option value="manual">Until next take — wait for take (duration still sent)</option>
								</Form.Select>
								<Form.Text className="text-muted">
									Site default for AUTO-capable stories. Auto exports{' '}
									<code>autoNext: true</code> for SYN so Sofie can take after the clip
									duration; SJV / ŠPORT keep their script-time duration for planning but
									never auto-take. Headline / ILU stories are always
									manual. Each AUTO-capable story can override this on the story row.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="showPartScriptExcerpt"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('showPartScriptExcerpt')}
								</Form.Label>
								<Form.Switch
									id={field.name}
									name={field.name}
									checked={field.state.value !== false}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.checked)}
								/>
								<Form.Text className="text-muted">
									Site default for the muted one-line script preview under each story title
									(built-in default is on). Each account can override this under Settings →
									Profile (for example turn it off for a denser list).
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="pieceVolumeDefaults"
					children={(field) => {
						const overrides = field.state.value ?? {}
						return (
							<>
								<Form.Group className="mb-3">
									<Form.Label>{friendlyLabel('pieceVolumeDefaults')}</Form.Label>
									<Form.Text className="d-block text-muted mb-2">
										Volume (0–1) written into NEW clips of each type. Leave empty to use the
										type&apos;s built-in default (shown as the placeholder). Existing pieces are
										not changed.
									</Form.Text>
									{volumePieceTypes.length === 0 && (
										<Form.Text className="text-muted">
											No piece types with a volume field.
										</Form.Text>
									)}
									{volumePieceTypes.map((pt) => {
										const manifestDefault = effectiveVolumeDefault(pt, undefined)
										const override = overrideVolumeFor(pt, overrides)
										return (
											<div key={pt.id} className="d-flex align-items-center gap-2 mb-1">
												<Form.Label
													htmlFor={`pieceVolumeDefaults-${pt.id}`}
													className="mb-0"
													style={{ minWidth: '12rem' }}
												>
													{pt.name || pt.id}
												</Form.Label>
												<Form.Control
													id={`pieceVolumeDefaults-${pt.id}`}
													type="number"
													min={0}
													max={1}
													step="any"
													style={{ maxWidth: '7rem' }}
													value={override ?? ''}
													placeholder={String(manifestDefault)}
													onBlur={field.handleBlur}
													onChange={(e) => {
														const next = { ...overrides }
														const raw = e.target.value
														const n = Number(raw)
														if (raw === '' || !Number.isFinite(n)) delete next[pt.id]
														else next[pt.id] = { volume: Math.min(1, Math.max(0, n)), instanceId: pt.instanceId }
														field.handleChange(next)
													}}
												/>
												<Button
													type="button"
													size="sm"
													variant="outline-secondary"
													disabled={override === undefined}
													onClick={() => {
														const next = { ...overrides }
														delete next[pt.id]
														field.handleChange(next)
													}}
												>
													Reset to {manifestDefault}
												</Button>
											</div>
										)
									})}
								</Form.Group>
								<FieldInfo field={field} />
							</>
						)
					}}
				/>

				<form.Field
					name="skipStatusUnlessEditorChecked"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('skipStatusUnlessEditorChecked')}
								</Form.Label>
								<Form.Switch
									id={field.name}
									name={field.name}
									checked={field.state.value !== false}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.checked)}
								/>
								<Form.Text className="text-muted">
									Skipped stories/pieces show an SK status unless marked checked by an editor.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="requireEditorCheckForAir"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('requireEditorCheckForAir')}
								</Form.Label>
								<Form.Switch
									id={field.name}
									name={field.name}
									checked={Boolean(field.state.value)}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.checked)}
								/>
								<Form.Text className="text-muted">
									When enabled, stories without editor check show an unchecked status (prerequisite
									signal for going on air).
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<hr className="my-4" />
				<h3 className="h5">Sofie sync &amp; media status</h3>
				<p className="text-muted small">
					Sync to Sofie always pushes the rundown structure. Media Ready / Not Ready badges can
					additionally query Sofie Package Manager — which is sometimes wrong when files are
					present locally. Use the toggle below to keep syncing the rundown while judging media
					from the ingest folder only (same as with sync off).
				</p>

				<form.Field
					name="ignoreCoreContentStatus"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('ignoreCoreContentStatus')}
								</Form.Label>
								<Form.Switch
									id={field.name}
									name={field.name}
									checked={Boolean(field.state.value)}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.checked)}
								/>
								<Form.Text className="text-muted">
									When enabled, Sync to Sofie still creates/updates the rundown in Core, but
									readiness badges ignore Package Manager content-status and use local file
									checks only.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<hr className="my-4" />
				<h3 className="h5">Weather (iMeteo)</h3>
				<p className="text-muted small">
					Partner forecast API for Počasie parts. Paste the assigned <code>X-API-KEY</code>, then
					use <strong>Sync from iMeteo</strong> on a weather story. Recommended call rate is a few
					times per day (not continuous polling).
				</p>

				<form.Field
					name="imeteoApiKey"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>{friendlyLabel('imeteoApiKey')}</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="password"
									autoComplete="off"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									placeholder="Paste partner API key"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									Stored in local application settings. Leave empty and Save to clear.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<form.Field
					name="imeteoForecastDay"
					children={(field) => (
						<>
							<Form.Group className="mb-3">
								<Form.Label htmlFor={field.name}>
									{friendlyLabel('imeteoForecastDay')}
								</Form.Label>
								<Form.Control
									id={field.name}
									name={field.name}
									type="text"
									value={field.state.value ?? 'tomorrow'}
									onBlur={field.handleBlur}
									placeholder="tomorrow"
									onChange={(e) => field.handleChange(e.target.value)}
								/>
								<Form.Text className="text-muted">
									<code>today</code>, <code>tomorrow</code> (default), or <code>YYYY-MM-DD</code>.
								</Form.Text>
							</Form.Group>
							<FieldInfo field={field} />
						</>
					)}
				/>

				<div className="mb-3">
					<Button variant="outline-primary" onClick={() => void testConnection()} disabled={testing}>
						{testing ? 'Testing…' : 'Test Connection'}
					</Button>
					{connectionStatus.status === CoreConnectionStatus.CONNECTED && !testMessage && (
						<span className="text-success ms-3 small">Currently connected</span>
					)}
				</div>
				{testMessage && <Alert variant={testVariant}>{testMessage}</Alert>}

				<form.Subscribe
					selector={(state) => [state.canSubmit, state.isSubmitting, state.isPristine]}
					children={([canSubmit, isSubmitting, isPristine]) => (
						<div className="d-flex justify-content-end">
							<ButtonGroup>
								<Button
									type="reset"
									onClick={() => form.reset()}
									variant="secondary"
									disabled={isSubmitting || isPristine}
								>
									Discard
								</Button>
								<Button type="submit" disabled={!canSubmit || isPristine} variant="primary">
									{isSubmitting ? '...' : 'Save'}
								</Button>
							</ButtonGroup>
						</div>
					)}
				/>
			</Form>
		</div>
	)
}
