/**
 * Parallel delegation probe: a project agent (scheduler) launches several subagents at once.
 *
 * The scheduler has no coding tools, so all work goes through `delegate`. One codemode script
 * calling `Promise.all([tools.delegate(...), tools.delegate(...)])` must run both subagent
 * conversations concurrently — two independent conversations, overlapping in time.
 *
 *   node test/parallel-delegate.mts [/tmp/scratch]
 */
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Swarm } from "../src/agents.ts";
import { loadConfig } from "../src/config.ts";
import { readState } from "../src/state.ts";
import { scratch } from "./scratch.mts";

const env = scratch({ projects: ["par"] });
const config = loadConfig(env.config);
const started = Date.now();
const clock = (): string => `+${((Date.now() - started) / 1000).toFixed(1)}s`;

const swarm = new Swarm({ config, log: (message) => console.log(`${clock()} [log] ${message}`) });
await swarm.start();
const harness = swarm.handle();
const state = await readState(harness, BACKGROUND_CONTEXT);
const project = state.projects["par"];
if (!project?.conversationId) throw new Error("the scratch project was not registered");

const conversation = await harness.conversation(project.conversationId as never, BACKGROUND_CONTEXT);
const submission = await conversation!.submit(
	{
		type: "input",
		content:
			"Use ONE codemode script with Promise.all to run two delegates in parallel. " +
			'Task 1: "Use bash to run `sleep 25`, then reply with exactly: A". ' +
			'Task 2: "Use bash to run `sleep 25`, then reply with exactly: B". ' +
			"Then reply with both results on one line.",
	},
	BACKGROUND_CONTEXT,
);
const settled = await submission.wait(BACKGROUND_CONTEXT);
console.log(`${clock()} project run settled: ${settled.status} (elapsed ${((Date.now() - started) / 1000).toFixed(1)}s)`);

// Subagent conversations are task-owned; the project conversation is ownerless.
const conversations = await harness.commit((tx) => tx.scanConversations({}, 50), BACKGROUND_CONTEXT);
const children = conversations.items.filter((item) => item.id !== project.conversationId);
console.log(`${clock()} conversations: ${conversations.items.map((item) => item.id).join(", ")}`);
console.log(`subagent conversations: ${children.length} (${children.map((item) => item.id).join(", ")})`);

// The task table records when each subagent's generation ran: overlapping windows prove the
// two subagents really worked at the same time rather than one after the other.
const db = new DatabaseSync(config.database, { readOnly: true });
const ids = children.map((item) => item.id);
const rows = db
	.prepare(`select conversation_id, kind, record from tasks where conversation_id in (${ids.map(() => "?").join(",")})`)
	.all(...(ids as never[])) as { conversation_id: number; kind: string; record: string }[];
const tasks = rows.map((row) => {
	const record = JSON.parse(row.record) as { startedAt?: number; endedAt?: number };
	return { conversation_id: row.conversation_id, kind: row.kind, started_at: record.startedAt ?? null, ended_at: record.endedAt ?? null };
});
tasks.sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0));
const base = Math.min(...tasks.map((task) => task.started_at ?? Infinity));
for (const task of tasks) {
	const at = (value: number | null): string => (value === null ? "-" : `+${((value - base) / 1000).toFixed(1)}s`);
	console.log(`  conv ${task.conversation_id} ${task.kind}: ${at(task.started_at)} → ${at(task.ended_at)}`);
}
const generations = tasks.filter((task) => task.kind === "pi.generation" && task.started_at && task.ended_at);
const overlaps = generations.some((a, i) => generations.slice(i + 1).some((b) => (a.started_at ?? 0) < (b.ended_at ?? 0) && (b.started_at ?? 0) < (a.ended_at ?? 0)));
console.log(`subagent generations overlapped in time: ${overlaps}`);

await swarm.stop();
env.clean();
