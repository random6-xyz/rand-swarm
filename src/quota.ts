/**
 * Provider quota probing and persistence.
 *
 * Each provider declares how to read its remaining quota in config.yaml. Two adapters cover the
 * providers this swarm uses:
 *
 * - `opencode-go`: `GET <url>` returns `{ usage: { rolling: { percent, resetsAt }, weekly, monthly } }`
 *   where `percent` is used and `100 - percent` is left.
 * - `routerplus-pass`: `GET <url>` returns `{ accounts: [{ id, windows: [{ id, usedPercent, resetsAt }] }] }`
 *   where Pass windows (`pass`, `pass-first-day`, ...) carry `usedPercent`.
 * - `openkodo`: `GET <url>` returns `{ plan_used_pct, window_5h_used_pct, window_7d_used_pct,
 *   resets_5h_at, resets_7d_at, period_end }` where each `*_used_pct` is used percent.
 *
 * A snapshot is reused for `routing.cacheTtlMs` and re-probed in the background every
 * `routing.quotaPollIntervalMs`. The latest snapshot lives in SQLite (`quota.sqlite` under
 * dataDir) so a restart keeps known reset times and the monitor can read it from another process.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { QuotaConfig } from "./config.ts";

export type ActiveQuotaConfig = Exclude<QuotaConfig, { kind: "off" }>;

export interface QuotaWindow {
	id: string;
	label?: string;
	usedPercent: number;
	remainingPercent: number;
	resetsAt?: string;
}

export interface ProviderQuotaState {
	provider: string;
	windows: QuotaWindow[];
	/** Epoch ms of the last probe attempt (successful or not). */
	checkedAt: number;
	/** Epoch ms until which a usage window is known to be exhausted. */
	exhaustedUntil?: number;
	/** Epoch ms until which transient request errors or rate limits keep the provider off. */
	cooldownUntil?: number;
	cooldownReason?: string;
	lastError?: string;
}

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

function windowOf(id: string, usedPercent: number, resetsAt: unknown, label?: string): QuotaWindow {
	const used = clampPercent(usedPercent);
	return {
		id,
		...(label ? { label } : {}),
		usedPercent: used,
		remainingPercent: 100 - used,
		...(typeof resetsAt === "string" && resetsAt !== "" ? { resetsAt } : {}),
	};
}

/** Parse `GET https://opencode.ai/inference/go/v1/usage` into usage windows. */
export function parseOpencodeGoUsage(body: unknown, filter?: readonly string[]): QuotaWindow[] {
	const usage = (body as { usage?: Record<string, { status?: string; percent?: number; resetsAt?: string }> } | null)?.usage;
	if (!usage || typeof usage !== "object") return [];
	const windows: QuotaWindow[] = [];
	for (const [id, entry] of Object.entries(usage)) {
		if (filter && !filter.includes(id)) continue;
		if (!entry || typeof entry !== "object") continue;
		const percent = typeof entry.percent === "number" ? entry.percent : entry.status === "exceeded" ? 100 : undefined;
		if (percent === undefined || !Number.isFinite(percent)) continue;
		windows.push(windowOf(id, percent, entry.resetsAt));
	}
	return windows;
}

/** Parse `GET https://api.routerplus.com/v1/usage/t3code` into usage windows. */
export function parseRouterplusUsage(body: unknown, filter?: readonly string[]): QuotaWindow[] {
	const accounts = (body as { accounts?: { id?: string; windows?: { id?: string; kind?: string; label?: string; usedPercent?: number; resetsAt?: string }[] }[] } | null)?.accounts;
	if (!Array.isArray(accounts)) return [];
	const windows: QuotaWindow[] = [];
	const seen = new Set<string>();
	for (const account of accounts) {
		if (!account || typeof account !== "object" || !Array.isArray(account.windows)) continue;
		for (const entry of account.windows) {
			if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
			if (filter && !filter.includes(entry.id)) continue;
			if (typeof entry.usedPercent !== "number" || !Number.isFinite(entry.usedPercent)) continue;
			const id = accounts.length > 1 && account.id ? `${account.id}/${entry.id}` : entry.id;
			if (seen.has(id)) continue;
			seen.add(id);
			windows.push(windowOf(id, entry.usedPercent, entry.resetsAt, typeof entry.label === "string" ? entry.label : undefined));
		}
	}
	return windows;
}

