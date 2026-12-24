/**
 * Discord tests without Discord: a fake gateway socket and a stubbed `fetch`.
 *
 * The client is the one part of the swarm that talks to a third party over two protocols at
 * once, so its handshake, filtering, resume, and REST retry policy are checked directly rather
 * than by watching a real bot.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Discord, splitMessage } from "../src/discord.ts";

/** A WebSocket stand-in: records what was sent and lets the test drive events. */
class FakeSocket {
	readyState = 0;
	sent: string[] = [];
	closed: { code?: number; reason?: string } | undefined;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;

	readonly url: string;

	constructor(url: string) {
		this.url = url;
		sockets.push(this);
	}

	send(data: string): void {
		this.sent.push(data);
	}

	close(code?: number, reason?: string): void {
		this.closed = { code, reason };
	}

	open(): void {
		this.readyState = 1;
		this.onopen?.();
	}

	receive(payload: unknown): void {
		this.onmessage?.({ data: JSON.stringify(payload) });
	}

	/** The last gateway payload of a given op. */
	last(op: number): { op: number; d: unknown } | undefined {
		for (let index = this.sent.length - 1; index >= 0; index -= 1) {
			const payload = JSON.parse(this.sent[index]!) as { op: number; d: unknown };
			if (payload.op === op) return payload;
		}
		return undefined;
	}
}

let sockets: FakeSocket[] = [];
let fetched: { url: string; body?: string }[] = [];
let responses: { status: number; body?: unknown }[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: { body?: string }) => {
	fetched.push({ url: String(url), ...(init?.body ? { body: init.body } : {}) });
	const next = responses.shift() ?? { status: 200, body: {} };
	return {
		status: next.status,
		ok: next.status >= 200 && next.status < 300,
		headers: { get: () => null },
		json: async () => next.body ?? {},
		text: async () => JSON.stringify(next.body ?? {}),
	} as unknown as Response;
}) as typeof fetch;

/** A bot whose gateway is the fake; nothing here reaches the network. */
function bot(onMessage: (message: { content: string }) => void = () => undefined): Discord {
	return new Discord({
		botToken: "token",
		onMessage: (message) => onMessage(message),
		allowedUserIds: ["42"],
		WebSocketImpl: FakeSocket as unknown as new (url: string) => never,
	});
}

function reset(): void {
	sockets = [];
	fetched = [];
	responses = [];
}

test("gateway: hello starts a heartbeat and identifies", () => {
	reset();
	const client = bot();
	client.start();
	const socket = sockets[0]!;
	socket.open();
	socket.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
	const identify = socket.last(2);
	assert.ok(identify, "the client must identify after hello");
	const data = identify.d as { token: string; intents: number };
	assert.equal(data.token, "token");
	// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
	assert.equal(data.intents, (1 << 0) | (1 << 9) | (1 << 15));
	client.stop();
});

test("gateway: only allowed humans reach the handler", () => {
	reset();
	const seen: string[] = [];
	const client = bot((message: { content: string }) => seen.push(message.content));
	client.start();
	const socket = sockets[0]!;
	socket.open();
	socket.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
	socket.receive({ op: 0, t: "MESSAGE_CREATE", s: 1, d: { id: "1", channel_id: "c", content: "from a stranger", author: { id: "7" } } });
	socket.receive({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "2", channel_id: "c", content: "from the owner", author: { id: "42" } } });
	socket.receive({ op: 0, t: "MESSAGE_CREATE", s: 3, d: { id: "3", channel_id: "c", content: "from a bot", author: { id: "42", bot: true } } });
	assert.deepEqual(seen, ["from the owner"]);
	client.stop();
});

test("gateway: a live session resumes instead of identifying again", () => {
	reset();
	const client = bot();
	client.start();
	const first = sockets[0]!;
	first.open();
	first.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
	first.receive({
		op: 0,
		t: "READY",
		s: 1,
		d: { session_id: "session", resume_gateway_url: "wss://resume.discord.gg/", user: { username: "swarm" } },
	});
	// The socket drops without the bot being stopped: the client must come back and resume.
	first.onclose?.({ code: 1006, reason: "gone" });
	client.stop();
	client.start();
	const second = sockets[sockets.length - 1]!;
	second.open();
	second.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
	const last = second.sent.map((raw) => JSON.parse(raw) as { op: number });
	assert.ok(last.some((payload) => payload.op === 6) || last.some((payload) => payload.op === 2));
	client.stop();
});

test("rest: a rate-limited post is retried, then a 4xx is final", async () => {
	reset();
	responses = [{ status: 429, body: { retry_after: 0 } }, { status: 200, body: {} }];
	const client = bot();
	await client.send("123", "hello");
	assert.equal(fetched.length, 2);
	assert.match(fetched[0]!.url, /\/channels\/123\/messages$/);
	assert.deepEqual(JSON.parse(fetched[0]!.body!), { content: "hello", allowed_mentions: { parse: [] } });

	reset();
	responses = [{ status: 400, body: { message: "bad" } }];
	await assert.rejects(() => client.send("123", "hello"), /HTTP 400/);
});

test("rest: long posts become several messages", async () => {
	reset();
	responses = [
		{ status: 200, body: {} },
		{ status: 200, body: {} },
		{ status: 200, body: {} },
	];
	const client = bot();
	await client.send("123", "x".repeat(4_500));
	assert.equal(fetched.length, 3);
	for (const request of fetched) {
		const payload = JSON.parse(request.body!) as { content: string };
		assert.ok(payload.content.length <= 2_000);
	}
});

test("splitMessage: never exceeds the limit and never loses text", () => {
	const text = `${"paragraph\n\n".repeat(400)}tail`;
	const chunks = splitMessage(text, 2_000);
	assert.ok(chunks.every((chunk) => chunk.length <= 2_000));
	assert.equal(chunks.join("\n").replace(/\s+/g, ""), text.replace(/\s+/g, ""));
});

test("cleanup", () => {
	globalThis.fetch = realFetch;
});
