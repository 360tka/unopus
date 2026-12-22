import { formatScriptReadingEstimate } from '~/util/scriptReadingTime'
import { useRundownScriptCps } from '~/hooks/useRundownScriptCps'

/**
 * Live mm:ss reading-time counter for script / voiceover text fields.
 * CPS comes from the rundown's presenter, else ApplicationSettings.scriptCps.
 */
export function ScriptReadingCounter({
	text,
	rundownId
}: {
	text: string | undefined | null
	rundownId: string
}) {
	const cps = useRundownScriptCps(rundownId)

	const estimate = formatScriptReadingEstimate(text, cps)

	return (
		<div className="script-reading-counter d-flex flex-wrap align-items-center gap-2 mt-1">
			<span className="font-monospace small text-muted" title={`${estimate.chars} characters @ ${cps} CPS`}>
				Read time: <strong className="text-body">{estimate.clock}</strong>
				<span className="ms-1">({cps} CPS)</span>
			</span>
		</div>
	)
}
