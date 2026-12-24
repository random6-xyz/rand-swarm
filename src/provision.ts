/**
 * Conversation provisioning: the one place that decides how a project agent is configured.
 *
 * Both the boot path (projects listed in config.yaml) and `add_project` create the same kind of
 * conversation, so the two go through this module rather than repeating the configure call —
 * a project registered at runtime must be identical to one that was there at startup.
 */
import { readFileSync } from "node:fs";
import { configure } from "@earendil-works/pi-durable";
import type { ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { CODEMODE_ONLY } from "./codemode.ts";
import type { SwarmConfig } from "./config.ts";

const PROMPT_DIR = new URL("../prompts/", import.meta.url);

/** One packaged prompt, verbatim. */
export function readPrompt(name: string): string {
	return readFileSync(new URL(`${name}.md`, PROMPT_DIR), "utf8").trim();
}

/**
 * Create a project's conversation inside the caller's commit: its own working directory, the
 * project model, the project prompt, and code mode only. Returns the conversation id.
 */
export async function createProjectConversation(tx: Tx, config: SwarmConfig, path: string): Promise<number> {
	const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
	const agent = config.agents.project;
	await configure(tx, conversation.id, {
		cwd: path,
		modelTools: CODEMODE_ONLY,
		model: { provider: agent.provider, modelId: agent.model },
		thinkingLevel: agent.thinkingLevel,
		instructions: readPrompt("project"),
		...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
	});
	return conversation.id as unknown as number;
}

/**
 * Configure a subagent's conversation inside the caller's commit: the caller's working directory
 * (a task-owned conversation copies it), the subagent model and prompt, and no `delegate` tool —
 * delegation is one level deep. `remove` is what the copy loses — the caller's `delegate`.
 */
export async function configureSubagent(
	tx: Tx,
	config: SwarmConfig,
	conversationId: number,
	remove: readonly ToolRegistration[],
): Promise<void> {
	const agent = config.agents.subagent;
	await configure(tx, conversationId as never, {
		modelTools: CODEMODE_ONLY,
		model: { provider: agent.provider, modelId: agent.model },
		thinkingLevel: agent.thinkingLevel,
		instructions: readPrompt("subagent"),
		tools: { remove },
		...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
	});
}
