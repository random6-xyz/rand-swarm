/**
 * Model access, using rand-swarm's own credentials only.
 *
 * The swarm never reads the machine's Pi agent directory — no `~/.pi/agent/models.json`, no
 * `auth.json`, no environment variable pointing at either. Providers and their models come
 * from `models.json` in this repository, and the API key comes from an environment variable
 * that file names (`$OPENKODO_API_KEY`, set in `.env`). The only credential the swarm borrows
 * from the machine is the `gh` CLI's own login, which the `gh` command reads for itself.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { Release, Semaphore } from "./concurrency.ts";
import { totalModelConcurrency, type AgentConfig, type SwarmConfig, type ThinkingLevel } from "./config.ts";
import type { FailoverKind } from "./failures.ts";
import { QuotaManager, resolveQuotaApiKey, type QuotaProbeSpec } from "./quota.ts";
import { AllCandidatesUnavailableError, Router, candidateKey, type ResolvedCandidate } from "./routing.ts";

/** What `ModelRuntime.create` resolves to — pi-ai's `Models`, without importing it directly. */
type Models = Awaited<ReturnType<typeof ModelRuntime.create>>;

/** Methods of `Models` that reach the provider API; everything else is local lookup. */
const REQUEST_METHODS = new Set([
	"stream",
	"streamSimple",
	"complete",
	"completeSimple",
	"streamDeferred",
	"fetchDeferred",
	"generateImages",
	"classify",
]);

/** Request methods that return an event stream synchronously instead of a promise. */
const STREAM_METHODS = new Set(["stream", "streamSimple", "streamDeferred"]);

/** The part of pi-ai's `AssistantMessageEventStream` the harness uses. */
interface ModelStream {
	[Symbol.asyncIterator](): AsyncIterator<unknown>;
	result(): Promise<unknown>;
}

/**
 * Wrap a model stream so the provider request does not start until a slot is free, and holds
 * the slot until the stream ends. The stream is returned immediately: the harness iterates it
 * and awaits `result()`, as it does with a real stream.
 */
function gatedStream(acquire: () => Promise<Release>, start: () => ModelStream): ModelStream {
	let release: Release | undefined;
	let starting: Promise<ModelStream> | undefined;
	let released = false;

	const releaseOnce = (): void => {
		if (released) return;
		released = true;
		release?.();
	};

	const begin = (): Promise<ModelStream> => {
		starting ??= acquire().then((free) => {
			release = free;
			try {
				const stream = start();
				// The request is over when the stream's final result settles, whatever the caller does.
				void Promise.resolve(stream.result()).then(releaseOnce, releaseOnce);
				return stream;
			} catch (error) {
				releaseOnce();
				throw error;
			}
		});
		return starting;
	};

	return {
		async *[Symbol.asyncIterator]() {
			const stream = await begin();
			try {
				for await (const event of stream) yield event;
			} finally {
				// Iteration ending means the stream is done; a caller that stops early also frees the slot.
				releaseOnce();
			}
		},
		async result() {
			const stream = await begin();
			return stream.result();
		},
	};
}

/**
 * Apply the global API concurrency cap to a `Models` object. Every provider request the Harness
 * makes — generations, compaction, deferred polls, codemode's model tools — takes a slot from
 * the semaphore and waits when all slots are busy.
 */
export function limitModels(models: Models, semaphore: Semaphore): Models {
	const acquire = (): Promise<Release> => semaphore.acquire();
	return new Proxy(models, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function" || typeof property !== "string" || !REQUEST_METHODS.has(property)) return value;
			if (STREAM_METHODS.has(property)) {
				return (...args: unknown[]): ModelStream =>
					gatedStream(acquire, () => (value as (...a: unknown[]) => ModelStream).apply(target, args));
			}
			return async (...args: unknown[]) => {
				const release = await acquire();
				try {
					return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
				} finally {
					release();
				}
			};
		},
	}) as Models;
}

/** Rewrite the per-request thinking level to the candidate's level. */
function rewriteOptions(options: unknown, thinkingLevel: ThinkingLevel): Record<string, unknown> {
	const next: Record<string, unknown> = { ...((options as Record<string, unknown> | undefined) ?? {}) };
	if (thinkingLevel === "off") delete next.reasoning;
	else next.reasoning = thinkingLevel;
	if ("thinkingLevel" in next) next.thinkingLevel = thinkingLevel;
	return next;
}

