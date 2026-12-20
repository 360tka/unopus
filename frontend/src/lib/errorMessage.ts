/** Best-effort message from a thrown value: Error, or any object with a string `message`. */
export function errorMessage(e: unknown, fallback: string): string {
	if (e instanceof Error) return e.message
	if (typeof e === 'object' && e !== null) {
		const message = (e as { message?: unknown }).message
		if (typeof message === 'string' && message) return message
	}
	return fallback
}

/**
 * Reset/reload acks are `{ ok: true, warning? }` or `{ ok: false, error }` (an Error does not survive
 * the socket). Throws unless explicit success; returns the warning of a committed-but-unread change.
 */
export function assertSettingsAck(ack: unknown): string | undefined {
	if (ack instanceof Error) throw ack
	if (typeof ack === 'object' && ack !== null && (ack as { ok?: unknown }).ok === true) {
		const warning = (ack as { warning?: unknown }).warning
		return typeof warning === 'string' && warning ? warning : undefined
	}
	const error = (ack as { error?: unknown } | null | undefined)?.error
	throw new Error(
		typeof error === 'string' && error ? error : 'The server did not confirm the change'
	)
}

/** Create acks are the created row, or `{ error }` when refused. Throws unless the row came back. */
export function assertCreated<T extends { id: string }>(ack: T | undefined, fallback: string): T {
	if (typeof ack?.id === 'string') return ack
	const error = (ack as { error?: unknown } | undefined)?.error
	throw new Error(typeof error === 'string' && error ? error : fallback)
}
