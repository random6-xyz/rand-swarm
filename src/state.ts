/**
 * Durable swarm state: the projects that exist and which conversation runs each one.
 *
 * Pi Durable already stores every conversation, task, entry, and usage record, and an agent
 * message is just a submission to the recipient's conversation, so nothing here duplicates
 * that. What the swarm needs beyond the conversations is small: the project registry.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";

/** One project the swarm works on: an external repository the user points us at. */
export type ProjectRecord = {
	id: string;
	name: string;
	repo: string;
	/** Working directory outside rand-swarm; never cloned into it. */
	path: string;
	baseBranch: string;
	/** Whether the project is active. Absent on old records means enabled. */
	enabled?: boolean;
	/** Whether the project's agent may merge pull requests into `baseBranch`. */
	merge: boolean;
	/** How many subagents the project's scheduler is advised to run at once. */
	recommendedParallelSubagents?: number;
	/** Shared GitHub Project number and owner, when the project is on the board. */
	projectOwner?: string;
	projectNumber?: number;
	/** Discord channel that talks to this project's agent. */
	channelId?: string;
	/** Conversation running the project agent. */
	conversationId?: number;
	createdAt: string;
};

export type SwarmState = {
	version: number;
	projects: Record<string, ProjectRecord>;
	/** ISO timestamp of the last supervisor sweep. */
	lastSweep?: JsonValue | undefined;
};

export const SwarmStateDoc = defineDoc<SwarmState & JsonObject>({
	kind: "swarm.state",
	version: 1,
	scope: "session",
	initial: () => ({ version: 1, projects: {} }),
	checkpointWhen: () => false,
});

/** What the swarm knows about one subagent conversation beyond its transcript. */
export type SubagentInfo = {
	version: number;
	/** Short English label the scheduler gave the work; empty until one is set. */
	title?: string | undefined;
	/** The delegate task that owns this conversation. */
	taskId?: number | undefined;
	/** Who delegated: the supervisor itself, or one project. */
	parentKind: "project" | "supervisor";
	/** The project id when `parentKind` is "project". */
	projectId?: string | undefined;
	createdAt: string;
	updatedAt: string;
};

/** Mutable per-subagent document: the title `set_title` rewrites and the monitor shows. */
export const SubagentDoc = defineDoc<SubagentInfo & JsonObject>({
	kind: "swarm.subagent",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ version: 1, parentKind: "project", createdAt: "", updatedAt: "" }),
	checkpointWhen: () => false,
});

export const SUPERVISOR = "supervisor";

/** Hard limit for a subagent title; 10 characters or fewer is the recommended length. */
export const TITLE_MAX = 30;

/**
 * Derive a fallback subagent title from a task brief when the caller gave none (a delegate
 * that omitted `title`, an adopted child of an older process, or a stored document whose title
 * was left empty). Deterministic and always a valid ASCII title within `TITLE_MAX`.
 */
export function deriveTitle(task: string | undefined, fallbackId?: number): string {
	const compact = (task ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	if (compact !== "") {
		const issue = compact.match(/#(\d+)\b/);
		if (issue) return `issue #${issue[1]}`;
		if (/\b(FIND|audit|triage|scan)\b/i.test(compact)) return "issue scan";
		if (/\b(RUNNER|verify|verification|QA)\b/i.test(compact)) return "verify";
		if (/\b(IMPL|implement|fix|refactor|bugfix)\b/i.test(compact)) return "impl";
		const ascii = compact.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim();
		if (ascii !== "") return ascii.slice(0, TITLE_MAX).trim();
	}
	return `task ${fallbackId ?? "?"}`;
}

export function nowIso(): string {
	return new Date().toISOString();
}

export function emptyState(): SwarmState {
	return { version: 1, projects: {} };
}

export function newId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Read the whole state, treating an absent document as the initial one. */
export async function readState(reader: Pick<Harness, "snapshot">, context: Context): Promise<SwarmState> {
	return (await reader.snapshot(SwarmStateDoc, context)) ?? emptyState();
}

/** The state inside a commit; edits to the returned draft are stored with the commit. */
export async function stateIn(tx: Tx): Promise<Draft<SwarmState>> {
	return tx.doc(SwarmStateDoc);
}

export function projectList(state: SwarmState): ProjectRecord[] {
	return Object.values(state.projects).sort((a, b) => a.id.localeCompare(b.id));
}
