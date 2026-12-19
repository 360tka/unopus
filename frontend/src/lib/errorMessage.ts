/** Best-effort message from a thrown value: Error, or any object with a string `message`. */
export function errorMessage(e: unknown, fallback: string): string {
	if (e instanceof Error) return e.message
	if (typeof e === 'object' && e !== null) {
		const message = (e as { message?: unknown }).message
		if (typeof message === 'string' && message) return message
	}
	return fallback
}

/** Reset/reload acks are `{ ok: true }` or `{ ok: false, error }` (an Error does not survive the socket). Throws unless explicit success. */
export function assertSettingsAck(ack: unknown): void {
	if (ack instanceof Error) throw ack
	if (typeof ack === 'object' && ack !== null && (ack as { ok?: unknown }).ok === true) return
	const error = (ack as { error?: unknown } | null | undefined)?.error
	throw new Error(
		typeof error === 'string' && error ? error : 'The server did not confirm the change'
	)
}