function errorMessageOf(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/** The text that decides how a stream error event is classified. */
function eventErrorMessage(event: any): string {
	const error = event?.error;
	if (error && typeof error === "object") {
		const parts = [error.errorMessage, error.stopReason].filter(
			(value: unknown): value is string => typeof value === "string" && value !== "",
		);
		if (parts.length > 0) return parts.join(" ");
	}
	return event?.reason ? String(event.reason) : "stream error";
}

function retryableKind(kind: FailoverKind): boolean {
	return kind === "transient" || kind === "usage" || kind === "authentication";
}

type AttemptResult =
	| {
			kind: "ready";
			events: unknown[];
			iterator: AsyncIterator<unknown>;
			stream: ModelStream;
			candidate: ResolvedCandidate;
			release: Release;
		}
	| { kind: "retry" }
	| { kind: "final"; events: unknown[]; message: unknown };

/**
 * Start one attempt on one candidate and pull events until it either produces content or fails.
 * An error before any content is reported to the router; a retryable one discards the attempt so
 * the caller can try the next candidate, while a fatal/aborted error is returned as a final event.
 */
async function openAttempt(
	router: Router,
	candidate: ResolvedCandidate,
	call: (model: unknown, context: unknown, options: unknown) => ModelStream,
	context: unknown,
	baseOptions: unknown,
	signal: AbortSignal | undefined,
): Promise<AttemptResult> {
	const release = await router.acquire(candidate);
	let stream: ModelStream;
	try {
		stream = call(candidate.catalogModel, context, rewriteOptions(baseOptions, candidate.thinkingLevel));
	} catch (error) {
		release();
		const kind = router.reportFailure(candidate, errorMessageOf(error), signal?.aborted === true);
		if (retryableKind(kind)) return { kind: "retry" };
		throw error;
	}
	const iterator = stream[Symbol.asyncIterator]();
	const buffered: unknown[] = [];
	let committed = false;
	try {
		while (!committed) {
			const next = await iterator.next();
			if (next.done) {
				release();
				const kind = router.reportFailure(candidate, "stream ended without producing content", signal?.aborted === true);
				if (retryableKind(kind)) return { kind: "retry" };
				throw new Error("model stream ended without producing content");
			}
			const event = next.value as any;
			buffered.push(event);
			if (event?.type === "error") {
				release();
				const aborted = signal?.aborted === true || event.reason === "aborted";
				const kind = router.reportFailure(candidate, eventErrorMessage(event), aborted);
				if (retryableKind(kind)) return { kind: "retry" };
				return { kind: "final", events: buffered, message: event.error };
			}
			if (event?.type !== "start") {
				committed = true;
				break;
			}
		}
	} catch (error) {
		release();
		const kind = router.reportFailure(candidate, errorMessageOf(error), signal?.aborted === true);
		if (retryableKind(kind)) return { kind: "retry" };
		throw error;
	}
	return { kind: "ready", events: buffered, iterator, stream, candidate, release };
}

/**
 * A stream wrapper that chooses a candidate per request, retries the request on another
 * candidate when it fails before producing content, and passes the chosen stream's events and
 * final result through unchanged once content starts.
 */
function routedStream(
	router: Router,
	call: (model: unknown, context: unknown, options: unknown) => ModelStream,
	context: unknown,
	baseOptions: unknown,
): ModelStream {
	const signal = (baseOptions as { signal?: AbortSignal } | undefined)?.signal;
	const queue: unknown[] = [];
	const waiters: ((result: IteratorResult<unknown>) => void)[] = [];
	let started = false;
	let finished = false;
	let failure: unknown;
	let finalResolve!: (message: unknown) => void;
	let finalReject!: (error: unknown) => void;
	const finalPromise = new Promise<unknown>((resolve, reject) => {
		finalResolve = resolve;
		finalReject = reject;
	});
	// A caller that only iterates never observes the result promise.
	void finalPromise.catch(() => undefined);

	const push = (event: unknown): void => {
		const waiter = waiters.shift();
		if (waiter) waiter({ value: event, done: false });
		else queue.push(event);
	};
	const finish = (): void => {
		finished = true;
		for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true });
	};
	const fail = (error: unknown): void => {
		failure = error;
		finalReject(error);
		finish();
	};

	const pump = async (): Promise<void> => {
		const excluded = new Set<string>();
		try {
			for (;;) {
				const candidate = await router.pick(excluded);
				if (!candidate) throw new AllCandidatesUnavailableError(router.describeUnavailable(excluded));
				const attempt = await openAttempt(router, candidate, call, context, baseOptions, signal);
				if (attempt.kind === "retry") {
					excluded.add(candidate.key);
					continue;
				}
				if (attempt.kind === "final") {
					for (const event of attempt.events) push(event);
					finalResolve(attempt.message);
					finish();
					return;
				}
				for (const event of attempt.events) push(event);
				let message: unknown;
				let failedMidStream = false;
				try {
					for (;;) {
						const next = await attempt.iterator.next();
						if (next.done) break;
						const event = next.value as any;
						push(event);
						if (event?.type === "done") {
							message = event.message;
						} else if (event?.type === "error") {
							message = event.error;
							failedMidStream = true;
							router.reportFailure(
								attempt.candidate,
								eventErrorMessage(event),
								signal?.aborted === true || event.reason === "aborted",
							);
						}
					}
				} catch (error) {
					router.reportFailure(attempt.candidate, errorMessageOf(error), signal?.aborted === true);
					attempt.release();
					fail(error);
					return;
				}
				attempt.release();
				if (message !== undefined) {
					if (!failedMidStream) router.reportSuccess(attempt.candidate);
					finalResolve(message);
				} else {
					try {
						const result = await attempt.stream.result();
						router.reportSuccess(attempt.candidate);
						finalResolve(result);
					} catch (error) {
						finalReject(error);
					}
				}
				finish();
				return;
			}
		} catch (error) {
			fail(error);
		}
	};

	const ensureStarted = (): void => {
		if (started) return;
		started = true;
		void pump();
	};

	return {
		async *[Symbol.asyncIterator]() {
			ensureStarted();
			for (;;) {
				if (queue.length > 0) {
					yield queue.shift();
					continue;
				}
				if (finished) {
					if (failure !== undefined) throw failure;
					return;
				}
				const next = await new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve));
				if (next.done) {
					if (failure !== undefined) throw failure;
					return;
				}
				yield next.value;
			}
		},
		result() {
			ensureStarted();
			return finalPromise;
		},
	};
}

