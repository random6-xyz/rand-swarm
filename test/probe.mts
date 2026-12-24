/**
 * End-to-end probe: boot a swarm on a scratch config and drive every path once.
 *
 * Talks to the real model, the real SQLite store, and the real `gh`. Run by hand after a change:
 *
 *   node test/probe.mts [/tmp/scratch]
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, LiveDoc } from "@earendil-works/pi-durable";
import { Swarm } from "../src/agents.ts";
import { loadConfig } from "../src/config.ts";
import { readState } from "../src/state.ts";
import { SUPERVISOR_CONVERSATION } from "../src/tools.ts";
import { scratch } from "./scratch.mts";

const env = scratch();
const config = loadConfig(env.config);
const swarm = new Swarm({ config, log: (message) => console.log(`[log] ${message}`) });
await swarm.start();
const harness = swarm.handle();

/** Submit one message and print the assistant's text and the tools it called. */
async function ask(conversationId: number, text: string, label: string): Promise<string | null> {
	const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
	if (!conversation) throw new Error(`no conversation ${conversationId}`);
	const submission = await conversation.submit({ type: "input", content: text }, BACKGROUND_CONTEXT);
	const settled = await submission.wait(BACKGROUND_CONTEXT);
	if (settled.status !== "done") {
		const live = await harness.snapshot(LiveDoc, conversationId as never, BACKGROUND_CONTEXT);
		console.log(`${label}: UNANSWERED ${JSON.stringify(live?.runFailure)}`);
		return null;
	}
	const entry = await harness.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
	const parts = ((entry?.model?.[0] as { content?: unknown[] } | undefined)?.content ?? []) as {
		type: string;
		text?: string;
		name?: string;
		arguments?: unknown;
	}[];
	const said = parts
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
	const called = parts
		.filter((part) => part.type === "toolCall")
		.map((part) => `${part.name}(${JSON.stringify(part.arguments).slice(0, 160)})`);
	console.log(`\n=== ${label} ===\ntools: ${called.join(" | ") || "none"}\n---\n${said.slice(0, 1200)}\n`);
	return said;
}

const demo = env.project("demo");
console.log(`booted ${env.config}`);

await ask(SUPERVISOR_CONVERSATION as unknown as number, "Reply with exactly: pong", "ping");

await ask(
	SUPERVISOR_CONVERSATION as unknown as number,
	`Register the repository at ${demo} as repo probe/demo, id demo, base branch main. Then reply with one line naming its id.`,
	"add-project",
);

let state = await readState(harness, BACKGROUND_CONTEXT);
console.log("projects:", JSON.stringify(state.projects));
const project = state.projects["demo"];
if (!project?.conversationId) throw new Error("add_project did not record a conversation");

await ask(project.conversationId, "Reply with the exact output of `echo project-alive` only.", "project-tools");

await ask(
	project.conversationId,
	'Send the supervisor a message with body exactly "project online". Then confirm in one line.',
	"project-to-supervisor",
);
await ask(SUPERVISOR_CONVERSATION as unknown as number, "What was the last message from the demo project? One line.", "supervisor-reads");

await ask(project.conversationId, "Use delegate for this task: report the output of `pwd`. Reply with just the answer.", "delegate");

// The registry must survive a read from outside the supervisor: same data, no stale copy.
state = await readState(harness, BACKGROUND_CONTEXT);
console.log("final state:", JSON.stringify(state.projects["demo"]));

await swarm.stop();
env.clean();
console.log("stopped");
