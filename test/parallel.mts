/**
 * Parallelism probe: several projects must work at the same time, not one after another.
 *
 * One process, one Harness, one database, N conversations with model calls in flight at once.
 * Prints each project's start and end, so the overlap is visible in the timestamps.
 *
 *   node test/parallel.mts [/tmp/scratch]
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Swarm } from "../src/agents.ts";
import { loadConfig } from "../src/config.ts";
import { readState } from "../src/state.ts";
import { scratch } from "./scratch.mts";

const names = ["par-a", "par-b", "par-c"];
const env = scratch({ projects: names });
const config = loadConfig(env.config);

const clock = (started: number): string => `+${((Date.now() - started) / 1000).toFixed(1)}s`;
const started = Date.now();

const swarm = new Swarm({ config, log: (message) => console.log(`${clock(started)} [log] ${message}`) });
await swarm.start();
const harness = swarm.handle();

const state = await readState(harness, BACKGROUND_CONTEXT);
const targets = names.map((name) => ({ name, conversationId: state.projects[name]?.conversationId }));

// Every conversation gets work before any of them finishes; serial execution would show
// `par-b start` only after `par-a done`.
const results = await Promise.all(
	targets.map(async ({ name, conversationId }) => {
		if (!conversationId) throw new Error(`${name} was not registered`);
		const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
		console.log(`${clock(started)} ${name} start`);
		const submission = await conversation!.submit(
			{ type: "input", content: "Run `sleep 15` with bash, then reply with the output of `basename $PWD`." },
			BACKGROUND_CONTEXT,
		);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		console.log(`${clock(started)} ${name} ${settled.status}`);
		return settled.status;
	}),
);

console.log(`${clock(started)} all done: ${JSON.stringify(results)}`);
await swarm.stop();
env.clean();