/** Non-streaming request (`complete`/`completeSimple`) with the same failover loop. */
async function routedUnary(
	router: Router,
	call: (model: unknown, context: unknown, options: unknown) => Promise<unknown>,
	context: unknown,
	baseOptions: unknown,
): Promise<unknown> {
	const signal = (baseOptions as { signal?: AbortSignal } | undefined)?.signal;
	const excluded = new Set<string>();
	for (;;) {
		const candidate = await router.pick(excluded);
		if (!candidate) throw new AllCandidatesUnavailableError(router.describeUnavailable(excluded));
		const release = await router.acquire(candidate);
		let result: any;
		try {
			result = await call(candidate.catalogModel, context, rewriteOptions(baseOptions, candidate.thinkingLevel));
		} catch (error) {
			release();
			const kind = router.reportFailure(candidate, errorMessageOf(error), signal?.aborted === true);
			if (retryableKind(kind)) {
				excluded.add(candidate.key);
				continue;
			}
			throw error;
		}
		release();
		if (result && typeof result === "object" && result.stopReason === "error") {
			const text = typeof result.errorMessage === "string" ? result.errorMessage : "model error";
			const kind = router.reportFailure(candidate, text, signal?.aborted === true);
			if (retryableKind(kind)) {
				excluded.add(candidate.key);
				continue;
			}
			return result;
		}
		router.reportSuccess(candidate);
		return result;
	}
}

function modelProvider(model: unknown): string {
	return (model as { provider?: string } | null)?.provider ?? "unknown";
}

/**
 * Route every chat request through `router`: pick a provider/model/thinking-level candidate,
 * apply its provider and global concurrency slots, rewrite the model and thinking level, and
 * fail over to the next candidate on a retryable error before content starts. Deferred fetches,
 * image generation, and classifiers keep their requested model and take a provider slot only.
 */
export function routeModels(models: Models, router: Router): Models {
	const invoke = (target: Models, property: string) => (target as any)[property] as (...args: unknown[]) => unknown;
	return new Proxy(models, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function" || typeof property !== "string" || !REQUEST_METHODS.has(property)) return value;
			const call = invoke(target, property);
			if (property === "stream" || property === "streamSimple") {
				return (model: unknown, context: unknown, options?: unknown): ModelStream =>
					routedStream(router, (chosen, ctx, opts) => call.call(target, chosen, ctx, opts) as ModelStream, context, options);
			}
			if (property === "complete" || property === "completeSimple") {
				return (model: unknown, context: unknown, options?: unknown): Promise<unknown> =>
					routedUnary(router, (chosen, ctx, opts) => call.call(target, chosen, ctx, opts) as Promise<unknown>, context, options);
			}
			if (STREAM_METHODS.has(property)) {
				return (model: unknown, ...args: unknown[]): ModelStream => {
					const provider = modelProvider(model);
					return gatedStream(() => router.acquireProvider(provider), () => call.call(target, model, ...args) as ModelStream);
				};
			}
			return async (model: unknown, ...args: unknown[]) => {
				const release = await router.acquireProvider(modelProvider(model));
				try {
					return await call.call(target, model, ...args);
				} finally {
					release();
				}
			};
		},
	}) as Models;
}