/** Parse `GET https://api.openkodo.ai/api/plugin/usage` into usage windows. */
export function parseOpenkodoUsage(body: unknown, filter?: readonly string[]): QuotaWindow[] {
	const raw = body as {
		plan_used_pct?: number;
		window_5h_used_pct?: number;
		window_7d_used_pct?: number;
		resets_5h_at?: string;
		resets_7d_at?: string;
		period_end?: string;
	} | null;
	if (!raw || typeof raw !== "object") return [];
	const items: { id: string; used: unknown; resetsAt: unknown }[] = [
		{ id: "window_5h", used: raw.window_5h_used_pct, resetsAt: raw.resets_5h_at },
		{ id: "window_7d", used: raw.window_7d_used_pct, resetsAt: raw.resets_7d_at },
		{ id: "monthly", used: raw.plan_used_pct, resetsAt: raw.period_end },
	];
	const windows: QuotaWindow[] = [];
	for (const item of items) {
		if (filter && !filter.includes(item.id)) continue;
		if (typeof item.used !== "number" || !Number.isFinite(item.used)) continue;
		windows.push(windowOf(item.id, item.used, item.resetsAt));
	}
	return windows;
}

/**
 * When a probe says the provider is exhausted: the latest reset among exhausted windows (all of
 * them must reset before the provider is usable again). A window without a reset time keeps the
 * provider off for `fallbackMs`, after which the next request re-probes.
 */
export function computeExhaustedUntil(
	windows: readonly QuotaWindow[],
	reservePercent: number,
	now: number,
	fallbackMs: number,
): number | undefined {
	const exhausted = windows.filter((window) => window.remainingPercent <= reservePercent);
	if (exhausted.length === 0) return undefined;
	let until = 0;
	for (const window of exhausted) {
		const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
		until = Math.max(until, Number.isFinite(reset) && reset > now ? reset : now + fallbackMs);
	}
	return until;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A provider whose quota is probed and whose exhaustion/cooldown gates routing. */
export interface QuotaProbeSpec {
	provider: string;
	config: ActiveQuotaConfig;
	apiKey: string;
}

/** Resolve a `$VAR` key reference (or a literal) against the environment. */
export function resolveQuotaApiKey(
	provider: string,
	quota: ActiveQuotaConfig,
	modelsApiKey: unknown,
): string {
	const raw = quota.apiKey ?? (typeof modelsApiKey === "string" ? modelsApiKey : undefined);
	if (raw === undefined || raw.trim() === "") {
		throw new Error(`quota: provider "${provider}" has no api key (set providers.${provider}.quota.apiKey or apiKey in models.json)`);
	}
	const expanded = raw.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_match, name: string) => process.env[name] ?? "");
	if (expanded.trim() === "") {
		throw new Error(`quota: provider "${provider}" api key environment variable is empty (${raw})`);
	}
	return expanded;
}

export async function probeQuota(spec: QuotaProbeSpec, fetchImpl: typeof fetch = fetch): Promise<QuotaWindow[]> {
	const response = await fetchImpl(spec.config.url, {
		headers: { Authorization: `Bearer ${spec.apiKey}`, Accept: "application/json" },
		signal: AbortSignal.timeout(spec.config.timeoutMs),
	});
	if (!response.ok) throw new Error(`quota probe HTTP ${response.status}`);
	const body = await response.json();
	const windows =
		spec.config.kind === "opencode-go"
			? parseOpencodeGoUsage(body, spec.config.windows)
			: spec.config.kind === "openkodo"
				? parseOpenkodoUsage(body, spec.config.windows)
				: parseRouterplusUsage(body, spec.config.windows);
	if (windows.length === 0) throw new Error("quota probe returned no usage windows");
	return windows;
}

