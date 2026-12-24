/**
 * Single-writer guard. The Harness is the only writer of `data/state.sqlite`, and two processes
 * on one database would work the same projects twice, so a second copy must refuse to start.
 *
 * `swarm.sh` checks its own pid file first; this covers the case where someone runs the entry
 * point directly, or two `swarm.sh` invocations race. The lock records the owner's pid and is
 * taken over when that pid is gone, so a crash never leaves a swarm that cannot start.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

export interface Lock {
	/** Removes the lock if this process still owns it. */
	release(): void;
}

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else; anything else is gone.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Take the lock at `path`, or throw with what the other process is. `O_EXCL` is the whole
 * mechanism: only one create can win, so the check and the claim are one step.
 */
export function acquireLock(path: string): Lock {
	const claim = (): number => {
		const fd = openSync(path, "wx");
		writeSync(fd, String(process.pid));
		return fd;
	};

	let fd: number;
	try {
		fd = claim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const owner = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
		if (alive(owner)) {
			throw new Error(`another rand-swarm is running as pid ${owner} (lock ${path})`);
		}
		// The owner is gone: its lock is stale. Remove it and claim again; if another process
		// wins that race, its claim fails and it reports the winner.
		unlinkSync(path);
		fd = claim();
	}
	closeSync(fd);

	return {
		release() {
			try {
				// Only remove the lock if it is still ours.
				if (Number.parseInt(readFileSync(path, "utf8").trim(), 10) === process.pid) unlinkSync(path);
			} catch {
				// Already gone, or unreadable: nothing to clean up.
			}
		},
	};
}
