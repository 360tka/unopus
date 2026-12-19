/** Best-effort message from a thrown value: Error, or any object with a string `message`. */
export function errorMessage(e: unknown, fallback: string): string {
	if (e instanceof Error) return e.message
	if (typeof e === 'object' && e !== null) {
		const message = (e as { message?: unknown }).message
		if (typeof message === 'string' && message) return message
	}
	return fallback
}

/** Settings acks carry the settings object on success; a refusal arrives as an Error (or nothing). Throws unless explicit success. */
export function assertSettingsAck(ack: unknown): void {
	if (ack instanceof Error) throw ack
	if (!ack || typeof ack !== 'object') throw new Error('The server did not confirm the change')
}
