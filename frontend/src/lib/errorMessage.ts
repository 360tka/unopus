/** Best-effort message from a thrown value: Error, or any object with a string `message`. */
export function errorMessage(e: unknown, fallback: string): string {
	if (e instanceof Error) return e.message
	if (typeof e === 'object' && e !== null) {
		const message = (e as { message?: unknown }).message
		if (typeof message === 'string' && message) return message
	}
	return fallback
}
