/**
 * Per-model compaction thresholds as percentages of a model's context window.
 *
 * Pi Durable's compaction policy is absolute token counts (`reserveTokens`, `keepRecentTokens`,
 * `backgroundTokens`); `models.json` knows each model's `contextWindow`. This module turns the
 * percentages in config.yaml into those counts and hands them to the harness as per-model
 * overrides, so one harness serves every configured model and keeps working when a conversation
 * switches to another configured model.
 */
import type { CompactionSettings } from "@earendil-works/pi-durable";
import type { CompactionConfig, CompactionProfile, ModelCompactionConfig } from "./config.ts";

/** Pi Durable's default `keepRecentTokens`, used when neither a profile nor the model sets one. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
/** Pi Durable's default `backgroundTokens`, used when neither a profile nor the model sets one. */
export const DEFAULT_BACKGROUND_TOKENS = 32_768;

/**
 * Recommended thresholds by purpose, as percentages of the context window.
 *
 * The percentages are the table below expressed against a 1Mi window (1,048,576 tokens), so
 * they scale to whatever `contextWindow` each model declares:
 *
 * | preset   | force compact | reserveTokens | keepRecentTokens | backgroundTokens |
 * |----------|---------------|---------------|------------------|------------------|
 * | cost     | 256K (25%)    | 786432        | 32768 (3.125%)   | 32768            |
 * | balanced | 384K (37.5%)  | 655360        | 65536 (6.25%)    | 65536            |
 * | long     | 512K (50%)    | 524288        | 131072 (12.5%)   | 65536            |
 */
export const COMPACTION_PROFILES: Record<CompactionProfile, Required<ModelCompactionConfig>> = {
	cost: { compactAtPercent: 25, backgroundAtPercent: 21.875, keepRecentPercent: 3.125 },
	balanced: { compactAtPercent: 37.5, backgroundAtPercent: 31.25, keepRecentPercent: 6.25 },
	long: { compactAtPercent: 50, backgroundAtPercent: 43.75, keepRecentPercent: 12.5 },
};

/** The part of pi-ai's `Models` this module reads. */
export interface ModelWindows {
	getModel(provider: string, modelId: string): { contextWindow?: number } | undefined;
	getModels(): readonly { provider: string; id: string; contextWindow?: number }[];
}

export interface ResolvedCompaction {
	settings: CompactionSettings;
	/** One line per configured model, for the boot log. */
	log: string[];
}

function splitKey(key: string): { provider: string; modelId: string } {
	const slash = key.indexOf("/");
	return { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
}

function resolveModel(
	key: string,
	entry: ModelCompactionConfig,
	models: ModelWindows,
): { policy: { reserveTokens: number; keepRecentTokens?: number; backgroundTokens?: number }; line: string } {
	const { provider, modelId } = splitKey(key);
	const model = models.getModel(provider, modelId);
	if (model === undefined) throw new Error(`compaction: model "${key}" is not in models.json`);
	const window = model.contextWindow;
	if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) {
		throw new Error(`compaction: model "${key}" has no usable contextWindow in models.json`);
	}
	const compactAtPercent = entry.compactAtPercent;
	if (compactAtPercent === undefined) {
		throw new Error(`compaction: model "${key}" has no compactAtPercent (set compaction.profile or compactAtPercent)`);
	}
	if (entry.backgroundAtPercent !== undefined && entry.backgroundAtPercent >= compactAtPercent) {
		throw new Error(`compaction: model "${key}" needs backgroundAtPercent below compactAtPercent`);
	}
	if (entry.keepRecentPercent !== undefined && entry.keepRecentPercent >= compactAtPercent) {
		throw new Error(`compaction: model "${key}" needs keepRecentPercent below compactAtPercent`);
	}
	// Pi Durable blocks the next request above `contextWindow - reserveTokens`.
	const blockingAt = Math.floor((window * compactAtPercent) / 100);
	const reserveTokens = window - blockingAt;
	let keepRecentTokens: number | undefined;
	if (entry.keepRecentPercent !== undefined) {
		keepRecentTokens = Math.floor((window * entry.keepRecentPercent) / 100);
	} else if (blockingAt <= DEFAULT_KEEP_RECENT_TOKENS) {
		throw new Error(
			`compaction: model "${key}" would compact at ${blockingAt} tokens, leaving no room above the ${DEFAULT_KEEP_RECENT_TOKENS} recent tokens Pi Durable keeps verbatim`,
		);
	}
	const kept = keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
	if (blockingAt <= kept) {
		throw new Error(
			`compaction: model "${key}" would compact at ${blockingAt} tokens, at or below the ${kept} recent tokens it keeps verbatim`,
		);
	}
	let backgroundTokens: number | undefined;
	let backgroundAt: number | undefined;
	if (entry.backgroundAtPercent !== undefined) {
		if (entry.backgroundAtPercent === 0) {
			backgroundTokens = 0;
		} else {
			backgroundAt = Math.floor((window * entry.backgroundAtPercent) / 100);
			// Background starts `backgroundTokens` below the blocking threshold.
			backgroundTokens = blockingAt - backgroundAt;
		}
	} else if (blockingAt <= DEFAULT_BACKGROUND_TOKENS) {
		throw new Error(
			`compaction: model "${key}" would compact at ${blockingAt} tokens, below Pi Durable's ${DEFAULT_BACKGROUND_TOKENS}-token background window; set backgroundAtPercent (0 disables it)`,
		);
	}
	const parts = [`compact at ${compactAtPercent}% (${blockingAt} tokens)`];
	if (backgroundTokens === 0) parts.push("background off");
	else if (backgroundAt !== undefined) parts.push(`background at ${entry.backgroundAtPercent}% (${backgroundAt} tokens)`);
	else parts.push(`background ${DEFAULT_BACKGROUND_TOKENS} tokens below`);
	if (keepRecentTokens !== undefined) parts.push(`keep recent ${entry.keepRecentPercent}% (${keepRecentTokens} tokens)`);
	return {
		policy: {
			reserveTokens,
			...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
			...(backgroundTokens === undefined ? {} : { backgroundTokens }),
		},
		line: `compaction ${key}: ${parts.join(", ")}`,
	};
}

/**
 * Resolve config percentages against each model's contextWindow; `undefined` when nothing is
 * configured. A profile applies to every model in models.json; a `models` entry overrides it
 * field by field, and names a model that is not there an error.
 */
export function resolveCompaction(config: CompactionConfig, models: ModelWindows): ResolvedCompaction | undefined {
	const profile = config.profile === undefined ? undefined : COMPACTION_PROFILES[config.profile];
	const listed = Object.keys(config.models);
	const keys =
		profile === undefined
			? listed
			: [...new Set([...models.getModels().map((model) => `${model.provider}/${model.id}`), ...listed])];
	if (keys.length === 0) return undefined;
	const modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens?: number; backgroundTokens?: number }> = {};
	const log: string[] = [];
	for (const key of keys) {
		const entry: ModelCompactionConfig = { ...profile, ...config.models[key] };
		const resolved = resolveModel(key, entry, models);
		modelOverrides[key] = resolved.policy;
		log.push(resolved.line);
	}
	return { settings: { modelOverrides }, log };
}
