/**
 * Unit tests for provider routing: config parsing, quota adapters, weighted selection,
 * per-provider concurrency caps, and failover before a response starts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, totalModelConcurrency } from "../src/config.ts";
import { createModels, routeModels } from "../src/models.ts";
import {
	QuotaManager,
	computeExhaustedUntil,
	parseOpencodeGoUsage,
	parseOpenkodoUsage,
	parseRouterplusUsage,
	quotaDatabasePath,
	readQuotaStates,
	type QuotaProbeSpec,
} from "../src/quota.ts";
import { Router, type ResolvedCandidate } from "../src/routing.ts";

function configFile(text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = join(dir, "config.yaml");
	writeFileSync(path, text);
	return path;
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
}

const BASE_CONFIG = `
agents:
  defaults:
    provider: openkodo
    model: deepseek-v4.1-flash-1214
`;

const FUTURE = new Date(Date.now() + 6 * 3_600_000).toISOString();

test("config: provider caps, quota probes, and routing candidates parse", () => {
	const config = loadConfig(
		configFile(
			`${BASE_CONFIG}
providers:
  routerplus:
    maxConcurrent: 3
    quota:
      kind: routerplus-pass
      url: https://api.routerplus.com/v1/usage/t3code
      windows: [pass]
  openkodo:
    maxConcurrent: 2
    quota:
      kind: opencode-go
      url: https://opencode.ai/inference/go/v1/usage
routing:
  candidates:
    - { provider: routerplus, model: deepseek/deepseek-v4.1-flash-1214, thinkingLevel: high, weight: 3 }
    - { provider: openkodo, model: deepseek-v4.1-flash-1214, thinkingLevel: low, weight: 1 }
`,
		),
	);
	assert.equal(config.providers.routerplus?.maxConcurrent, 3);
	assert.equal(config.providers.openkodo?.maxConcurrent, 2);
	const quota = config.providers.routerplus?.quota;
	assert.ok(quota && quota.kind === "routerplus-pass");
	assert.deepEqual(quota.windows, ["pass"]);
	assert.equal(quota.reservePercent, 0);
	assert.equal(config.routing.candidates.length, 2);
	assert.equal(config.routing.candidates[0]?.weight, 3);
	assert.equal(config.routing.candidates[1]?.thinkingLevel, "low");
});

test("config: invalid routing weight and quota kind are rejected", () => {
	assert.throws(
		() =>
			loadConfig(
				configFile(
					`${BASE_CONFIG}routing:\n  candidates:\n    - { provider: openkodo, model: deepseek-v4.1-flash-1214, weight: 0 }\n`,
				),
			),
		/routing\.candidates\[0\]\.weight/,
	);
	assert.throws(
		() =>
			loadConfig(
				configFile(
					`${BASE_CONFIG}providers:\n  openkodo:\n    quota:\n      kind: unknown\n      url: https://example.com\n`,
				),
			),
		/quota\.kind/,
	);
});

test("quota: OpenCode Go usage becomes remaining percentages", () => {
	const windows = parseOpencodeGoUsage({
		usage: {
			rolling: { status: "ok", percent: 25, resetsAt: "2027-01-02T15:00:00Z" },
			weekly: { status: "ok", percent: 40, resetsAt: "2027-01-04T00:00:00Z" },
			monthly: { status: "ok", percent: 15, resetsAt: "2027-02-01T00:00:00Z" },
		},
	});
	assert.equal(windows.length, 3);
	const rolling = windows.find((window) => window.id === "rolling");
	assert.equal(rolling?.remainingPercent, 75);
	assert.equal(rolling?.resetsAt, "2027-01-02T15:00:00Z");
	assert.deepEqual(
		parseOpencodeGoUsage({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 } } }, ["weekly"]).map((w) => w.id),
		["weekly"],
	);
});

test("quota: OpenKodo plugin usage becomes remaining percentages", () => {
	const windows = parseOpenkodoUsage({
		api_version: 1,
		plan: "Pro",
		plan_code: "pro",
		plan_used_pct: 19.3,
		window_5h_used_pct: 94.4,
		window_7d_used_pct: 38.6,
		resets_5h_at: "2027-01-02T16:00:00Z",
		resets_7d_at: "2027-01-07T10:00:00Z",
		period_end: "2027-02-01T10:00:00Z",
	});
	assert.deepEqual(windows.map((w) => w.id), ["window_5h", "window_7d", "monthly"]);
	const byId = Object.fromEntries(windows.map((w) => [w.id, w]));
	assert.ok(Math.abs(byId.window_5h!.remainingPercent - 5.6) < 1e-9);
	assert.ok(Math.abs(byId.window_7d!.remainingPercent - 61.4) < 1e-9);
	assert.ok(Math.abs(byId.monthly!.remainingPercent - 80.7) < 1e-9);
	assert.equal(byId.window_5h!.resetsAt, "2027-01-02T16:00:00Z");
	assert.equal(byId.monthly!.resetsAt, "2027-02-01T10:00:00Z");
	assert.deepEqual(parseOpenkodoUsage({ plan_used_pct: 10, window_7d_used_pct: 20 }, ["window_7d"]).map((w) => w.id), ["window_7d"]);
});

test("quota: RouterPlus Pass windows parse and can be filtered to the pass window", () => {
	const body = {
		version: 1,
		accounts: [
			{
				id: "routerplus",
				label: "RouterPlus",
				windows: [
					{ id: "pass", kind: "other", label: "Pass, $100 left", usedPercent: 20, resetsAt: "2027-02-01T00:00:00Z" },
					{ id: "credit", usedPercent: 5 },
				],
			},
		],
	};
	const all = parseRouterplusUsage(body);
	assert.equal(all.length, 2);
	assert.equal(all.find((w) => w.id === "pass")?.remainingPercent, 80);
	const passOnly = parseRouterplusUsage(body, ["pass"]);
	assert.deepEqual(passOnly.map((w) => w.id), ["pass"]);
});

test("quota: exhaustion waits for the latest reset among exhausted windows", () => {
	const now = Date.parse("2027-01-02T10:00:00Z");
	const windows = [
		{ id: "rolling", usedPercent: 100, remainingPercent: 0, resetsAt: "2027-01-02T15:00:00Z" },
		{ id: "weekly", usedPercent: 60, remainingPercent: 40, resetsAt: "2027-01-04T00:00:00Z" },
	];
	assert.equal(computeExhaustedUntil(windows, 0, now, 60_000), Date.parse("2027-01-02T15:00:00Z"));
	assert.equal(computeExhaustedUntil(windows, 5, now, 60_000), Date.parse("2027-01-02T15:00:00Z"));
	const roomy = [{ id: "weekly", usedPercent: 40, remainingPercent: 60 }];
	assert.equal(computeExhaustedUntil(roomy, 0, now, 60_000), undefined);
	assert.equal(computeExhaustedUntil([{ id: "w", usedPercent: 100, remainingPercent: 0 }], 0, now, 60_000), now + 60_000);
});

function candidate(provider: string, model: string, weight: number, thinkingLevel: "low" | "high" = "high"): ResolvedCandidate {
	return {
		provider,
		model,
		thinkingLevel,
		weight,
		key: `${provider}/${model}/${thinkingLevel}`,
		catalogModel: { provider, id: model },
	};
}

function emptyQuota(): QuotaManager {
	return new QuotaManager({
		specs: [],
		storePath: join(tempDir(), "quota.sqlite"),
		pollIntervalMs: 60_000,
		cacheTtlMs: 30_000,
		fallbackCooldownMs: 60_000,
	});
}

function makeRouter(
	candidates: ResolvedCandidate[],
	options: { quota?: QuotaManager; globalLimit?: number; providerLimits?: Record<string, number> } = {},
): Router {
	const quota = options.quota ?? emptyQuota();
	return new Router({
		candidates,
		config: {
			candidates: candidates.map(({ provider, model, thinkingLevel, weight }) => ({ provider, model, thinkingLevel, weight })),
			quotaPollIntervalMs: 60_000,
			quotaCacheTtlMs: 30_000,
			errorCooldownMs: 30_000,
			quotaErrorCooldownMs: 60_000,
		},
		quota,
		globalLimit: options.globalLimit ?? 8,
		providerLimits: new Map(Object.entries(options.providerLimits ?? {})),
	});
}

test("routing: smooth weighted round-robin matches configured shares", async () => {
	const router = makeRouter([candidate("p1", "a", 3), candidate("p2", "b", 1)]);
	const picks: string[] = [];
	for (let index = 0; index < 8; index += 1) picks.push((await router.pick())!.provider);
	assert.equal(picks.filter((provider) => provider === "p1").length, 6);
	assert.equal(picks.filter((provider) => provider === "p2").length, 2);
	assert.deepEqual(picks.slice(0, 4), ["p1", "p1", "p2", "p1"]);
});

test("routing: per-provider semaphores cap each provider independently", async () => {
	const router = makeRouter([candidate("p1", "a", 1), candidate("p2", "b", 1)], {
		globalLimit: 5,
		providerLimits: { p1: 1, p2: 1 },
	});
	const [first, second] = router.candidates;
	const releaseFirst = await router.acquire(first!);
	let secondGranted = false;
	const secondPromise = router.acquire(first!).then((release) => {
		secondGranted = true;
		return release;
	});
	await Promise.resolve();
	assert.equal(secondGranted, false);
	assert.equal(router.concurrency("p1").waiting, 1);
	// The other provider is not blocked by p1's queue.
	const releaseOther = await router.acquire(second!);
	releaseOther();
	releaseFirst();
	const releaseSecond = await secondPromise;
	assert.equal(secondGranted, true);
	releaseSecond();
	assert.equal(router.concurrency("p1").inFlight, 0);
});

function fakeStream(events: unknown[], result: unknown): {
	[Symbol.asyncIterator](): AsyncIterator<unknown>;
	result(): Promise<unknown>;
} {
	return {
		async *[Symbol.asyncIterator]() {
			for (const event of events) yield event;
		},
		async result() {
			return result;
		},
	};
}

test("routing: an exhausted provider is skipped and the other takes its share", async () => {
	const dir = tempDir();
	const fetchImpl = (async (url: string | URL) => {
		if (String(url).includes("opencode")) {
			return {
				ok: true,
				status: 200,
				json: async () => ({
					usage: {
						rolling: { status: "ok", percent: 100, resetsAt: FUTURE },
						weekly: { percent: 10 },
						monthly: { percent: 10 },
					},
				}),
			} as unknown as Response;
		}
		return {
			ok: true,
			status: 200,
			json: async () => ({
				accounts: [{ id: "routerplus", windows: [{ id: "pass", usedPercent: 20, resetsAt: FUTURE }] }],
			}),
		} as unknown as Response;
	}) as typeof fetch;
	const specs: QuotaProbeSpec[] = [
		{
			provider: "routerplus",
			config: { kind: "routerplus-pass", url: "https://api.routerplus.com/v1/usage/t3code", windows: ["pass"], reservePercent: 0, timeoutMs: 5000 },
			apiKey: "test-key",
		},
		{
			provider: "opencode",
			config: { kind: "opencode-go", url: "https://opencode.ai/inference/go/v1/usage", reservePercent: 0, timeoutMs: 5000 },
			apiKey: "test-key",
		},
	];
	const quota = new QuotaManager({ specs, storePath: quotaDatabasePath(dir), pollIntervalMs: 60_000, cacheTtlMs: 30_000, fallbackCooldownMs: 60_000, fetchImpl });
	await quota.refreshAll();
	assert.equal(quota.state("opencode")?.exhaustedUntil, Date.parse(FUTURE));
	const router = makeRouter([candidate("routerplus", "a", 1), candidate("opencode", "b", 1)], { quota });
	for (let index = 0; index < 6; index += 1) {
		assert.equal((await router.pick())!.provider, "routerplus");
	}
	// Persisted snapshots survive a restart and can be read by the monitor process.
	assert.equal(quota.state("routerplus")?.windows[0]?.remainingPercent, 80);
	const persisted = readQuotaStates(quotaDatabasePath(dir));
	assert.deepEqual(persisted.map((state) => state.provider), ["opencode", "routerplus"]);
	quota.close();
});

test("routing: stream fails over to the next candidate before content and rewrites thinkingLevel", async () => {
	const calls: string[] = [];
	const target = {
		streamSimple: (model: { provider: string }, _context: unknown, options: { reasoning?: string }) => {
			calls.push(`${model.provider}:${options?.reasoning}`);
			if (model.provider === "p1") {
				return fakeStream(
					[
						{ type: "start", partial: { provider: "p1" } },
						{ type: "error", reason: "error", error: { role: "assistant", provider: "p1", model: "a", stopReason: "error", errorMessage: "429 rate limit exceeded" } },
					],
					{ provider: "p1", stopReason: "error", errorMessage: "429 rate limit exceeded" },
				);
			}
			const message = { role: "assistant", provider: "p2", model: "b", stopReason: "stop", content: [{ type: "text", text: "hi" }] };
			return fakeStream(
				[
					{ type: "start", partial: { provider: "p2" } },
					{ type: "text_delta", contentIndex: 0, delta: "hi", partial: message },
					{ type: "done", reason: "stop", message },
				],
				message,
			);
		},
	} as unknown as Parameters<typeof routeModels>[0];
	const router = makeRouter([candidate("p1", "a", 1, "high"), candidate("p2", "b", 1, "low")]);
	const routed = routeModels(target, router);
	const stream = routed.streamSimple({ provider: "whatever", id: "base" } as never, { messages: [] } as never, { reasoning: "max" });
	const events: any[] = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	assert.equal((result as any).provider, "p2");
	assert.deepEqual(calls, ["p1:high", "p2:low"]);
	assert.ok(events.some((event) => event.type === "text_delta"));
	assert.ok(!events.some((event) => event.type === "error"));
	// p1 is cooling down, so the next pick goes straight to p2.
	assert.equal((await router.pick())!.provider, "p2");
});

test("routing: a fatal request error is returned without failover", async () => {
	const calls: string[] = [];
	const target = {
		streamSimple: (model: { provider: string }) => {
			calls.push(model.provider);
			const error = { role: "assistant", provider: "p1", model: "a", stopReason: "error", errorMessage: "400 invalid request" };
			return fakeStream(
				[
					{ type: "start", partial: { provider: "p1" } },
					{ type: "error", reason: "error", error },
				],
				error,
			);
		},
	} as unknown as Parameters<typeof routeModels>[0];
	const router = makeRouter([candidate("p1", "a", 1), candidate("p2", "b", 1)]);
	const stream = routeModels(target, router).streamSimple({ provider: "x", id: "y" } as never, { messages: [] } as never, {});
	const events: any[] = [];
	for await (const event of stream) events.push(event);
	assert.deepEqual(calls, ["p1"]);
	assert.equal(events.at(-1)?.type, "error");
	assert.equal((await stream.result() as any).errorMessage, "400 invalid request");
});

test("config: provider enabled defaults to true and accepts false", () => {
	const config = loadConfig(
		configFile(
			`${BASE_CONFIG}providers:\n  openkodo:\n    enabled: false\n  routerplus:\n    maxConcurrent: 2\n`,
		),
	);
	assert.equal(config.providers.openkodo?.enabled, false);
	assert.equal(config.providers.routerplus?.enabled, true);
});

function miniModelsFile(dir: string): string {
	const path = join(dir, "models.json");
	writeFileSync(
		path,
		JSON.stringify({
			providers: {
				a: {
					name: "a",
					baseUrl: "https://example.com/v1",
					apiKey: "$RAND_SWARM_TEST_A_KEY",
					api: "openai-completions",
					models: [{ id: "ma", reasoning: true, contextWindow: 1000, maxTokens: 100 }],
				},
				b: {
					name: "b",
					baseUrl: "https://example.com/v1",
					apiKey: "$RAND_SWARM_TEST_B_KEY",
					api: "openai-completions",
					models: [{ id: "mb", reasoning: true, contextWindow: 1000, maxTokens: 100 }],
				},
			},
		}),
	);
	return path;
}

test("routing: a disabled provider is dropped from candidates and quota probes", async () => {
	const dir = tempDir();
	const modelsPath = miniModelsFile(dir);
	const previous = process.env.RAND_SWARM_TEST_A_KEY;
	process.env.RAND_SWARM_TEST_A_KEY = "test-key";
	delete process.env.RAND_SWARM_TEST_B_KEY;
	try {
		const config = loadConfig(
			configFile(
				`dataDir: ${dir}\nmodels: ${modelsPath}\n` +
					`agents:\n  defaults: { provider: a, model: ma }\n` +
					`providers:\n  a:\n    maxConcurrent: 2\n  b:\n    enabled: false\n    quota:\n      kind: opencode-go\n      url: https://example.com/usage\n` +
					`routing:\n  candidates:\n    - { provider: a, model: ma, thinkingLevel: high }\n    - { provider: b, model: mb, thinkingLevel: high }\n`,
			),
		);
		const bundle = await createModels(config);
		assert.deepEqual(bundle.router?.candidates.map((candidate) => candidate.provider), ["a"]);
		bundle.router?.close();
	} finally {
		if (previous === undefined) delete process.env.RAND_SWARM_TEST_A_KEY;
		else process.env.RAND_SWARM_TEST_A_KEY = previous;
	}
});

test("routing: total concurrency is the sum of enabled provider caps, not the runtime default", async () => {
	const dir = tempDir();
	const modelsPath = miniModelsFile(dir);
	const previousA = process.env.RAND_SWARM_TEST_A_KEY;
	const previousB = process.env.RAND_SWARM_TEST_B_KEY;
	process.env.RAND_SWARM_TEST_A_KEY = "test-key";
	process.env.RAND_SWARM_TEST_B_KEY = "test-key";
	try {
		const config = loadConfig(
			configFile(
				`dataDir: ${dir}\nmodels: ${modelsPath}\n` +
					`runtime:\n  maxConcurrentRequests: 3\n` +
					`agents:\n  defaults: { provider: a, model: ma }\n` +
					`providers:\n  a:\n    maxConcurrent: 5\n  b:\n    maxConcurrent: 10\n` +
					`routing:\n  candidates:\n    - { provider: a, model: ma }\n    - { provider: b, model: mb }\n`,
			),
		);
		assert.equal(totalModelConcurrency(config), 15);
		const bundle = await createModels(config);
		assert.equal(bundle.router?.globalLimit, 15);
		bundle.router?.close();
	} finally {
		if (previousA === undefined) delete process.env.RAND_SWARM_TEST_A_KEY;
		else process.env.RAND_SWARM_TEST_A_KEY = previousA;
		if (previousB === undefined) delete process.env.RAND_SWARM_TEST_B_KEY;
		else process.env.RAND_SWARM_TEST_B_KEY = previousB;
	}
});

test("routing: every candidate disabled fails at boot; routing off rejects a disabled agent provider", async () => {
	const dir = tempDir();
	const modelsPath = miniModelsFile(dir);
	const allDisabled = loadConfig(
		configFile(
			`dataDir: ${dir}\nmodels: ${modelsPath}\n` +
				`agents:\n  defaults: { provider: a, model: ma }\n` +
				`providers:\n  a: { enabled: false }\n  b: { enabled: false }\n` +
				`routing:\n  candidates:\n    - { provider: a, model: ma, thinkingLevel: high }\n    - { provider: b, model: mb, thinkingLevel: high }\n`,
		),
	);
	await assert.rejects(() => createModels(allDisabled), /every routing candidate belongs to a disabled provider/);
	const routingOff = loadConfig(
		configFile(
			`dataDir: ${dir}\nmodels: ${modelsPath}\n` +
				`agents:\n  defaults: { provider: a, model: ma }\n` +
				`providers:\n  a: { enabled: false }\n`,
		),
	);
	await assert.rejects(() => createModels(routingOff), /agents\.supervisor uses provider "a", which is disabled/);
});