export interface ModelBundle {
	models: Models;
	/** Resolve a deployment agent config to a durable model reference, failing early. */
	ref(agent: AgentConfig): { provider: string; modelId: string };
	/** Present when `routing.candidates` is configured. */
	router?: Router;
}

/**
 * No stored credentials: the swarm has no auth.json. API keys come from the environment through
 * `apiKey` in models.json, so this store is empty and refuses writes.
 */
const NO_CREDENTIALS: CredentialStore = {
	async read() {
		return undefined;
	},
	async list() {
		return [];
	},
	async modify(_providerId, _fn) {
		throw new Error("rand-swarm keeps no credential store; set the API key in .env");
	},
	async delete() {
		throw new Error("rand-swarm keeps no credential store; set the API key in .env");
	},
};

/** The part of models.json the swarm reads: provider keys and the model ids they declare. */
interface ModelsFile {
	providers?: Record<string, { apiKey?: unknown; models?: { id?: unknown }[] }>;
}

function readModelsFile(path: string): ModelsFile {
	return JSON.parse(readFileSync(path, "utf8")) as ModelsFile;
}

/** Every `"provider/modelId"` pair models.json declares, in file order. */
function configuredKeys(file: ModelsFile): string[] {
	const keys: string[] = [];
	for (const [provider, entry] of Object.entries(file.providers ?? {})) {
		for (const model of entry.models ?? []) {
			if (typeof model.id === "string" && model.id !== "") keys.push(`${provider}/${model.id}`);
		}
	}
	return keys;
}

/**
 * Hide pi-ai's built-in model catalog: the swarm only sees the models models.json declares.
 * `getModels()` is the catalog enumeration compaction thresholds and model hints read; filtering
 * it here keeps callers off the thousands of built-in models the swarm never uses.
 */
