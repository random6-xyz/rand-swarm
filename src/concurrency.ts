/**
 * Concurrency limiting for model (API) requests.
 *
 * `runtime.maxConcurrentRequests` in config.yaml caps how many provider requests the whole swarm
 * may have in flight at once — supervisor, projects, and subagents together. The cap is a FIFO
 * semaphore rather than a refusal: a request that finds every slot busy waits its turn, so a
 * burst of parallel subagents queues up instead of failing.
 */
export type Release = () => void;

export class Semaphore {
	readonly limit: number;
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(limit: number) {
		if (!Number.isInteger(limit) || limit < 1) {
			throw new Error(`a semaphore limit must be an integer of 1 or more, got ${limit}`);
		}
		this.limit = limit;
	}

	/** Slots currently held. */
	get inFlight(): number {
		return this.active;
	}

	/** Requests waiting for a slot. */
	get waiting(): number {
		return this.waiters.length;
	}

	/** Wait for a slot; the returned function frees it (idempotent). */
	async acquire(): Promise<Release> {
		if (this.active < this.limit) this.active += 1;
		else await new Promise<void>((resolve) => this.waiters.push(resolve));
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.waiters.shift();
			// A queued waiter takes over the slot directly; nothing else to account for.
			if (next) next();
			else this.active -= 1;
		};
	}
}
