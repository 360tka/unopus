import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useState, type FormEvent } from 'react'
import { Alert, Button, Form } from 'react-bootstrap'
import { DEFAULT_SCRIPT_CPS, normalizeScriptCps } from '~/util/scriptReadingTime'
import {
	resolveScriptRowTextMode,
	resolveScriptRowTextScale,
	type ScriptRowTextMode
} from '~/util/scriptExcerptPreference'
import { friendlyLabel } from '~/util/fieldLabels'
import { useAppDispatch, useAppSelector } from '~/store/app'
import { updateMyProfile } from '~/store/auth'
import { refreshPresenters } from '~/hooks/useRundownScriptCps'

const LISTED_SCRIPT_ROW_TEXT_SCALES = [1, 1.25, 1.5, 1.75, 2]

export const Route = createFileRoute('/_root/settings/profile')({
	component: ProfileSettingsPage
})

function ProfileSettingsPage() {
	const dispatch = useAppDispatch()
	const user = useAppSelector((s) => s.auth.user)
	const settingsCps = useAppSelector((s) => s.settings.settings?.scriptCps)
	const siteShowScriptExcerpt = useAppSelector(
		(s) => s.settings.settings?.showPartScriptExcerpt
	)
	const siteDefaultCps = normalizeScriptCps(settingsCps ?? DEFAULT_SCRIPT_CPS)
	const siteExcerptDefault = siteShowScriptExcerpt !== false

	const [useSiteDefault, setUseSiteDefault] = useState(user?.scriptCps == null)
	const [scriptCps, setScriptCps] = useState(user?.scriptCps ?? siteDefaultCps)
	const [useSiteExcerptDefault, setUseSiteExcerptDefault] = useState(
		user?.scriptRowTextMode == null
	)
	const [scriptRowTextMode, setScriptRowTextMode] = useState<ScriptRowTextMode>(
		resolveScriptRowTextMode(user?.scriptRowTextMode, siteShowScriptExcerpt)
	)
	const [scriptRowTextScale, setScriptRowTextScale] = useState(
		resolveScriptRowTextScale(user?.scriptRowTextScale)
	)
	const isPresenter = user?.role === 'presenter'
	const [saved, setSaved] = useState(false)
	const [error, setError] = useState<string | null>(null)

	// Depend on the account identity and the stored values themselves — not the
	// whole user object — so a theme-only account replacement doesn't wipe the draft.
	const accountId = user?.id
	const accountScriptCps = user?.scriptCps
	const accountTextMode = user?.scriptRowTextMode
	const accountTextScale = user?.scriptRowTextScale
	useEffect(() => {
		if (!accountId) return
		const usesDefault = accountScriptCps == null
		setUseSiteDefault(usesDefault)
		setScriptCps(accountScriptCps ?? siteDefaultCps)
		const usesExcerptDefault = accountTextMode == null
		setUseSiteExcerptDefault(usesExcerptDefault)
		setScriptRowTextMode(
			resolveScriptRowTextMode(accountTextMode, siteShowScriptExcerpt)
		)
		setScriptRowTextScale(resolveScriptRowTextScale(accountTextScale))
	}, [accountId, accountScriptCps, accountTextMode, accountTextScale, siteDefaultCps, siteShowScriptExcerpt])

	const onSubmit = async (e: FormEvent) => {
		e.preventDefault()
		setSaved(false)
		setError(null)
		try {
			await dispatch(
				updateMyProfile({
					// Only presenters read scripts on air; others keep their stored value untouched.
					...(isPresenter
						? { scriptCps: useSiteDefault ? null : normalizeScriptCps(scriptCps) }
						: {}),
					scriptRowTextMode: useSiteExcerptDefault ? null : scriptRowTextMode,
					scriptRowTextScale: scriptRowTextScale === 1 ? null : scriptRowTextScale
				})
			).unwrap()
			setSaved(true)
			if (isPresenter) void refreshPresenters()
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to save profile')
		}
	}

	if (!user) {
		return <Alert variant="warning">Sign in to edit your profile.</Alert>
	}

	return (
		<>
			<h2>Profile</h2>
			<p className="text-muted">
				Signed in as <strong>{user.displayName}</strong> ({user.username})
			</p>

			{error && <Alert variant="danger">{error}</Alert>}
			{saved && <Alert variant="success">Profile saved.</Alert>}

			<Form onSubmit={onSubmit} className="mt-3" style={{ maxWidth: '28rem' }}>
				{isPresenter && (
				<Form.Group className="mb-3">
					<Form.Label htmlFor="profile-script-cps">{friendlyLabel('scriptCps')}</Form.Label>
					<Form.Check
						type="checkbox"
						id="profile-use-site-default"
						label={`Use site default (${siteDefaultCps} CPS)`}
						checked={useSiteDefault}
						onChange={(e) => setUseSiteDefault(e.target.checked)}
						className="mb-2"
					/>
					<Form.Control
						id="profile-script-cps"
						type="number"
						min={5}
						max={40}
						step={1}
						value={useSiteDefault ? siteDefaultCps : scriptCps}
						disabled={useSiteDefault}
						onChange={(e) => setScriptCps(Number(e.target.value))}
					/>
					<Form.Text className="text-muted">
						Your reading speed (5–40). Every rundown you present shows script times at this
						speed, for everyone.
					</Form.Text>
				</Form.Group>
				)}

				<Form.Group className="mb-3">
					<Form.Label htmlFor="profile-script-excerpt">
						{friendlyLabel('showPartScriptExcerptProfile')}
					</Form.Label>
					<Form.Check
						type="checkbox"
						id="profile-use-site-excerpt-default"
						label={`Use site default (${siteExcerptDefault ? 'excerpt' : 'no text'})`}
						checked={useSiteExcerptDefault}
						onChange={(e) => {
							const next = e.target.checked
							setUseSiteExcerptDefault(next)
							if (next) {
								setScriptRowTextMode(siteExcerptDefault ? 'excerpt' : 'none')
							}
						}}
						className="mb-2"
					/>
					<Form.Select
						id="profile-script-excerpt"
						value={useSiteExcerptDefault ? (siteExcerptDefault ? 'excerpt' : 'none') : scriptRowTextMode}
						disabled={useSiteExcerptDefault}
						onChange={(e) => setScriptRowTextMode(e.target.value as ScriptRowTextMode)}
					>
						<option value="none">No text</option>
						<option value="excerpt">Excerpt (úryvok)</option>
						<option value="full">Full text (no pieces)</option>
					</Form.Select>
					<Form.Text className="text-muted">
						Script text shown in the collapsed story row, for your account only. Admins set
						the site default under Connection / script timing settings.
					</Form.Text>
				</Form.Group>

				<Form.Group className="mb-3">
					<Form.Label htmlFor="profile-script-row-text-scale">
						{friendlyLabel('scriptRowTextScale')}
					</Form.Label>
					<Form.Select
						id="profile-script-row-text-scale"
						value={String(scriptRowTextScale)}
						onChange={(e) => setScriptRowTextScale(Number(e.target.value))}
					>
						<option value="1">Standard (100%)</option>
						<option value="1.25">Large (125%)</option>
						<option value="1.5">Extra large (150%)</option>
						<option value="1.75">Huge (175%)</option>
						<option value="2">Maximum (200%)</option>
						{LISTED_SCRIPT_ROW_TEXT_SCALES.includes(scriptRowTextScale) ? null : (
							<option value={String(scriptRowTextScale)}>
								Custom ({Math.round(scriptRowTextScale * 100)}%)
							</option>
						)}
					</Form.Select>
					<Form.Text className="text-muted">
						Scales only the excerpt/full script text in collapsed story rows, not titles or piece text.
					</Form.Text>
				</Form.Group>

				<Button type="submit" variant="primary">
					Save profile
				</Button>
			</Form>
		</>
	)
}
