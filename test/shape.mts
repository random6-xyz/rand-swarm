/**
 * Structural probe: what the harness actually offers each kind of conversation.
 *
 * Faster and more precise than asking a model: resolve each conversation's agent and print its
 * tools, so "code mode only" and "a subagent cannot delegate" are checked directly.
 *
 *   node test/shape.mts [/tmp/scratch]
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Swarm } from "../src/agents.ts";
import { loadConfig } from "../src/config.ts";
import { readState } from "../src/state.ts";
import { SUPERVISOR_CONVERSATION } from "../src/tools.ts";
import { scratch } from "./scratch.mts";

const env = scratch({ projects: ["shape"] });
const config = loadConfig(env.config);
const swarm = new Swarm({ config, log: (message) => console.log(`[log] ${message}`) });
await swarm.start();
const harness = swarm.handle();

async function describe(label: string, conversationId: number): Promise<void> {
	const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
	if (!conversation) {
		console.log(`${label} (${conversationId}): missing`);
		return;
	}
	const agent = await conversation.agent(BACKGROUND_CONTEXT);
	console.log(`${label} (${conversationId})`);
	console.log(`  offered:  ${agent.tools.map((tool) => tool.name).join(", ")}`);
	console.log(`  callable: ${agent.callable.map((tool) => tool.name).join(", ")}`);
	console.log(`  cwd:      ${agent.cwd ?? "(none)"}`);
	console.log(`  model:    ${agent.model ? `${agent.model.provider}/${agent.model.modelId}` : "(none)"}`);
}

await describe("supervisor", SUPERVISOR_CONVERSATION as unknown as number);

const state = await readState(harness, BACKGROUND_CONTEXT);
const project = Object.values(state.projects).find((candidate) => candidate.conversationId);
if (!project?.conversationId) throw new Error("the scratch project was not registered");
await describe(`project ${project.id}`, project.conversationId);

// A subagent conversation exists only while a delegation runs, so make one by delegating.
const conversation = await harness.conversation(project.conversationId as never, BACKGROUND_CONTEXT);
const submission = await conversation!.submit(
	{ type: "input", content: "Use delegate: ask the subagent to reply with the names of every tool it can call." },
	BACKGROUND_CONTEXT,
);
console.log(`delegation: ${(await submission.wait(BACKGROUND_CONTEXT)).status}`);

const conversations = await harness.commit((tx) => tx.scanConversations({}, 20), BACKGROUND_CONTEXT);
const children = conversations.items.filter((item) => item.id !== SUPERVISOR_CONVERSATION && item.id !== project.conversationId);
for (const child of children) await describe("subagent", child.id as unknown as number);

await swarm.stop();
env.clean();
