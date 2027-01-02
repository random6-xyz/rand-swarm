/**
 * Request routing across provider/model/thinking-level candidates.
 *
 * Selection is smooth weighted round-robin (SWRR) over the candidates that are currently
 * usable, so configured weights become approximate request shares while a provider that is
 * exhausted, cooling down, or authentication-blocked drops out and the remaining weights are
 * renormalised automatically. Each provider has its own semaphore (plus the swarm-wide one),
 * matching the per-provider concurrency caps in config.yaml.
 */
import { Semaphore, type Release } from "./concurrency.ts";
import type { RouteCandidate, RoutingConfig } from "./config.ts";
import { failoverKind, type FailoverKind } from "./failures.ts";
import type { QuotaManager } from "./quota.ts";

/** A candidate resolved against models.json: the config entry plus the catalog model object. */
export interface ResolvedCandidate extends RouteCandidate {
	key: string;
	/** The pi-ai catalog model object passed to the request method. */
	catalogModel: unknown;
}

export interface RouterOptions {
	candidates: ResolvedCandidate[];
	config: RoutingConfig;
	quota: QuotaManager;
	globalLimit: number;
	providerLimits: ReadonlyMap<string, number>;
	log?: (message: string) => void;
	now?: () => number;
}

export class AllCandidatesUnavailableError extends Error {}

export function candidateKey(candidate: Pick<RouteCandidate, "provider" | "model" | "thinkingLevel">): string {
	return `${candidate.provider}/${candidate.model}/${candidate.thinkingLevel}`;
}

export class Router {
	readonly candidates: readonly ResolvedCandidate[];
	readonly quota: QuotaManager;
	private readonly config: RoutingConfig;
	private readonly global: Semaphore;
	private readonly providerLimits: ReadonlyMap<string, number>;
	private readonly providerSemaphores = new Map<string, Semaphore>();
	private readonly current = new Map<string, number>();
	private readonly authBlocked = new Map<string, string>();
	private readonly lastFailure = new Map<string, string>();
	private readonly log: (message: string) => void;
	private readonly now: () => number;

	constructor(options: RouterOptions) {
		this.candidates = options.candidates;
		this.config = options.config;
		this.quota = options.quota;
		this.global = new Semaphore(options.globalLimit);
		this.providerLimits = options.providerLimits;
		this.log = options.log ?? (() => undefined);
		this.now = options.now ?? Date.now;
	}

	/** The global semaphore limit (sum of enabled providers' caps when routed). */
	get globalLimit(): number {
		return this.global.limit;
	}

	close(): void {
		this.quota.close();
	}

	private providerSemaphore(provider: string): Semaphore {
		let semaphore = this.providerSemaphores.get(provider);
		if (!semaphore) {
			semaphore = new Semaphore(this.providerLimits.get(provider) ?? this.global.limit);
			this.providerSemaphores.set(provider, semaphore);
		}
		return semaphore;
	}

	/** Per-provider in-flight and waiting counts, for logs and tests. */
	concurrency(provider: string): { inFlight: number; waiting: number; limit: number } {
		const semaphore = this.providerSemaphore(provider);
		return { inFlight: semaphore.inFlight, waiting: semaphore.waiting, limit: semaphore.limit };
	}

	/**
	 * Pick the next candidate by smooth weighted round-robin among usable ones. Stale quota
	 * snapshots are refreshed first (within the cache TTL no network call is made).
	 */
	async pick(excluded: ReadonlySet<string> = new Set()): Promise<ResolvedCandidate | undefined> {
		const providers = new Set<string>();
		for (const candidate of this.candidates) {
			if (!excluded.has(candidate.key)) providers.add(candidate.provider);
		}
		await Promise.all([...providers].map((provider) => this.quota.ensureFresh(provider)));

		const now = this.now();
		const available = this.candidates.filter(
			(candidate) =>
				!excluded.has(candidate.key) &&
				!this.authBlocked.has(candidate.provider) &&
				this.quota.isAvailable(candidate.provider, now),
		);
		if (available.length === 0) return undefined;
		return this.choose(available);
	}

	private choose(available: readonly ResolvedCandidate[]): ResolvedCandidate {
		let total = 0;
		for (const candidate of available) {
			total += candidate.weight;
			this.current.set(candidate.key, (this.current.get(candidate.key) ?? 0) + candidate.weight);
		}
		let best = available[0]!;
		let bestWeight = this.current.get(best.key)!;
		for (const candidate of available.slice(1)) {
			const weight = this.current.get(candidate.key)!;
			if (weight > bestWeight) {
				best = candidate;
				bestWeight = weight;
			}
		}
		// Subtract the total weight of the available set, so shares renormalise when providers drop.
		this.current.set(best.key, bestWeight - total);
		return best;
	}

