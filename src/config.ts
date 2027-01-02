/**
 * config.yaml loading. Everything the swarm needs to boot comes from one file, the `.env`
 * beside it, and a few environment variables. Validation fails fast with a readable message.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentConfig {
	provider: string;
	model: string;
	thinkingLevel: ThinkingLevel;
	maxTurns?: number;
}

/** Compaction thresholds of one model, as percentages of its `contextWindow` in models.json. */
export interface ModelCompactionConfig {
	/** Blocking threshold: the next request waits for a compaction above this share of the window. */
	compactAtPercent?: number;
	/** Background compaction starts here; 0 disables it. Absent: Pi Durable's default 32768 tokens below. */
	backgroundAtPercent?: number;
	/** Recent context a summary keeps verbatim. Absent: Pi Durable's default 20000 tokens. */
	keepRecentPercent?: number;
}

/** Built-in percentage presets, named after the work they favor. */
export type CompactionProfile = "cost" | "balanced" | "long";

export interface CompactionConfig {
	/** Preset applied to every model in models.json; a model entry overrides it field by field. */
	profile?: CompactionProfile;
	/** Per-model compaction settings, keyed by the exact `"provider/modelId"`. */
	models: Record<string, ModelCompactionConfig>;
}

export interface BoardConfig {
	/** Whether a failed board status update blocks the action that required it (delegate). */
	enforce: boolean;
	/** Status option names on the board, matched case-insensitively to the project's Status field. */
	statuses: {
		inProgress: string;
		inReview: string;
		done: string;
	};
}

export interface ProjectConfig {
	id: string;
	name: string;
	repo: string;
	path: string;
	baseBranch: string;
	/** Whether the project is active. A disabled project runs nothing and gets no agent. */
	enabled: boolean;
	/** Whether the project's agent may merge pull requests into baseBranch. */
	merge: boolean;
	/** How many subagents the project's scheduler is advised to run at once. */
	recommendedParallelSubagents: number;
	projectOwner?: string;
	projectNumber?: number;
	channelId?: string;
}

/** One provider's enable flag, request cap, and quota check. */
export interface ProviderConfig {
	/** When false, the provider is not probed, not routed to, and needs no API key. Default true. */
	enabled: boolean;
	/** Most requests in flight to this provider at once. Absent: `runtime.maxConcurrentRequests`. */
	maxConcurrent?: number;
	quota?: QuotaConfig;
}

/** How to read a provider's remaining quota. `off` keeps the provider unmonitored. */
export type QuotaConfig =
	| { kind: "off" }
	| {
			kind: "opencode-go" | "routerplus-pass" | "openkodo";
			url: string;
			/** Key literal or `$VAR`; absent: the provider's `apiKey` in models.json. */
			apiKey?: string;
			/** Only these usage windows count; absent counts every window the response carries. */
			windows?: string[];
			/** A window at or below this remaining percent counts as exhausted. */
			reservePercent: number;
			timeoutMs: number;
		};

/** One model a routed request may go to, with its share of the traffic. */
export interface RouteCandidate {
	provider: string;
	model: string;
	thinkingLevel: ThinkingLevel;
	/** Relative share among the available candidates. */
	weight: number;
}

/** Provider routing: which candidates serve requests, and how fast quota is re-checked. */
export interface RoutingConfig {
	/** Empty disables routing: every request uses the conversation's model. */
	candidates: RouteCandidate[];
	/** How often every configured provider's quota is probed in the background. */
	quotaPollIntervalMs: number;
	/** How long a quota snapshot is reused before a request forces a fresh probe. */
	quotaCacheTtlMs: number;
	/** How long a provider that failed transiently is skipped. */
	errorCooldownMs: number;
	/** How long a provider that answered with a quota/rate-limit error is skipped. */
	quotaErrorCooldownMs: number;
}

