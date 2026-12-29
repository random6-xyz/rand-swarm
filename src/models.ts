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
import type { AgentConfig, SwarmConfig } from "./config.ts";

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

export interface ModelBundle {
	models: Models;
	/** Resolve a deployment agent config to a durable model reference, failing early. */
	ref(agent: AgentConfig): { provider: string; modelId: string };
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

export async function createModels(config: SwarmConfig): Promise<ModelBundle> {
	const file = readModelsFile(config.modelsPath);
	checkKeys(file, config.modelsPath, [config.agents.supervisor.provider, config.agents.project.provider, config.agents.subagent.provider]);

	const runtime = await ModelRuntime.create({
		modelsPath: config.modelsPath,
		credentials: NO_CREDENTIALS,
		modelsStorePath: join(config.dataDir, "models-store.json"),
		allowModelNetwork: false,
	});
	const models = configuredCatalog(runtime, configuredKeys(file));

	return {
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
}