	/** One provider slot plus one global slot; the returned release frees both. */
	async acquire(candidate: ResolvedCandidate): Promise<Release> {
		return this.acquireProvider(candidate.provider);
	}

	/** Acquire a slot for a provider-keyed request that is not routed (deferred, images, ...). */
	async acquireProvider(provider: string): Promise<Release> {
		const releaseProvider = await this.providerSemaphore(provider).acquire();
		let releaseGlobal: Release;
		try {
			releaseGlobal = await this.global.acquire();
		} catch (error) {
			releaseProvider();
			throw error;
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			releaseGlobal();
			releaseProvider();
		};
	}

	/**
	 * Record a failed attempt before content arrived and return how the caller should react.
	 * Authentication failures block the provider until restart, quota/rate-limit answers cool it
	 * down for `quotaErrorCooldownMs`, transient failures for `errorCooldownMs` (only when another
	 * candidate exists, so a single-provider setup retries without artificial delay).
	 */
	reportFailure(candidate: ResolvedCandidate, detail: string | undefined, aborted: boolean): FailoverKind {
		const kind = failoverKind(detail, aborted);
		const provider = candidate.provider;
		const now = this.now();
		this.lastFailure.set(candidate.key, detail ?? kind);
		if (kind === "authentication") {
			this.authBlocked.set(provider, detail ?? "authentication rejected");
			this.log(`provider ${provider}: authentication failure, skipped until restart: ${detail ?? "unknown error"}`);
			return kind;
		}
		if (kind === "usage") {
			const until = now + this.config.quotaErrorCooldownMs;
			this.quota.markCooldown(provider, until, `rate limit: ${detail ?? "usage error"}`);
			this.log(`provider ${provider}: rate/quota error, cooling down until ${new Date(until).toISOString()}: ${detail ?? ""}`);
			return kind;
		}
		if (kind === "transient") {
			this.log(`provider ${provider}: request failed on ${candidate.model}: ${detail ?? "unknown error"}`);
			if (this.candidates.length > 1) {
				const until = now + this.config.errorCooldownMs;
				this.quota.markCooldown(provider, until, `error: ${detail ?? "transient"}`);
			}
		}
		return kind;
	}

	/** A completed response proves the provider works: drop any transient/rate-limit cooldown. */
	reportSuccess(candidate: ResolvedCandidate): void {
		this.lastFailure.delete(candidate.key);
		this.quota.clearCooldown(candidate.provider);
	}

	/** Why the pool has no usable candidate, worded so `classify()` picks the right notice. */
	describeUnavailable(excluded: ReadonlySet<string> = new Set()): string {
		const now = this.now();
		const allAuth = this.candidates.every((candidate) => this.authBlocked.has(candidate.provider));
		const parts: string[] = [];
		const seen = new Set<string>();
		for (const candidate of this.candidates) {
			if (seen.has(candidate.provider)) continue;
			seen.add(candidate.provider);
			const auth = this.authBlocked.get(candidate.provider);
			if (auth !== undefined) {
				parts.push(
					`${candidate.provider}: ${allAuth ? auth : "credentials rejected until restart"}`,
				);
				continue;
			}
			const blocked = this.quota.blockingReason(candidate.provider, now);
			if (blocked !== undefined) {
				parts.push(`${candidate.provider}: ${blocked}`);
				continue;
			}
			const failed = [...excluded].map((key) => this.lastFailure.get(key)).filter((value): value is string => Boolean(value));
			parts.push(`${candidate.provider}: ${failed.length > 0 ? failed.join(", ") : "no candidate left in this request"}`);
		}
		const prefix = allAuth ? "authentication failed" : "model quota or provider unavailable";
		return `${prefix}: ${parts.join("; ")}`;
	}

	/** One-line boot summary of candidates, weights, and provider caps. */
	summary(): string[] {
		const lines: string[] = [];
		const providers = new Set<string>();
		const shares: string[] = [];
		let total = 0;
		for (const candidate of this.candidates) {
			total += candidate.weight;
			providers.add(candidate.provider);
		}
		for (const candidate of this.candidates) {
			const share = total > 0 ? Math.round((candidate.weight / total) * 100) : 0;
			shares.push(`${candidate.provider}/${candidate.model}/${candidate.thinkingLevel} ${share}%`);
		}
		lines.push(`model routing: ${shares.join(", ")} (global cap ${this.global.limit})`);
		for (const provider of providers) {
			lines.push(`provider ${provider}: at most ${this.providerSemaphore(provider).limit} request(s) in flight`);
		}
		return lines;
	}
}
