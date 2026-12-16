// Serialize every Core write — segment diffs, part diffs, full rundown publishes,
// hard deletes, and deferred replays all share one chain. Payloads are built
// inside the queued task, so a write always carries the newest committed truth
// at the moment it executes and an older prepared write can never overwrite a
// newer one. Ordering between any two writes is commit order, not network luck.
let coreSendChain: Promise<void> = Promise.resolve()

export function enqueueCoreSend<T>(fn: () => Promise<T>): Promise<T> {
	const result = coreSendChain.then(fn)
	coreSendChain = result.then(
		() => undefined,
		() => undefined
	)
	return result
}
