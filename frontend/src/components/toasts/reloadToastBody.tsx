import { Button } from 'react-bootstrap'

/** Toast body with an explicit Reload action — never reload behind the user's back. */
export function reloadToastBody(message: string) {
	return (
		<div>
			<p className="mb-2">{message}</p>
			<Button size="sm" variant="primary" onClick={() => window.location.reload()}>
				Reload
			</Button>
		</div>
	)
}