export interface SwarmConfig {
	/** Absolute path of the file this came from. */
	source: string;
	dataDir: string;
	database: string;
	projects: ProjectConfig[];
	github: {
		projectOwner?: string;
		projectNumber?: number;
	};
	/** Shared GitHub Project Status automation: enforcement and option names. */
	board: BoardConfig;
	discord: {
		enabled: boolean;
		botToken?: string;
		/** Channel that talks to the supervisor. */
		supervisorChannelId?: string;
		allowedUserIds: string[];
	};
	agents: {
		supervisor: AgentConfig;
		project: AgentConfig;
		subagent: AgentConfig;
	};
	runtime: {
		/** Retries inside one model request; Pi Durable's built-in retry. */
		modelRetries: number;
		/** Idle timeout of one model request. */
		modelTimeoutMs: number;
		/** Base backoff between request retries. */
		retryBaseDelayMs: number;
		/** Wait before resuming work after retries are exhausted or the API fails. */
		failureBackoffMs: number;
		/** Idle pulse of the supervisor loop; 0 disables it. */
		sweepIntervalMs: number;
		/** Most model (API) requests in flight at once across the whole swarm. */
		maxConcurrentRequests: number;
	};
	/** Per-model compaction thresholds as percentages of the model's context window. */
	compaction: CompactionConfig;
	/** Per-provider concurrency caps and quota probes, keyed by provider id. */
	providers: Record<string, ProviderConfig>;
	/** Provider/model/thinking-level candidates and their request shares. */
	routing: RoutingConfig;
	/** Provider and model definitions: rand-swarm's own models.json, never the Pi agent's. */
	modelsPath: string;
}

const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "xhigh", "max"];

/** rand-swarm's own provider definitions, next to the code that reads them. */
const DEFAULT_MODELS_PATH = new URL("../models.json", import.meta.url).pathname;

export class ConfigError extends Error {}

function fail(message: string): never {
	throw new ConfigError(message);
}

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads `a.b.c` out of the parsed YAML. */
function get(source: Mapping, path: string): unknown {
	return path.split(".").reduce<unknown>((carry, key) => (isMapping(carry) ? carry[key] : undefined), source);
}

function required(source: Mapping, path: string): string {
	const value = get(source, path);
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string" || value.trim() === "") fail(`config: "${path}" is required and must be a non-empty string`);
	return value.trim();
}

function optional(source: Mapping, path: string): string | undefined {
	const value = get(source, path);
	if (value === undefined || value === null) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string" || value.trim() === "") fail(`config: "${path}" must be a non-empty string when set`);
	return value.trim();
}

function number(source: Mapping, path: string, fallback: number): number {
	const value = get(source, path);
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		fail(`config: "${path}" must be a number of 0 or more`);
	}
	return value;
}

function boolean(source: Mapping, path: string, fallback: boolean): boolean {
	const value = get(source, path);
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "boolean") fail(`config: "${path}" must be true or false`);
	return value;
}

function positiveInt(source: Mapping, path: string, fallback: number): number {
	const value = get(source, path);
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		fail(`config: "${path}" must be an integer of 1 or more`);
	}
	return value;
}