function configuredCatalog(models: Models, keys: readonly string[]): Models {
	const allowed = new Set(keys);
	return new Proxy(models, {
		get(target, property) {
			if (property === "getModels") {
				return (provider?: string) =>
					target.getModels(provider).filter((model) => allowed.has(`${model.provider}/${model.id}`));
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	}) as Models;
}

/** Environment variables a models.json `apiKey` value refers to, e.g. `$OPENKODO_API_KEY`. */
function referencedEnvVars(value: unknown): string[] {
	if (typeof value !== "string") return [];
	const names: string[] = [];
	for (const match of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) names.push(match[1]!);
	return names;
}

/** Fail at boot, with the variable's name, when a provider's API key is not in the environment. */
function checkKeys(file: ModelsFile, modelsPath: string, providers: readonly string[]): void {
	const problems: string[] = [];
	for (const provider of new Set(providers)) {
		const apiKey = file.providers?.[provider]?.apiKey;
		if (apiKey === undefined) {
			problems.push(`provider "${provider}" has no apiKey in ${modelsPath}`);
			continue;
		}
		// A literal key in models.json is configured; a $VAR reference needs the variable set.
		const absent = referencedEnvVars(apiKey).filter((name) => !process.env[name]);
		if (absent.length > 0) {
			problems.push(`provider "${provider}" needs ${absent.join(", ")} in the environment (put it in .env)`);
		}
	}
	if (problems.length > 0) throw new Error(`model credentials are not configured: ${problems.join("; ")}`);
}

export async function createModels(config: SwarmConfig, log?: (message: string) => void): Promise<ModelBundle> {
	const file = readModelsFile(config.modelsPath);
	const profileProviders = [
		config.agents.supervisor.provider,
		config.agents.project.provider,
		config.agents.subagent.provider,
	];
	const disabled = (provider: string): boolean => config.providers[provider]?.enabled === false;
	const routingConfigured = config.routing.candidates.length > 0;
	const enabledCandidates = config.routing.candidates.filter((candidate) => {
		if (!disabled(candidate.provider)) return true;
		log?.(`provider ${candidate.provider} is disabled; skipping routing candidate ${candidateKey(candidate)}`);
		return false;
	});
	if (routingConfigured && enabledCandidates.length === 0) {
		throw new Error("routing: every routing candidate belongs to a disabled provider (providers.<id>.enabled: false)");
	}
	if (!routingConfigured) {
		for (const [role, agent] of Object.entries(config.agents)) {
			if (disabled(agent.provider)) {
				throw new Error(
					`agents.${role} uses provider "${agent.provider}", which is disabled (providers.${agent.provider}.enabled: false)`,
				);
			}
		}
	}
	// With routing on, requests only reach enabled candidates; profile models just stay stored
	// conversation defaults, so their keys are not required when their provider is disabled.
	const keyProviders = routingConfigured
		? [...new Set(enabledCandidates.map((candidate) => candidate.provider))]
		: [...new Set(profileProviders)];
	checkKeys(file, config.modelsPath, keyProviders);

	const runtime = await ModelRuntime.create({
		modelsPath: config.modelsPath,
		credentials: NO_CREDENTIALS,
		modelsStorePath: join(config.dataDir, "models-store.json"),
		allowModelNetwork: false,
	});
	const models = configuredCatalog(runtime, configuredKeys(file));

	const bundle: ModelBundle = {
		models,
		ref(agent) {
			// Fail here, at boot, rather than inside a run with an opaque provider error later.
			const model = models.getModel(agent.provider, agent.model);
			if (!model) {
				const available = models
					.getModels(agent.provider)
					.map((candidate) => candidate.id)
					.slice(0, 12)
					.join(", ");
				throw new Error(
					`model "${agent.provider}/${agent.model}" is not in ${config.modelsPath}` +
						(available ? ` (available: ${available})` : ""),
				);
			}
			return { provider: agent.provider, modelId: agent.model };
		},
	};

	if (config.routing.candidates.length === 0) return bundle;

	const resolved: ResolvedCandidate[] = [];
	const seen = new Set<string>();
	for (const candidate of enabledCandidates) {
		const key = candidateKey(candidate);
		if (seen.has(key)) throw new Error(`routing: duplicate candidate "${key}"`);
		seen.add(key);
		const model = models.getModel(candidate.provider, candidate.model);
		if (!model) {
			const available = models
				.getModels(candidate.provider)
				.map((entry) => entry.id)
				.slice(0, 12)
				.join(", ");
			throw new Error(
				`routing: model "${candidate.provider}/${candidate.model}" is not in ${config.modelsPath}` +
					(available ? ` (available: ${available})` : ""),
			);
		}
		const levelMap = (model as unknown as { thinkingLevelMap?: Record<string, unknown> }).thinkingLevelMap;
		if (levelMap && levelMap[candidate.thinkingLevel] === null) {
			throw new Error(
				`routing: model "${candidate.provider}/${candidate.model}" does not support thinkingLevel "${candidate.thinkingLevel}"`,
			);
		}
		resolved.push({ ...candidate, key, catalogModel: model });
	}

	const specs: QuotaProbeSpec[] = [];
	for (const [providerName, providerConfig] of Object.entries(config.providers)) {
		if (!providerConfig.enabled) continue;
		const quota = providerConfig.quota;
		if (!quota || quota.kind === "off") continue;
		const apiKey = resolveQuotaApiKey(providerName, quota, file.providers?.[providerName]?.apiKey);
		specs.push({ provider: providerName, config: quota, apiKey });
	}

	const providerLimits = new Map<string, number>();
	for (const [providerName, providerConfig] of Object.entries(config.providers)) {
		if (providerConfig.enabled && providerConfig.maxConcurrent !== undefined) {
			providerLimits.set(providerName, providerConfig.maxConcurrent);
		}
	}
	for (const candidate of resolved) {
		if (!providerLimits.has(candidate.provider)) {
			providerLimits.set(candidate.provider, config.runtime.maxConcurrentRequests);
		}
	}

	const quota = new QuotaManager({
		specs,
		storePath: join(config.dataDir, "quota.sqlite"),
		pollIntervalMs: config.routing.quotaPollIntervalMs,
		cacheTtlMs: config.routing.quotaCacheTtlMs,
		fallbackCooldownMs: config.routing.quotaErrorCooldownMs,
		log,
	});
	const router = new Router({
		candidates: resolved,
		config: config.routing,
		quota,
		// No separate global bottleneck: the total equals the sum of enabled provider caps.
		globalLimit: totalModelConcurrency(config),
		providerLimits,
		log,
	});
	quota.start();
	bundle.router = router;
	return bundle;
}
