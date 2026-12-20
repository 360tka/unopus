const LABELS: Record<string, string> = {
	externalId: 'Reference ID',
	float: 'Floated (not in timing)',
	floated: 'Floated',
	skip: 'Skipped (not in timing)',
	editorChecked: 'Checked by editor',
	partType: 'Story type',
	pieceType: 'Element type',
	sync: 'Sync to Sofie',
	script: 'Script / voiceover',
	duration: 'Duration (seconds)',
	start: 'Start offset (seconds)',
	rank: 'Order',
	segmentType: 'Block type',
	coreUrl: 'Sofie Core address',
	corePort: 'Sofie Core port',
	ingestMediaRoot: 'Ingest media root folder',
	previewBaseUrl: 'GFX preview base URL',
	gfxEditorBaseUrl: 'GFX editor URL',
	whisperUrl: 'Whisper transcription URL',
	whisperLanguage: 'Whisper language code',
	expectedStartTime: 'Planned start',
	expectedEndTime: 'Planned end',
	isTemplate: 'Save as template',
	dailyTemplateRundownId: 'Daily template rundown',
	dailyCloneTime: 'Daily clone time',
	dailyCloneTimezone: 'Daily clone timezone',
	dailyClonePastDays: 'Days to keep generated (past)',
	dailyCloneAheadDays: 'Days to pre-generate (ahead)',
	dailyCloneWeekdays: 'Generation weekdays',
	mediaFolderPath: 'Clips watchfolder override',
	scriptCps: 'Script reading speed (CPS)',
	iluDurationMode: 'AUTO take after duration (site default)',
	durationMode: 'AUTO take after duration',
	showPartScriptExcerpt: 'Show script excerpt in story row (site default)',
	pieceVolumeDefaults: 'Default clip volume (new pieces)',
	showPartScriptExcerptProfile: 'Script text in story row',
	scriptRowTextScale: 'Story row text size',
	skipStatusUnlessEditorChecked: 'Show Skipped status unless editor-checked',
	requireEditorCheckForAir: 'Require editor check before on-air',
	ignoreCoreContentStatus: 'Ignore Sofie media status (sync rundown only)',
	imeteoApiKey: 'iMeteo Partner API key',
	imeteoForecastDay: 'iMeteo forecast day'
}

/**
 * Convert a field name to a human-friendly label.
 * Falls back to title-cased field name if no mapping exists.
 */
export function friendlyLabel(fieldName: string): string {
	return LABELS[fieldName] ?? fieldName.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())
}
