import { Button, Modal } from 'react-bootstrap'
import { useState } from 'react'
import { ipcAPI } from '~/lib/IPC'
import { assertSettingsAck, errorMessage } from '~/lib/errorMessage'
import { useToasts } from '../toasts/useToasts'
import { reloadToastBody } from '../toasts/reloadToastBody'

export function ResetToDefaults() {
	const [showDelete, setShowDelete] = useState(false)
	const toasts = useToasts()
	const handleDeleteClose = () => setShowDelete(false)

	const deletePart = (e: React.MouseEvent) => {
		e.preventDefault()
		e.stopPropagation()

		setShowDelete(true)
	}
	const performDeletePart = () => {
		ipcAPI
			.resetSettings()
			.then((ack) => {
				const warning = assertSettingsAck(ack)
				if (!warning) {
					window.location.reload()
					return
				}
				// Committed, but a follow-up read failed: close the dialog, explain, and let the user reload.
				handleDeleteClose()
				toasts.show({
					headerContent: 'Reset done',
					bodyContent: reloadToastBody(warning),
					autohide: 0
				})
			})
			.catch((e) => {
				console.error('Error resetting settings:', e)
				toasts.show({
					headerContent: 'Reset failed',
					bodyContent: errorMessage(e, 'Unknown error')
				})
			})
	}

	return (
		<>
			<Button onClick={deletePart} variant="warning">
				Reset to defaults
			</Button>

			<Modal show={showDelete} onHide={handleDeleteClose}>
				<Modal.Header closeButton>
					<Modal.Title>Reset to defaults</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					Are you sure you want to wipe all piece/part/segment types and reseed them from{' '}
					<code>/assets/</code>? Connection settings are kept, as are site volume defaults for types
					that exist again after the reseed (defaults for custom types are removed). This cannot be
					undone.
				</Modal.Body>
				<Modal.Footer>
					<Button variant="secondary" onClick={handleDeleteClose}>
						Cancel
					</Button>
					<Button variant="danger" onClick={performDeletePart}>
						Reset
					</Button>
				</Modal.Footer>
			</Modal>
		</>
	)
}