function agent(source: Mapping, name: string, defaults: { provider?: string; model?: string }): AgentConfig {
	const base = `agents.${name}`;
	const provider = optional(source, `${base}.provider`) ?? defaults.provider;
	if (!provider) fail(`config: "${base}.provider" is required (or set "agents.defaults.provider")`);
	const model = optional(source, `${base}.model`) ?? defaults.model;
	if (!model) fail(`config: "${base}.model" is required (or set "agents.defaults.model")`);
	const thinking = (optional(source, `${base}.thinkingLevel`) ?? "high") as ThinkingLevel;
	if (!THINKING_LEVELS.includes(thinking)) {
		fail(`config: "${base}.thinkingLevel" must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	const maxTurnsRaw = get(source, `${base}.maxTurns`);
	const result: AgentConfig = { provider, model, thinkingLevel: thinking };
	if (maxTurnsRaw !== undefined && maxTurnsRaw !== null) {
		if (typeof maxTurnsRaw !== "number" || !Number.isInteger(maxTurnsRaw) || maxTurnsRaw < 1) {
			fail(`config: "${base}.maxTurns" must be an integer of 1 or more`);
		}
		result.maxTurns = maxTurnsRaw;
	}
	return result;
}

/** A percentage: `0` to `100` when zero is allowed, otherwise above 0 and at most 100. */
function percentOf(value: unknown, path: string, allowZero: boolean): number {
	const ok = typeof value === "number" && Number.isFinite(value) && value <= 100 && (allowZero ? value >= 0 : value > 0);
	if (!ok) fail(`config: "${path}" must be a number ${allowZero ? "of 0 to 100" : "above 0 and at most 100"}`);
	return value as number;
}

function compaction(source: Mapping): CompactionConfig {
	const raw = source.compaction;
	if (raw === undefined || raw === null) return { models: {} };
	if (!isMapping(raw)) fail(`config: "compaction" must be a mapping`);
	for (const key of Object.keys(raw)) {
		if (key !== "models" && key !== "profile") {
			fail(`config: "compaction.${key}" is not a setting (use profile or models)`);
		}
	}
	const result: CompactionConfig = { models: {} };
	const profile = optional(raw, "profile");
	if (profile !== undefined) {
		if (profile !== "cost" && profile !== "balanced" && profile !== "long") {
			fail(`config: "compaction.profile" must be one of cost, balanced, long`);
		}
		result.profile = profile;
	}
	const rawModels = raw.models;
	if (rawModels === undefined || rawModels === null) return result;
	if (!isMapping(rawModels)) fail(`config: "compaction.models" must be a mapping keyed by "provider/modelId"`);
	for (const [key, value] of Object.entries(rawModels)) {
		const base = `compaction.models.${key}`;
		if (!/^[^\s/]+\/[^\s/]+$/.test(key)) fail(`config: "${base}" must be keyed by "provider/modelId"`);
		if (!isMapping(value)) fail(`config: "${base}" must be a mapping`);
		for (const field of Object.keys(value)) {
			if (field !== "compactAtPercent" && field !== "backgroundAtPercent" && field !== "keepRecentPercent") {
				fail(`config: "${base}.${field}" is not a setting (use compactAtPercent, backgroundAtPercent or keepRecentPercent)`);
			}
		}
		const entry: ModelCompactionConfig = {};
		if (value.compactAtPercent !== undefined && value.compactAtPercent !== null) {
			entry.compactAtPercent = percentOf(value.compactAtPercent, `${base}.compactAtPercent`, false);
		}
		if (value.backgroundAtPercent !== undefined && value.backgroundAtPercent !== null) {
			entry.backgroundAtPercent = percentOf(value.backgroundAtPercent, `${base}.backgroundAtPercent`, true);
		}
		if (value.keepRecentPercent !== undefined && value.keepRecentPercent !== null) {
			entry.keepRecentPercent = percentOf(value.keepRecentPercent, `${base}.keepRecentPercent`, true);
		}
		result.models[key] = entry;
	}
	return result;
}

function quotaConfig(raw: unknown, base: string): QuotaConfig {
	if (!isMapping(raw)) fail(`config: "${base}" must be a mapping`);
	const kind = optional({ quota: raw }, "quota.kind");
	if (kind === undefined) fail(`config: "${base}.kind" is required (use off, opencode-go, openkodo or routerplus-pass)`);
	if (kind === "off") return { kind: "off" };
	if (kind !== "opencode-go" && kind !== "routerplus-pass" && kind !== "openkodo") {
		fail(`config: "${base}.kind" must be one of off, opencode-go, openkodo, routerplus-pass`);
	}
	const url = required({ quota: raw }, "quota.url");
	if (!/^https?:\/\//.test(url)) fail(`config: "${base}.url" must be an http(s) URL`);
	const apiKey = optional({ quota: raw }, "quota.apiKey");
	const rawWindows = raw.windows;
	let windows: string[] | undefined;
	if (rawWindows !== undefined && rawWindows !== null) {
		if (!Array.isArray(rawWindows) || rawWindows.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
			fail(`config: "${base}.windows" must be a list of non-empty strings`);
		}
		windows = (rawWindows as string[]).map((entry) => entry.trim());
	}
	const reserveRaw = raw.reservePercent;
	const reservePercent = reserveRaw === undefined || reserveRaw === null ? 0 : percentOf(reserveRaw, `${base}.reservePercent`, true);
	const timeoutRaw = raw.timeoutMs;
	let timeoutMs = 15_000;
	if (timeoutRaw !== undefined && timeoutRaw !== null) {
		if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw) || timeoutRaw < 100) {
			fail(`config: "${base}.timeoutMs" must be an integer of 100 or more`);
		}
		timeoutMs = timeoutRaw;
	}
	return {
		kind,
		url,
		...(apiKey !== undefined ? { apiKey } : {}),
		...(windows !== undefined ? { windows } : {}),
		reservePercent,
		timeoutMs,
	};
}

function providers(source: Mapping): Record<string, ProviderConfig> {
	const raw = source.providers;
	if (raw === undefined || raw === null) return {};
	if (!isMapping(raw)) fail(`config: "providers" must be a mapping`);
	const result: Record<string, ProviderConfig> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (!isMapping(value)) fail(`config: "providers.${name}" must be a mapping`);
		const scoped: Mapping = { provider: value };
		const entry: ProviderConfig = { enabled: boolean(scoped, "provider.enabled", true) };
		const maxRaw = value.maxConcurrent;
		if (maxRaw !== undefined && maxRaw !== null) {
			if (typeof maxRaw !== "number" || !Number.isInteger(maxRaw) || maxRaw < 1) {
				fail(`config: "providers.${name}.maxConcurrent" must be an integer of 1 or more`);
			}
			entry.maxConcurrent = maxRaw;
		}
		if (value.quota !== undefined && value.quota !== null) {
			entry.quota = quotaConfig(value.quota, `providers.${name}.quota`);
		}
		result[name] = entry;
	}
	return result;
}

function routing(source: Mapping): RoutingConfig {
	const defaults: RoutingConfig = {
		candidates: [],
		quotaPollIntervalMs: 60_000,
		quotaCacheTtlMs: 30_000,
		errorCooldownMs: 30_000,
		quotaErrorCooldownMs: 60_000,
	};
	const raw = source.routing;
	if (raw === undefined || raw === null) return defaults;
	if (!isMapping(raw)) fail(`config: "routing" must be a mapping`);
	const scoped: Mapping = { routing: raw };
	const result: RoutingConfig = {
		candidates: [],
		quotaPollIntervalMs: number(scoped, "routing.quotaPollIntervalMs", defaults.quotaPollIntervalMs),
		quotaCacheTtlMs: number(scoped, "routing.cacheTtlMs", defaults.quotaCacheTtlMs),
		errorCooldownMs: number(scoped, "routing.errorCooldownMs", defaults.errorCooldownMs),
		quotaErrorCooldownMs: number(scoped, "routing.quotaErrorCooldownMs", defaults.quotaErrorCooldownMs),
	};
	const rawCandidates = raw.candidates;
	if (rawCandidates === undefined || rawCandidates === null) return result;
	if (!Array.isArray(rawCandidates)) fail(`config: "routing.candidates" must be a list`);
	rawCandidates.forEach((value, index) => {
		const base = `routing.candidates[${index}]`;
		if (!isMapping(value)) fail(`config: "${base}" must be a mapping`);
		const entry: Mapping = { candidate: value };
		const provider = required(entry, "candidate.provider");
		const model = required(entry, "candidate.model");
		const thinking = (optional(entry, "candidate.thinkingLevel") ?? "high") as ThinkingLevel;
		if (!THINKING_LEVELS.includes(thinking)) {
			fail(`config: "${base}.thinkingLevel" must be one of ${THINKING_LEVELS.join(", ")}`);
		}
		const weightRaw = value.weight;
		let weight = 1;
		if (weightRaw !== undefined && weightRaw !== null) {
			if (typeof weightRaw !== "number" || !Number.isFinite(weightRaw) || weightRaw <= 0) {
				fail(`config: "${base}.weight" must be a number above 0`);
			}
			weight = weightRaw;
		}
		result.candidates.push({ provider, model, thinkingLevel: thinking, weight });
	});
	return result;
}

function board(source: Mapping): BoardConfig {
	const statuses = { inProgress: "In Progress", inReview: "In Review", done: "Done" };
	const raw = source.board;
	if (raw === undefined || raw === null) return { enforce: true, statuses };
	if (!isMapping(raw)) fail(`config: "board" must be a mapping`);
	const enforce = boolean({ board: raw }, "board.enforce", true);
	const rawStatuses = raw.statuses;
	if (rawStatuses !== undefined && rawStatuses !== null) {
		if (!isMapping(rawStatuses)) fail(`config: "board.statuses" must be a mapping`);
		for (const key of Object.keys(rawStatuses)) {
			if (key !== "inProgress" && key !== "inReview" && key !== "done") {
				fail(`config: "board.statuses.${key}" is not a setting (use inProgress, inReview or done)`);
			}
		}
		const scope: Mapping = { board: { statuses: rawStatuses } };
		statuses.inProgress = optional(scope, "board.statuses.inProgress") ?? statuses.inProgress;
		statuses.inReview = optional(scope, "board.statuses.inReview") ?? statuses.inReview;
		statuses.done = optional(scope, "board.statuses.done") ?? statuses.done;
	}
	return { enforce, statuses };
}

function projects(source: Mapping, baseDir: string, baseBranch: string): ProjectConfig[] {
	const raw = source.projects;
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) fail(`config: "projects" must be a list`);
	const seen = new Set<string>();
	const result: ProjectConfig[] = [];
	raw.forEach((entry, index) => {
		if (!isMapping(entry)) fail(`config: "projects[${index}]" must be a mapping`);
		const scope: Mapping = { entry };
		const repo = required(scope, "entry.repo");
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`config: "projects[${index}].repo" must look like owner/name`);
		const id = optional(scope, "entry.id") ?? repo.split("/")[1]!;
		if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
			fail(`config: "projects[${index}].id" must use lower-case letters, digits, "-" or "_"`);
		}
		if (seen.has(id)) fail(`config: duplicate project id "${id}"`);
		seen.add(id);
		const rawPath = required(scope, "entry.path");
		const path = isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
		if (!existsSync(path)) fail(`config: project "${id}" path does not exist: ${path}`);
		const numberText = optional(scope, "entry.projectNumber");
		result.push({
			id,
			name: optional(scope, "entry.name") ?? id,
			repo,
			path,
			baseBranch: optional(scope, "entry.baseBranch") ?? baseBranch,
			enabled: boolean(scope, "entry.enabled", true),
			merge: boolean(scope, "entry.merge", true),
			recommendedParallelSubagents: positiveInt(scope, "entry.recommendedParallelSubagents", 2),
			projectOwner: optional(scope, "entry.projectOwner"),
			...(numberText !== undefined ? { projectNumber: Number(numberText) } : {}),
			channelId: optional(scope, "entry.channelId"),
		});
	});
	return result;
}

/** A provider's effective request cap: its own maxConcurrent, else the runtime default. */
export function effectiveProviderLimit(config: SwarmConfig, provider: string): number {
	return config.providers[provider]?.maxConcurrent ?? config.runtime.maxConcurrentRequests;
}

/**
 * Total model request concurrency the swarm can have in flight: with routing configured, the sum
 * of the enabled candidates' provider caps (a disabled provider contributes nothing); without
 * routing, the single runtime cap.
 */
export function totalModelConcurrency(config: SwarmConfig): number {
	if (config.routing.candidates.length === 0) return config.runtime.maxConcurrentRequests;
	const providers = new Set<string>();
	for (const candidate of config.routing.candidates) {
		if (config.providers[candidate.provider]?.enabled === false) continue;
		providers.add(candidate.provider);
	}
	if (providers.size === 0) return config.runtime.maxConcurrentRequests;
	let total = 0;
	for (const provider of providers) total += effectiveProviderLimit(config, provider);
	return total;
}

export function resolveConfigPath(explicit?: string): string {
	if (explicit) return resolve(explicit);
	const fromEnv = process.env.SWARM_CONFIG?.trim();
	if (fromEnv) return resolve(fromEnv);
	return resolve(process.cwd(), "config.yaml");
}

/**
 * Load the `.env` beside config.yaml into the environment. **The swarm's own file wins over
 * whatever the launching shell inherited**: a Pi agent session on this machine exports its own
 * DISCORD_BOT_TOKEN (and other PI_* / bot variables), and those must never stand in for the
 * bot and key this deployment names. A variable missing from `.env` still falls back to the
 * inherited environment or to config.yaml.
 */
export function loadDotEnv(directory: string): void {
	const path = join(directory, ".env");
	if (!existsSync(path)) return;
	for (const raw of readFileSync(path, "utf8").split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		process.env[key] = value;
	}
}

export function loadConfig(explicit?: string): SwarmConfig {
	const source = resolveConfigPath(explicit);
	if (!existsSync(source)) fail(`config: no config file at ${source} (copy config.example.yaml to config.yaml)`);
	loadDotEnv(dirname(source));
	let parsed: unknown;
	try {
		parsed = parseYaml(readFileSync(source, "utf8"));
	} catch (error) {
		fail(`config: cannot parse ${source}: ${(error as Error).message}`);
	}
	if (!isMapping(parsed)) fail(`config: ${source} must contain a mapping`);

	const baseDir = dirname(source);
	const dataDir = resolve(baseDir, optional(parsed, "dataDir") ?? "data");
	const defaults: { provider?: string; model?: string } = {
		provider: optional(parsed, "agents.defaults.provider"),
		model: optional(parsed, "agents.defaults.model"),
	};
	const baseBranch = optional(parsed, "git.baseBranch") ?? "main";
	const modelsPath = resolve(baseDir, optional(parsed, "models") ?? DEFAULT_MODELS_PATH);
	const projectNumber = optional(parsed, "github.projectNumber");

	const allowedUserIds: string[] = [];
	const rawAllowed = get(parsed, "discord.allowedUserIds");
	if (Array.isArray(rawAllowed)) {
		for (const value of rawAllowed) {
			if (typeof value === "string" && value.trim()) allowedUserIds.push(value.trim());
		}
	}

	const config: SwarmConfig = {
		source,
		dataDir,
		database: resolve(baseDir, optional(parsed, "database") ?? join(dataDir, "state.sqlite")),
		projects: projects(parsed, baseDir, baseBranch),
		github: {
			projectOwner: optional(parsed, "github.projectOwner"),
			...(projectNumber !== undefined ? { projectNumber: Number(projectNumber) } : {}),
		},
		board: board(parsed),
		discord: {
			enabled: boolean(parsed, "discord.enabled", false),
			botToken: process.env.DISCORD_BOT_TOKEN?.trim() || optional(parsed, "discord.botToken"),
			supervisorChannelId: optional(parsed, "discord.supervisorChannelId"),
			allowedUserIds,
		},
		agents: {
			supervisor: agent(parsed, "supervisor", defaults),
			project: agent(parsed, "project", defaults),
			subagent: agent(parsed, "subagent", defaults),
		},
		runtime: {
			modelRetries: number(parsed, "runtime.modelRetries", 5),
			modelTimeoutMs: number(parsed, "runtime.modelTimeoutMs", 240_000),
			retryBaseDelayMs: number(parsed, "runtime.retryBaseDelayMs", 2_000),
			failureBackoffMs: number(parsed, "runtime.failureBackoffMs", 300_000),
			sweepIntervalMs: number(parsed, "runtime.sweepIntervalMs", 900_000),
			maxConcurrentRequests: positiveInt(parsed, "runtime.maxConcurrentRequests", 8),
		},
		compaction: compaction(parsed),
		providers: providers(parsed),
		routing: routing(parsed),
		modelsPath,
	};

	if (config.discord.enabled) {
		if (!config.discord.botToken) fail(`config: "discord.enabled" needs DISCORD_BOT_TOKEN or discord.botToken`);
		if (!config.discord.supervisorChannelId) fail(`config: "discord.enabled" needs discord.supervisorChannelId`);
	}
	return config;
}
