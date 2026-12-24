/**
 * Minimal Discord bot: a Gateway connection for incoming messages and REST for outgoing ones.
 *
 * Adapted from the `pi-discord-bridge` extension that already runs on this machine: the same
 * Gateway handshake, heartbeat, resume, and rate-limit handling, trimmed to what the swarm
 * needs — receive a message, hand it to a conversation, post a message to a channel.
 */
const API_BASE = "https://discord.com/api/v10";
const GATEWAY_URL = "wss://gateway.discord.gg/";
/** GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const MAX_MESSAGE_LENGTH = 2_000;

export interface DiscordMessage {
	id: string;
	channel_id: string;
	content: string;
	author?: { id: string; username: string; bot?: boolean };
}

export interface DiscordOptions {
	botToken: string;
	/** Receives every message from a user the bot may answer. */
	onMessage: (message: DiscordMessage) => void;
	/** Restricts who may drive the swarm; empty accepts everyone. */
	allowedUserIds?: readonly string[];
	log?: (message: string) => void;
	WebSocketImpl?: new (url: string) => WebSocketLike;
}

interface WebSocketLike {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Split text into chunks Discord accepts, preferring line breaks. */
export function splitMessage(text: string, limit = MAX_MESSAGE_LENGTH): string[] {
	const chunks: string[] = [];
	let rest = text.trim();
	while (rest.length > limit) {
		const window = rest.slice(0, limit);
		const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
		const end = cut > limit * 0.6 ? cut : limit;
		chunks.push(rest.slice(0, end).trimEnd());
		rest = rest.slice(end).trimStart();
	}
	if (rest.length > 0) chunks.push(rest);
	return chunks;
}

export class Discord {
	private readonly tokenValue: string;
	private readonly onMessage: DiscordOptions["onMessage"];
	private readonly allowed: ReadonlySet<string>;
	private readonly log: (message: string) => void;
	private readonly WebSocketImpl: new (url: string) => WebSocketLike;

	private socket: WebSocketLike | undefined;
	private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private heartbeatAcked = true;
	private sequence: number | null = null;
	private sessionId: string | null = null;
	private resumeUrl: string | null = null;
	private attempt = 0;
	private stopped = true;
	private sendChain: Promise<unknown> = Promise.resolve();

	constructor(options: DiscordOptions) {
		const credential = options.botToken;
		const impl = options.WebSocketImpl ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
		if (!impl) throw new Error("discord: this Node.js runtime has no WebSocket (Node.js 22 or newer is required)");
		this.tokenValue = credential;
		this.onMessage = options.onMessage;
		this.allowed = new Set(options.allowedUserIds ?? []);
		this.log = options.log ?? (() => undefined);
		this.WebSocketImpl = impl;
	}

	// ---- REST ---------------------------------------------------------------

