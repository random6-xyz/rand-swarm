/**
 * Conversation provisioning: the one place that decides how a project agent and a subagent are
 * configured.
 *
 * Both the boot path (projects listed in config.yaml) and `add_project` create the same kind of
 * conversation, so the two go through this module rather than repeating the configure call —
 * a project registered at runtime must be identical to one that was there at startup. The boot
 * path also re-applies the project settings to existing conversations, so a prompt or tool
 * change in this repository reaches the projects that already exist.
 */
import { readFileSync } from "node:fs";
import { configure } from "@earendil-works/pi-durable";
import type { ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { CODEMODE_ONLY } from "./codemode.ts";
import type { SwarmConfig } from "./config.ts";

const PROMPT_DIR = new URL("../prompts/", import.meta.url);

/** One packaged prompt, verbatim. */
export function readPrompt(name: string): string {
	return readFileSync(new URL(`${name}.md`, PROMPT_DIR), "utf8").trim();
}

/**
 * The tools a project agent is denied: `write`, `edit`, `bash`. The project agent schedules — it
 * triages issues, reads the repository, delegates the work, reviews the result, merges when
 * allowed — and never changes a repository itself. `read` stays: a scheduler has to be able to
 * look. Subagents get all four back.
 */
export const IMPLEMENTATION_TOOLS: readonly ToolRegistration[] = (CodingTools.tools ?? []).filter(
	(tool) => tool.name !== "read",
);

/**
 * Apply the settings every project conversation carries: its own working directory, the project
 * model, the project prompt, code mode only, and no implementation tools.
 */
export async function configureProjectConversation(
	tx: Tx,
	config: SwarmConfig,
	conversationId: number,
	path: string,
): Promise<void> {
	const agent = config.agents.project;
	await configure(tx, conversationId as never, {
		cwd: path,
		modelTools: CODEMODE_ONLY,
		model: { provider: agent.provider, modelId: agent.model },
		thinkingLevel: agent.thinkingLevel,
		instructions: readPrompt("project"),
		tools: { remove: IMPLEMENTATION_TOOLS },
		...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
	});
}

/**
 * Create a project's conversation inside the caller's commit. Returns the conversation id.
 */
export async function createProjectConversation(tx: Tx, config: SwarmConfig, path: string): Promise<number> {
	const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
	await configureProjectConversation(tx, config, conversation.id as unknown as number, path);
	return conversation.id as unknown as number;
}

/**
 * Configure a subagent's conversation inside the caller's commit: the caller's working directory
 * (a task-owned conversation copies it), the subagent model and prompt, and no `delegate` tool —
 * delegation is one level deep. `remove` is what the copy loses — the caller's `delegate`.
 *
 * This replaces the project agent's tool filter wholesale, so the implementation tools the
 * project agent does not have are back: the subagent is the one that edits and runs code.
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
