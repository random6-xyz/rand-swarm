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
	/** Whether the project's agent may merge pull requests into `baseBranch`. */
	merge: boolean;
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

export const SUPERVISOR = "supervisor";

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