	private async request<T>(path: string, init: { method?: string; body?: string } = {}): Promise<T> {
		let lastError: Error | undefined;
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 15_000);
			try {
				const response = await fetch(`${API_BASE}${path}`, {
					method: init.method ?? "GET",
					body: init.body,
					signal: controller.signal,
					headers: {
						Authorization: `Bot ${this.tokenValue}`,
						"Content-Type": "application/json",
						"User-Agent": "rand-swarm (0.1.0)",
					},
				});
				if (response.status === 429) {
					const retryAfter = await this.retryAfter(response);
					await sleep(retryAfter);
					lastError = new Error("discord: rate limited");
					continue;
				}
				if (response.status >= 500 && attempt < 3) {
					await sleep(500 * 2 ** attempt);
					lastError = new Error(`discord: HTTP ${response.status}`);
					continue;
				}
				if (!response.ok) {
					const text = await response.text().catch(() => "");
					throw new Error(`discord: HTTP ${response.status} ${text.slice(0, 300)}`);
				}
				if (response.status === 204) return undefined as T;
				return (await response.json()) as T;
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("discord: HTTP 4")) throw error;
				lastError = controller.signal.aborted ? new Error("discord: request timed out") : (error as Error);
				if (attempt < 3) await sleep(300 * 2 ** attempt);
			} finally {
				clearTimeout(timer);
			}
		}
		throw lastError ?? new Error("discord: request failed");
	}

	private async retryAfter(response: Response): Promise<number> {
		try {
			const body = (await response.json()) as { retry_after?: number };
			if (typeof body.retry_after === "number") return Math.max(250, Math.ceil(body.retry_after * 1_000) + 250);
		} catch {
			// Fall back to the header below.
		}
		const header = Number(response.headers.get("retry-after"));
		return Number.isFinite(header) && header > 0 ? Math.max(250, Math.ceil(header * 1_000) + 250) : 1_500;
	}

	/** Post text to a channel, splitting it to Discord's limit; messages are sent in order. */
	async send(channelId: string, text: string): Promise<void> {
		const chunks = splitMessage(text);
		if (chunks.length === 0) return;
		const run = this.sendChain.then(async () => {
			for (const content of chunks) {
				await this.request(`/channels/${encodeURIComponent(channelId)}/messages`, {
					method: "POST",
					body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
				});
			}
		});
		this.sendChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async me(): Promise<{ id: string; username: string }> {
		return this.request<{ id: string; username: string }>("/users/@me");
	}

	// ---- Gateway ------------------------------------------------------------

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.sequence = null;
		this.sessionId = null;
		this.resumeUrl = null;
		this.attempt = 0;
		this.connect();
	}

	stop(): void {
		this.stopped = true;
		this.clearTimers();
		this.detach(1000, "shutdown");
		this.sequence = null;
		this.sessionId = null;
		this.attempt = 0;
	}

	private connect(): void {
		if (this.stopped) return;
		this.clearHeartbeat();
		this.detach(4000, "reconnect");

		const resuming = this.sessionId !== null && this.sequence !== null;
		const base = resuming ? (this.resumeUrl ?? GATEWAY_URL) : GATEWAY_URL;
		const url = new URL(base);
		url.searchParams.set("v", "10");
		url.searchParams.set("encoding", "json");

		let socket: WebSocketLike;
		try {
			socket = new this.WebSocketImpl(url.toString());
		} catch (error) {
			this.log(`discord: cannot open the gateway: ${(error as Error).message}`);
			this.scheduleReconnect();
			return;
		}
		this.socket = socket;
		socket.onmessage = (event) => {
			if (this.socket !== socket) return;
			this.handlePayload(event.data);
		};
		socket.onerror = () => {
			if (this.socket === socket) this.log("discord: gateway socket error");
		};
		socket.onclose = (event) => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.clearHeartbeat();
			if (this.stopped) return;
			const code = event?.code ?? 1006;
			if (FATAL_CLOSE_CODES.has(code)) {
				this.stopped = true;
				this.log(`discord: gateway closed fatally (code ${code}); check DISCORD_BOT_TOKEN and intents`);
				return;
			}
			this.log(`discord: gateway closed (code ${code}); reconnecting`);
			this.scheduleReconnect();
		};
	}

	private scheduleReconnect(delay?: number): void {
		if (this.stopped) return;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		const wait = delay ?? Math.min(60_000, 1_000 * 2 ** Math.min(this.attempt, 6)) + Math.floor(Math.random() * 500);
		this.attempt = Math.min(this.attempt + 1, 8);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			this.connect();
		}, wait);
	}

	private handlePayload(data: unknown): void {
		const text =
			typeof data === "string"
				? data
				: data instanceof ArrayBuffer || ArrayBuffer.isView(data)
					? new TextDecoder().decode(data as ArrayBuffer)
					: undefined;
		if (!text) return;
		let payload: { op: number; d?: unknown; s?: number | null; t?: string | null };
		try {
			payload = JSON.parse(text) as typeof payload;
		} catch {
			return;
		}
		if (typeof payload.s === "number") this.sequence = payload.s;

		switch (payload.op) {
			case 0:
				this.handleDispatch(payload.t ?? "", payload.d);
				return;
			case 1:
				this.sendPayload({ op: 1, d: this.sequence });
				return;
			case 7:
				this.clearTimers();
				this.detach(4000, "server requested reconnect");
				this.scheduleReconnect(0);
				return;
			case 9: {
				const resumable = payload.d === true;
				if (!resumable) {
					this.sessionId = null;
					this.sequence = null;
					this.resumeUrl = null;
				}
				this.clearTimers();
				this.detach(4000, "invalid session");
				this.scheduleReconnect(1_000 + Math.floor(Math.random() * 4_000));
				return;
			}
			case 10: {
				const interval = (payload.d as { heartbeat_interval?: unknown } | undefined)?.heartbeat_interval;
				if (typeof interval !== "number" || interval <= 0) {
					this.log("discord: gateway hello without heartbeat_interval");
					this.stop();
					return;
				}
				this.heartbeatAcked = true;
				this.beginHeartbeat(interval);
				if (this.sessionId !== null && this.sequence !== null) {
					this.sendPayload({ op: 6, d: { token: this.tokenValue, session_id: this.sessionId, seq: this.sequence } });
				} else {
					this.sendPayload({
						op: 2,
						d: {
							token: this.tokenValue,
							intents: INTENTS,
							properties: { os: process.platform, browser: "rand-swarm", device: "rand-swarm" },
						},
					});
				}
				return;
			}
			case 11:
				this.heartbeatAcked = true;
				return;
			default:
				return;
		}
	}

	private handleDispatch(event: string, data: unknown): void {
		if (event === "READY") {
			const ready = data as { session_id?: string; resume_gateway_url?: string; user?: { username: string } };
			if (typeof ready.session_id === "string") this.sessionId = ready.session_id;
			if (typeof ready.resume_gateway_url === "string") this.resumeUrl = ready.resume_gateway_url;
			this.attempt = 0;
			this.log(`discord: connected as ${ready.user?.username ?? "unknown"}`);
			return;
		}
		if (event === "RESUMED") {
			this.attempt = 0;
			return;
		}
		if (event !== "MESSAGE_CREATE") return;

		const message = data as DiscordMessage;
		if (!message?.content || message.author?.bot) return;
		if (this.allowed.size > 0 && !this.allowed.has(message.author?.id ?? "")) return;
		try {
			this.onMessage(message);
		} catch (error) {
			this.log(`discord: message handler failed: ${(error as Error).message}`);
		}
	}

	private beginHeartbeat(interval: number): void {
		this.clearHeartbeat();
		this.heartbeatAcked = true;
		const beat = () => {
			if (this.stopped || !this.socket) return;
			if (!this.heartbeatAcked) {
				this.log("discord: gateway heartbeat not acknowledged; reconnecting");
				this.detach(4000, "heartbeat timeout");
				this.scheduleReconnect(0);
				return;
			}
			this.heartbeatAcked = false;
			this.sendPayload({ op: 1, d: this.sequence });
			this.heartbeatTimer = setTimeout(beat, interval);
		};
		this.heartbeatTimer = setTimeout(beat, Math.floor(Math.random() * interval * 0.9));
	}

	private sendPayload(payload: { op: number; d: unknown }): void {
		if (this.socket?.readyState !== 1) return;
		try {
			this.socket.send(JSON.stringify(payload));
		} catch (error) {
			this.log(`discord: cannot send a gateway payload: ${(error as Error).message}`);
		}
	}

	private detach(code: number, reason: string): void {
		const socket = this.socket;
		this.socket = undefined;
		if (!socket) return;
		socket.onopen = null;
		socket.onmessage = null;
		socket.onerror = null;
		socket.onclose = null;
		try {
			socket.close(code, reason.slice(0, 123));
		} catch {
			// The socket may already be closed.
		}
	}

	private clearHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearTimeout(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
	}

	private clearTimers(): void {
		this.clearHeartbeat();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
	}
}

