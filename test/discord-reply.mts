/**
 * Discord reply probe: a message in the supervisor channel steers the agent and the agent's
 * answer is posted back to that channel.
 *
 * Uses a fake Discord fetch to capture posts, and the real model, so it checks the whole path:
 * routing, steering a busy run, answer extraction, and the single post per answer.
 *
 *   node test/discord-reply.mts [/tmp/scratch]
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Discord } from "../src/discord.ts";
import { Swarm } from "../src/agents.ts";
import { loadConfig } from "../src/config.ts";
import { scratch } from "./scratch.mts";

const CHANNEL = "chan-supervisor";
const env = scratch({ discordChannel: CHANNEL });
const config = loadConfig(env.config);

interface Post {
	url: string;
	content: string;
}
const posts: Post[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: { body?: string }) => {
	// Only Discord is faked; the model provider's requests go through to the network.
	if (!String(url).startsWith("https://discord.com/api/")) return realFetch(url as never, init as never);
	const body = init?.body ? (JSON.parse(init.body) as { content?: string }) : {};
	posts.push({ url: String(url), content: body.content ?? "" });
	return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const fakeDiscord = new Discord({ botToken: "probe", onMessage: () => undefined });
const clock = (): string => `${new Date().toISOString().slice(11, 19)}`;
const swarm = new Swarm({ config, discord: fakeDiscord, log: (message) => console.log(`${clock()} [log] ${message}`) });
await swarm.start();
const harness = swarm.handle();

/** Wait until the predicate holds, polling the captured posts. */
async function until(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`timed out waiting for ${label}`);
}

// 1) Idle: the message starts a run and the answer is posted back to the channel.
const started = Date.now();
await swarm.onDiscordMessage(CHANNEL, "Reply with exactly: PONG-FIRST", "m-idle");
await until(() => posts.length > 0, 120_000, "the first reply");
console.log(`first reply after ${((Date.now() - started) / 1000).toFixed(1)}s: ${JSON.stringify(posts[0]!)}`);

// 2) Busy: a message while a run is working steers that run, and its answer is posted once.
posts.length = 0;
const conversation = await harness.conversation(1 as never, BACKGROUND_CONTEXT);
const busy = await conversation!.submit(
	{ type: "input", content: "Use bash to run `sleep 20`, then reply with exactly: FIRST" },
	BACKGROUND_CONTEXT,
);
await new Promise((resolve) => setTimeout(resolve, 3_000));
await swarm.onDiscordMessage(CHANNEL, "Never mind the sleep. Reply with exactly: STEERED", "m-steer");
const steeredAt = Date.now();
const settled = await busy.wait(BACKGROUND_CONTEXT);
console.log(`busy run settled ${settled.status}; steer sent ${((Date.now() - steeredAt) / 1000).toFixed(1)}s before its end`);
await until(() => posts.length > 0, 120_000, "the reply to the steering message");
await new Promise((resolve) => setTimeout(resolve, 3_000));
console.log(`replies posted for the steered run: ${posts.length}`);
for (const post of posts) console.log(`  ${post.url} -> ${JSON.stringify(post.content)}`);

const steerWorked = posts.some((post) => post.content.includes("STEERED"));
const oneReply = posts.length === 1;
console.log(`steer visible in the answer: ${steerWorked}; posted exactly once: ${oneReply}`);

globalThis.fetch = realFetch;
await swarm.stop();
env.clean();