class QuotaStore {
	private readonly db: DatabaseSync;

	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec(
			"CREATE TABLE IF NOT EXISTS provider_quota (provider TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL)",
		);
	}

	load(): Map<string, ProviderQuotaState> {
		const states = new Map<string, ProviderQuotaState>();
		const rows = this.db.prepare("SELECT provider, state FROM provider_quota").all() as { provider: string; state: string }[];
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.state) as ProviderQuotaState;
				if (parsed && typeof parsed.provider === "string" && Array.isArray(parsed.windows)) states.set(row.provider, parsed);
			} catch {
				// A corrupt row is ignored; the next probe overwrites it.
			}
		}
		return states;
	}

	save(state: ProviderQuotaState): void {
		this.db
			.prepare(
				"INSERT INTO provider_quota (provider, state, updated_at) VALUES (?, ?, ?) " +
					"ON CONFLICT(provider) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
			)
			.run(state.provider, JSON.stringify(state), Date.now());
	}

	close(): void {
		this.db.close();
	}
}

/** Where the quota snapshots live, under the swarm's data directory. */
export function quotaDatabasePath(dataDir: string): string {
	return join(dataDir, "quota.sqlite");
}

/** Read persisted quota snapshots without taking the writer path (for the monitor process). */
export function readQuotaStates(path: string): ProviderQuotaState[] {
	if (!existsSync(path)) return [];
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const rows = db.prepare("SELECT state FROM provider_quota").all() as { state: string }[];
			const states: ProviderQuotaState[] = [];
			for (const row of rows) {
				try {
					const parsed = JSON.parse(row.state) as ProviderQuotaState;
					if (parsed && typeof parsed.provider === "string") states.push(parsed);
				} catch {
					// ignore corrupt rows
				}
			}
			return states.sort((a, b) => a.provider.localeCompare(b.provider));
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

export interface QuotaManagerOptions {
	specs: QuotaProbeSpec[];
	storePath: string;
	pollIntervalMs: number;
	cacheTtlMs: number;
	fallbackCooldownMs: number;
	fetchImpl?: typeof fetch;
	now?: () => number;
	log?: (message: string) => void;
}

export class QuotaManager {
	private readonly specs = new Map<string, QuotaProbeSpec>();
	private readonly states = new Map<string, ProviderQuotaState>();
	private readonly inflight = new Map<string, Promise<void>>();
	private readonly store: QuotaStore;
	private readonly pollIntervalMs: number;
	private readonly cacheTtlMs: number;
	private readonly fallbackCooldownMs: number;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;
	private readonly log: (message: string) => void;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(options: QuotaManagerOptions) {
		for (const spec of options.specs) this.specs.set(spec.provider, spec);
		this.pollIntervalMs = options.pollIntervalMs;
		this.cacheTtlMs = options.cacheTtlMs;
		this.fallbackCooldownMs = options.fallbackCooldownMs;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (() => undefined);
		this.store = new QuotaStore(options.storePath);
		for (const [provider, state] of this.store.load()) this.states.set(provider, state);
	}

	get hasProbes(): boolean {
		return this.specs.size > 0;
	}

	/** Probe every provider now and keep probing on the configured interval. */
	start(): void {
		if (this.specs.size === 0 || this.timer !== undefined) return;
		void this.refreshAll();
		this.timer = setInterval(() => void this.refreshAll(), this.pollIntervalMs);
		this.timer.unref?.();
	}

	close(): void {
		if (this.timer !== undefined) clearInterval(this.timer);
		this.timer = undefined;
		this.store.close();
	}

	async refreshAll(): Promise<void> {
		await Promise.all([...this.specs.keys()].map((provider) => this.refresh(provider)));
	}

	private stateOf(provider: string): ProviderQuotaState {
		const existing = this.states.get(provider);
		if (existing) return existing;
		const fresh: ProviderQuotaState = { provider, windows: [], checkedAt: 0 };
		this.states.set(provider, fresh);
		return fresh;
	}

	/** Re-probe one provider unless its snapshot is still within the cache TTL. */
	async ensureFresh(provider: string): Promise<void> {
		if (!this.specs.has(provider)) return;
		const state = this.states.get(provider);
		const now = this.now();
		if (state && now - state.checkedAt < this.cacheTtlMs) return;
		await this.refresh(provider);
	}

	private refresh(provider: string): Promise<void> {
		const running = this.inflight.get(provider);
		if (running) return running;
		const spec = this.specs.get(provider);
		if (!spec) return Promise.resolve();
		const task = (async () => {
			const previous = this.stateOf(provider);
			try {
				const windows = await probeQuota(spec, this.fetchImpl);
				const now = this.now();
				const exhaustedUntil = computeExhaustedUntil(windows, spec.config.reservePercent, now, this.fallbackCooldownMs);
				if (previous.exhaustedUntil !== undefined && previous.exhaustedUntil > now && exhaustedUntil === undefined) {
					this.log(`provider ${provider}: quota available again`);
				}
				const next: ProviderQuotaState = {
					provider,
					windows,
					checkedAt: now,
					...(exhaustedUntil !== undefined ? { exhaustedUntil } : {}),
					...(previous.cooldownUntil !== undefined ? { cooldownUntil: previous.cooldownUntil } : {}),
					...(previous.cooldownReason !== undefined ? { cooldownReason: previous.cooldownReason } : {}),
				};
				this.states.set(provider, next);
				this.store.save(next);
			} catch (error) {
				const next: ProviderQuotaState = { ...previous, provider, checkedAt: this.now(), lastError: errorText(error) };
				this.states.set(provider, next);
				this.store.save(next);
				this.log(`provider ${provider}: quota probe failed: ${next.lastError}`);
			} finally {
				this.inflight.delete(provider);
			}
		})();
		this.inflight.set(provider, task);
		return task;
	}

	/** Skip the provider until `until` because a request failed (rate limit, transient error). */
	markCooldown(provider: string, until: number, reason: string): void {
		const state = this.stateOf(provider);
		state.cooldownUntil = Math.max(state.cooldownUntil ?? 0, until);
		state.cooldownReason = reason;
		// Providers without a quota spec still get a cooldown (kept in memory only).
		if (this.specs.has(provider)) this.store.save(state);
	}

	clearCooldown(provider: string): void {
		const state = this.states.get(provider);
		if (!state || state.cooldownUntil === undefined) return;
		delete state.cooldownUntil;
		delete state.cooldownReason;
		if (this.specs.has(provider)) this.store.save(state);
	}

	isAvailable(provider: string, now: number): boolean {
		if (!this.specs.has(provider)) {
			const state = this.states.get(provider);
			if (!state) return true;
			return !(state.cooldownUntil !== undefined && state.cooldownUntil > now);
		}
		const state = this.states.get(provider);
		if (!state) return true;
		if (state.exhaustedUntil !== undefined && state.exhaustedUntil > now) return false;
		if (state.cooldownUntil !== undefined && state.cooldownUntil > now) return false;
		return true;
	}

	blockingReason(provider: string, now: number): string | undefined {
		const state = this.states.get(provider);
		if (!state) return undefined;
		if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
			return `cooldown until ${new Date(state.cooldownUntil).toISOString()}${state.cooldownReason ? ` (${state.cooldownReason})` : ""}`;
		}
		if (state.exhaustedUntil !== undefined && state.exhaustedUntil > now) {
			return `quota exhausted until ${new Date(state.exhaustedUntil).toISOString()}`;
		}
		return undefined;
	}

	state(provider: string): ProviderQuotaState | undefined {
		const state = this.states.get(provider);
		return state ? { ...state, windows: state.windows.map((window) => ({ ...window })) } : undefined;
	}

	statuses(): ProviderQuotaState[] {
		return [...this.states.keys()].sort().map((provider) => this.state(provider)!);
	}
}
