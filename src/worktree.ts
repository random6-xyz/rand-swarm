/**
 * Git worktree housekeeping: the subagents work in worktrees beside a project's checkout, and
 * nothing else ever removes them. A merged pull request's worktree is done with; one with
 * uncommitted changes is kept and reported, never deleted.
 */
import { resolve } from "node:path";

/** Run a program and collect its output; rejects on a nonzero exit. Injected to stay testable. */
export type CommandRunner = (
	command: string,
	args: readonly string[],
	options?: { cwd?: string; input?: string; timeoutMs?: number },
) => Promise<string>;

export interface WorktreeEntry {
	path: string;
	/** Branch the worktree has checked out, without `refs/heads/`. Absent when detached or bare. */
	branch?: string;
}

/** Parse `git worktree list --porcelain` into path/branch pairs. */
export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	let path: string | undefined;
	let branch: string | undefined;
	const flush = (): void => {
		if (path) entries.push({ path, ...(branch ? { branch } : {}) });
		path = undefined;
		branch = undefined;
	};
	for (const line of porcelain.split("\n")) {
		if (line.trim() === "") {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) path = line.slice("worktree ".length).trim();
		else if (line.startsWith("branch ")) branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
	}
	flush();
	return entries;
}

/**
 * Remove the worktrees whose branch belongs to a merged pull request, as long as the worktree has
 * nothing uncommitted in it. The main checkout is never touched, and a dirty worktree is kept and
 * logged: a branch that is merged may still hold work nobody committed.
 */
export async function removeMergedWorktrees(
	repoPath: string,
	mergedBranches: ReadonlySet<string>,
	run: CommandRunner,
	log: (message: string) => void,
): Promise<string[]> {
	if (mergedBranches.size === 0) return [];
	const entries = parseWorktreeList(await run("git", ["worktree", "list", "--porcelain"], { cwd: repoPath }));
	const main = resolve(repoPath);
	const removed: string[] = [];
	for (const [index, entry] of entries.entries()) {
		// git always lists the main checkout first; its path is the project itself.
		if (index === 0 || resolve(entry.path) === main) continue;
		if (!entry.branch || !mergedBranches.has(entry.branch)) continue;
		try {
			const dirty = (await run("git", ["status", "--porcelain"], { cwd: entry.path })).trim();
			if (dirty !== "") {
				log(`worktree ${entry.path} (${entry.branch}) has uncommitted changes; keeping it`);
				continue;
			}
			await run("git", ["worktree", "remove", entry.path], { cwd: repoPath });
			removed.push(entry.path);
		} catch (error) {
			log(`could not remove worktree ${entry.path}: ${(error as Error).message}`);
		}
	}
	if (removed.length > 0) await run("git", ["worktree", "prune"], { cwd: repoPath }).catch(() => undefined);
	return removed;
}