// ---- notifications -------------------------------------------------------

export class DiscordError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DiscordError";
	}
}

export interface Notice {
	kind: "issue_resolved" | "pr_merged" | "issues_exhausted" | "security" | "breaking_change" | "api_failure";
	project: string;
	/** Numbers, links, or the error text that makes the notice actionable. */
	detail: string;
}

/** Titles posted to Discord: the swarm talks to people in Korean, always. */
const TITLES: Record<Notice["kind"], string> = {
	issue_resolved: "이슈 해결",
	pr_merged: "PR 머지",
	issues_exhausted: "열린 이슈 없음",
	security: "보안 문제",
	breaking_change: "호환성 깨지는 변경",
	api_failure: "API 실패",
};

const PREFIX: Record<Notice["kind"], string> = {
	issue_resolved: "✅",
	pr_merged: "🔀",
	issues_exhausted: "📋",
	security: "🔒",
	breaking_change: "⚠️",
	api_failure: "🛑",
};

export function formatNotice(notice: Notice): string {
	return `${PREFIX[notice.kind]} **${TITLES[notice.kind]}** — ${notice.project}\n${notice.detail}`;
}

/** Post text to a channel; throws `DiscordError` when Discord refuses. */
export async function notify(discord: Discord, channelId: string, message: string): Promise<void> {
	try {
		await discord.send(channelId, message);
	} catch (error) {
		throw new DiscordError(`Discord post failed: ${(error as Error).message}`);
	}
}

/** Post a fixed notice, swallowing failures. */
export async function postNotice(
	discord: Discord | undefined,
	channelId: string | undefined,
	notice: Notice,
	log: (message: string) => void,
): Promise<void> {
	if (!discord || !channelId) return;
	try {
		await discord.send(channelId, formatNotice(notice));
	} catch (error) {
		log(`discord: could not post a ${notice.kind} notice: ${(error as Error).message}`);
	}
}
