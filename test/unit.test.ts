/**
 * Unit tests for the pure parts: config validation, message splitting, failure classification,
 * and the lock. Run with `npm test`; no model calls, no network, no database.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify, prWatchMessage } from "../src/agents.ts";
import { resolveCompaction } from "../src/compaction.ts";
import { ConfigError, loadConfig, loadDotEnv } from "../src/config.ts";
import { Semaphore } from "../src/concurrency.ts";
import { createModels, limitModels } from "../src/models.ts";
import { formatNotice, splitMessage } from "../src/discord.ts";
import { entryTimestamp, formatAgents, formatAge, formatTokens, rowLabel, truncate, type AgentReport } from "../src/list-agents.ts";
import { renderMonitor } from "../src/monitor.ts";
import { clampWidth, escapeHtml, renderMonitorPage } from "../src/monitor-web.ts";
import { TITLE_MAX, boardItemStatus, checkStateOf, closingIssueUrls, deriveTitle, issueUrl, normalizeTitle, selectBoardItem } from "../src/tools.ts";
import { parseWorktreeList, removeMergedWorktrees } from "../src/worktree.ts";
import { withDefaultTimeout } from "../src/codemode.ts";
import { acquireLock } from "../src/lock.ts";

/** Write a config file to a scratch directory and return its path. */
function configFile(text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = join(dir, "config.yaml");
	writeFileSync(path, text);
	return path;
}

const MINIMAL = `
agents:
  defaults:
    provider: openkodo
    model: deepseek-v4.1-flash-1214
`;

test("config: a minimal file gets the documented defaults", () => {
	const config = loadConfig(configFile(MINIMAL));
	assert.equal(config.agents.supervisor.provider, "openkodo");
	assert.equal(config.agents.project.thinkingLevel, "high");
	assert.equal(config.runtime.modelRetries, 5);
	assert.equal(config.runtime.modelTimeoutMs, 240_000);
	assert.equal(config.runtime.failureBackoffMs, 300_000);
	assert.equal(config.runtime.sweepIntervalMs, 900_000);
	assert.equal(config.runtime.maxConcurrentRequests, 8);
	assert.equal(config.discord.enabled, false);
	assert.equal(config.board.enforce, true);
	assert.deepEqual(config.board.statuses, { inProgress: "In Progress", inReview: "In Review", done: "Done" });
	assert.deepEqual(config.projects, []);
	assert.ok(config.database.endsWith("state.sqlite"));
});

test("config: board enforce and status option names are configurable", () => {
	const config = loadConfig(
		configFile(`${MINIMAL}board:\n  enforce: false\n  statuses:\n    inProgress: Doing\n    done: Shipped\n`),
	);
	assert.equal(config.board.enforce, false);
	assert.deepEqual(config.board.statuses, { inProgress: "Doing", inReview: "In Review", done: "Shipped" });
});

test("config: an unknown board status role is rejected", () => {
	const path = configFile(`${MINIMAL}board:\n  statuses:\n    reviewing: In Review\n`);
	assert.throws(() => loadConfig(path), /board\.statuses\.reviewing/);
});

test("closingIssueUrls: reads GitHub closing keywords in all three reference forms", () => {
	assert.deepEqual(closingIssueUrls("Closes #12.\nFixes owner/other#13\nResolved https://github.com/a/b/issues/14", "owner/repo"), [
		issueUrl("owner/repo", 12),
		issueUrl("owner/other", 13),
		issueUrl("a/b", 14),
	]);
	assert.deepEqual(closingIssueUrls("Closes #12 and closes #12", "owner/repo"), [issueUrl("owner/repo", 12)]);
	assert.deepEqual(closingIssueUrls("mentions #99 without a keyword", "owner/repo"), []);
	assert.deepEqual(closingIssueUrls("Closes #99", undefined), []);
});

test("config: a missing model is an error naming the key", () => {
	const path = configFile("agents:\n  defaults:\n    provider: openkodo\n  supervisor:\n    thinkingLevel: low\n");
	assert.throws(
		() => loadConfig(path),
		(error: unknown) => error instanceof ConfigError && /agents\.defaults\.model/.test(String(error)),
	);
});

test("config: discord needs a token and a supervisor channel", () => {
	const path = configFile(`${MINIMAL}discord:\n  enabled: true\n`);
	assert.throws(() => loadConfig(path), ConfigError);
});

test("config: a project path must exist", () => {
	const path = configFile(`${MINIMAL}projects:\n  - repo: owner/name\n    path: /nonexistent/\n`);
	assert.throws(() => loadConfig(path), /does not exist/);
});

test("config: merge permission defaults to true and can be switched off", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = configFile(
		`${MINIMAL}projects:\n  - repo: a/one\n    path: ${dir}\n  - repo: a/two\n    path: ${dir}\n    merge: false\n`,
	);
	const config = loadConfig(path);
	assert.equal(config.projects.find((project) => project.id === "one")?.merge, true);
	assert.equal(config.projects.find((project) => project.id === "two")?.merge, false);
});

test("config: a non-boolean merge flag is rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = configFile(`${MINIMAL}projects:\n  - repo: a/one\n    path: ${dir}\n    merge: sometimes\n`);
	assert.throws(() => loadConfig(path), /entry\.merge/);
});

test("config: duplicate project ids are rejected", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = configFile(
		`${MINIMAL}projects:\n  - repo: a/one\n    path: ${dir}\n  - repo: a/two\n    path: ${dir}\n    id: one\n`,
	);
	assert.throws(() => loadConfig(path), /duplicate project id/);
});

test("config: per-project enabled and recommendedParallelSubagents default and parse", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = configFile(
		`${MINIMAL}runtime:\n  maxConcurrentRequests: 12\nprojects:\n  - repo: a/one\n    path: ${dir}\n  - repo: a/two\n    path: ${dir}\n    enabled: false\n    recommendedParallelSubagents: 3\n`,
	);
	const config = loadConfig(path);
	assert.equal(config.runtime.maxConcurrentRequests, 12);
	const one = config.projects.find((project) => project.id === "one")!;
	const two = config.projects.find((project) => project.id === "two")!;
	assert.equal(one.enabled, true);
	assert.equal(one.recommendedParallelSubagents, 2);
	assert.equal(two.enabled, false);
	assert.equal(two.recommendedParallelSubagents, 3);
});

test("config: concurrency settings must be positive integers", () => {
	assert.throws(() => loadConfig(configFile(`${MINIMAL}runtime:\n  maxConcurrentRequests: 0\n`)), /maxConcurrentRequests/);
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = configFile(
		`${MINIMAL}projects:\n  - repo: a/one\n    path: ${dir}\n    recommendedParallelSubagents: 0\n`,
	);
	assert.throws(() => loadConfig(path), /recommendedParallelSubagents/);
});

test("concurrency: a semaphore caps holders and hands slots over in order", async () => {
	const gate = new Semaphore(2);
	const first = await gate.acquire();
	const second = await gate.acquire();
	assert.equal(gate.inFlight, 2);
	let thirdGranted = false;
	const thirdPromise = gate.acquire().then((release) => {
		thirdGranted = true;
		return release;
	});
	await Promise.resolve();
	assert.equal(thirdGranted, false);
	assert.equal(gate.waiting, 1);
	first();
	const third = await thirdPromise;
	assert.equal(thirdGranted, true);
	assert.equal(gate.inFlight, 2);
	second();
	third();
	assert.equal(gate.inFlight, 0);
});

test("models: requests over the concurrency cap wait for a slot", async () => {
	const log: string[] = [];
	const models = {
		streamSimple: (label: string) => {
			let resolveResult!: (value: string) => void;
			const result = new Promise<string>((resolve) => {
				resolveResult = resolve;
			});
			return {
				async *[Symbol.asyncIterator]() {
					log.push(`start:${label}`);
					await new Promise((resolve) => setTimeout(resolve, 15));
					log.push(`end:${label}`);
					resolveResult(`done:${label}`);
					yield { type: "done" };
				},
				result: () => result,
			};
		},
	} as unknown as Parameters<typeof limitModels>[0];
	const gate = new Semaphore(2);
	const limited = limitModels(models, gate) as unknown as {
		streamSimple: (label: string) => AsyncIterable<unknown> & { result(): Promise<unknown> };
	};
	const run = async (label: string): Promise<unknown> => {
		const stream = limited.streamSimple(label);
		for await (const _event of stream) {
			// consume
		}
		return stream.result();
	};
	const results = await Promise.all([run("A"), run("B"), run("C")]);
	assert.deepEqual(results, ["done:A", "done:B", "done:C"]);
	assert.equal(gate.inFlight, 0);
	const firstEnd = Math.min(log.indexOf("end:A"), log.indexOf("end:B"));
	assert.ok(log.indexOf("start:C") > firstEnd, `expected C to wait for a slot: ${log.join(", ")}`);
	assert.equal(log.slice(0, firstEnd).filter((entry) => entry.startsWith("start:")).length, 2);
});

test("discord: long text is split on a boundary Discord accepts", () => {
	const text = "line\n".repeat(1200);
	const chunks = splitMessage(text, 2000);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) assert.ok(chunk.length <= 2000);
	assert.equal(chunks.join("\n").replace(/\s+/g, " ").trim(), text.replace(/\s+/g, " ").trim());
});

test("discord: notices carry a Korean title and the project", () => {
	const text = formatNotice({ kind: "pr_merged", project: "demo", detail: "#12 반영" });
	assert.match(text, /PR 머지/);
	assert.match(text, /demo/);
	assert.match(text, /#12 반영/);
});

test("failure classification: auth is not retried, quota is waited out", () => {
	assert.equal(classify("model_error", "401 Unauthorized"), "authentication");
	assert.equal(classify("no_model", "openkodo/missing"), "authentication");
	assert.equal(classify("model_error", "429 too many requests"), "usage");
	assert.equal(classify("model_error", "insufficient quota"), "usage");
	assert.equal(classify("model_error", "connection reset"), "other");
	assert.equal(classify("interrupted", "restart cut the run off"), "other");
});

test("env: the deployment's .env overrides what the launching shell inherited", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	writeFileSync(join(dir, ".env"), "# comment\nRAND_SWARM_TEST_A=from-file\nRAND_SWARM_TEST_B=from-file\n");
	// A Pi agent session exports its own bot token; that must not replace this deployment's.
	process.env.RAND_SWARM_TEST_A = "from-machine";
	delete process.env.RAND_SWARM_TEST_B;
	loadDotEnv(dir);
	assert.equal(process.env.RAND_SWARM_TEST_A, "from-file");
	assert.equal(process.env.RAND_SWARM_TEST_B, "from-file");
	delete process.env.RAND_SWARM_TEST_A;
	delete process.env.RAND_SWARM_TEST_B;
});

test("models: a missing provider key fails at boot and names the variable", async () => {
	const previous = process.env.OPENKODO_API_KEY;
	delete process.env.OPENKODO_API_KEY;
	try {
		const config = loadConfig(configFile(MINIMAL));
		await assert.rejects(() => createModels(config), /OPENKODO_API_KEY/);
	} finally {
		if (previous !== undefined) process.env.OPENKODO_API_KEY = previous;
	}
});

test("agents list: rows carry kind, state, turns, queue and merge permission", () => {
	const project = {
		id: "star",
		name: "star",
		repo: "owner/star",
		path: "/srv/star",
		baseBranch: "main",
		merge: false,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const now = 1_700_000_000_000;
	const report: AgentReport = {
		pid: 123,
		database: "/tmp/state.sqlite",
		finishedSubagents: 4,
		rows: [
			{
				kind: "supervisor",
				label: "supervisor",
				conversationId: 1,
				projectLabel: "supervisor",
				busy: true,
				turns: 3,
				activity: "bash",
				since: now - 14_000,
				queued: 0,
				placed: 0,
			},
			{ kind: "project", label: "star", conversationId: 8, project, projectLabel: "star", busy: false, queued: 2, placed: 0, subagents: 1 },
			{
				kind: "subagent",
				label: "subagent",
				conversationId: 50,
				project,
				projectLabel: "star",
				parentConversationId: 8,
				taskId: 49,
				title: "issue #12",
				busy: true,
				turns: 1,
				activity: "thinking",
				queued: 0,
				placed: 0,
			},
		],
	};
	const text = formatAgents(report, { width: 80, now });
	assert.match(text, /running \(pid 123\)/);
	assert.match(text, /1 supervisor, 1 project\(s\), 1 active subagent\(s\) \(2 busy\), 4 finished/);
	assert.match(text, /supervisor\s+1\s+busy\s+3\s+0\s+14s\s+bash/);
	assert.match(text, /project star\s+8\s+idle\s+-\s+2/);
	assert.match(text, /merge=off/);
	// Subagents show their project and title, `thinking` rather than a model name, and no queue.
	assert.match(text, /star\/issue #12\s+50\s+busy\s+1\s+-\s+-\s+thinking/);
	assert.ok(!text.includes("deepseek"));
	assert.ok(!text.includes("#49"));
	for (const line of text.trimEnd().split("\n")) assert.ok(line.length <= 80, `line too wide (${line.length}): ${line}`);

	// Without a title the row falls back to <project>/sub, and a supervisor-delegated
	// subagent shows `sup` as its project.
	const unnamed: AgentReport = {
		...report,
		rows: [
			{ kind: "subagent", label: "subagent", conversationId: 51, projectLabel: "star", parentConversationId: 8, busy: true, queued: 0, placed: 0 },
			{ kind: "subagent", label: "subagent", conversationId: 52, projectLabel: "sup", parentConversationId: 1, busy: true, queued: 0, placed: 0 },
		],
	};
	assert.equal(rowLabel(unnamed.rows[0]!), "star/sub");
	assert.equal(rowLabel(unnamed.rows[1]!), "sup/sub");
});

test("monitor: the frame shows uptime, totals, activity and fits the screen", () => {
	const now = 1_700_000_000_000;
	const project = {
		id: "star",
		name: "star",
		repo: "owner/star",
		path: "/srv/star",
		baseBranch: "main",
		merge: true,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const report: AgentReport = {
		pid: 123,
		database: "/tmp/state.sqlite",
		finishedSubagents: 12,
		lastSweep: new Date(now - 180_000).toISOString(),
		generating: 1,
		usage: { tokens: 1_500_000, cost: 1.25 },
		rows: [
			{ kind: "supervisor", label: "supervisor", conversationId: 1, projectLabel: "supervisor", busy: true, activity: "delegate×2", since: now - 60_000, queued: 0, placed: 0 },
			{ kind: "project", label: "star", conversationId: 8, project, projectLabel: "star", busy: false, queued: 1, placed: 0, failure: "api_error: boom" },
			{ kind: "subagent", label: "subagent", conversationId: 50, project, projectLabel: "star", parentConversationId: 8, taskId: 49, title: "title edit", busy: true, activity: "bash", queued: 0, placed: 0 },
		],
	};
	const lines = renderMonitor({
		report,
		pid: 123,
		startedAt: now - 90_000,
		now,
		width: 80,
		height: 20,
		maxConcurrent: 8,
		paused: false,
		color: false,
		usage: report.usage,
	});
	const frame = lines.join("\n");
	assert.match(frame, /rand-swarm ● running  up 1m30s  pid 123/);
	assert.match(frame, /agents 3 active \(2 busy\) · 1 sup · 1 proj · 1 sub · 12 done · 1 queued/);
	assert.match(frame, /sweep 3m00s ago · api 1\/8 · total \$1\.25 · 1\.5M tok · fail 1/);
	assert.match(frame, /supervisor\s+1\s+busy\s+-\s+0\s+1m00s\s+delegate×2/);
	assert.match(frame, /star\/title edit\s+50\s+busy/);
	assert.match(frame, /! project star \(conv 8\): last failure: api_error: boom/);
	assert.match(frame, /q quit  p pause  r refresh/);
	assert.ok(lines.length <= 20);
	for (const line of lines) assert.ok(line.length <= 80, `line too wide (${line.length}): ${line}`);

	// A short terminal cuts rows rather than overflowing, and says how many are hidden.
	const short = renderMonitor({
		report,
		pid: undefined,
		now,
		width: 60,
		height: 8,
		maxConcurrent: 8,
		paused: true,
		color: false,
	});
	assert.ok(short.length <= 8);
	assert.match(short.join("\n"), /stopped/);
	assert.match(short.join("\n"), /paused · p resume/);
});

test("monitor: projects disabled in config.yaml are hidden", () => {
	const now = 1_700_000_000_000;
	const enabled = {
		id: "on",
		name: "on",
		repo: "owner/on",
		path: "/srv/on",
		baseBranch: "main",
		merge: true,
		enabled: true,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const disabled = { ...enabled, id: "off", name: "off", repo: "owner/off", path: "/srv/off", enabled: false };
	const report: AgentReport = {
		database: "/tmp/state.sqlite",
		finishedSubagents: 0,
		rows: [
			{ kind: "supervisor", label: "supervisor", conversationId: 1, projectLabel: "supervisor", busy: false, queued: 0, placed: 0 },
			{ kind: "project", label: "on", conversationId: 8, project: enabled, projectLabel: "on", busy: false, queued: 0, placed: 0 },
			{ kind: "project", label: "off", conversationId: 9, project: disabled, projectLabel: "off", busy: false, queued: 0, placed: 0 },
			{ kind: "subagent", label: "subagent", conversationId: 50, project: disabled, projectLabel: "off", parentConversationId: 9, busy: true, queued: 0, placed: 0 },
		],
	};
	const frame = renderMonitor({
		report,
		now,
		width: 80,
		height: 20,
		maxConcurrent: 8,
		paused: false,
		color: false,
	}).join("\n");
	assert.match(frame, /project on\s+8/);
	assert.ok(!frame.includes("project off"));
	assert.ok(!frame.includes("off/"));
	assert.match(frame, /1 proj · 0 sub/);
});

test("monitor web: the page reloads itself and escapes the frame", () => {
	const lines = ["rand-swarm ● running", "<b>star/title</b> & <script>"];
	const html = renderMonitorPage(lines, { width: 80, intervalSeconds: 2 });
	assert.match(html, /<meta http-equiv="refresh" content="2">/);
	assert.match(html, /<pre>rand-swarm ● running\n&lt;b&gt;star\/title&lt;\/b&gt; &amp; &lt;script&gt;<\/pre>/);
	assert.ok(!html.includes("<script>"));
	assert.match(html, /<body data-cols="80">/);
	assert.equal(escapeHtml("a & b"), "a &amp; b");
});

test("monitor web: the width query is 80 when absent or unreadable and clamps to 40..200", () => {
	assert.equal(clampWidth(undefined), 80);
	assert.equal(clampWidth(null), 80);
	assert.equal(clampWidth(""), 80);
	assert.equal(clampWidth("abc"), 80);
	assert.equal(clampWidth("10"), 40);
	assert.equal(clampWidth("999"), 200);
	assert.equal(clampWidth("60"), 60);
	assert.equal(clampWidth("60.4"), 60);
});

test("titles: short English labels, 30 chars max, whitespace cleaned", () => {
	assert.deepEqual(normalizeTitle(undefined), { ok: true });
	assert.deepEqual(normalizeTitle("  issue\n  scan  "), { ok: true, title: "issue scan" });
	assert.deepEqual(normalizeTitle("issue #12"), { ok: true, title: "issue #12" });
	assert.equal(TITLE_MAX, 30);
	assert.ok(normalizeTitle("x".repeat(30)).ok);
	const tooLong = normalizeTitle("x".repeat(31));
	assert.equal(tooLong.ok, false);
	assert.match(tooLong.ok ? "" : tooLong.error, /title too long/);
	const korean = normalizeTitle("이슈 탐색");
	assert.equal(korean.ok, false);
	assert.match(korean.ok ? "" : korean.error, /English/);
	assert.deepEqual(normalizeTitle("   "), { ok: true });
});

test("deriveTitle: fallback titles from a task brief when delegate omitted title", () => {
	assert.equal(deriveTitle("Frontend polish for #12: fix the button"), "issue #12");
	assert.equal(deriveTitle("FIND: scan open issues and report duplicates"), "issue scan");
	assert.equal(deriveTitle("RUNNER: verify the build and tests"), "verify");
	assert.equal(deriveTitle("IMPL: implement the cache layer"), "impl");
	assert.equal(deriveTitle("Refactor login flow carefully with tests"), "impl");
	assert.equal(deriveTitle("Polish the onboarding copy"), "Polish the onboarding copy");
	assert.equal(deriveTitle("Polish the onboarding copy and all the surrounding labels today"), "Polish the onboarding copy and");
	assert.equal(deriveTitle("이슈 #7 를 조사해줘"), "issue #7");
	assert.equal(deriveTitle("한국어만 있는 브리프", 42), "task 42");
	assert.equal(deriveTitle(undefined, 7), "task 7");
	assert.equal(deriveTitle(undefined), "task ?");
	for (const raw of ["", "#123", "x".repeat(80), "이슈"]) {
		const derived = deriveTitle(raw, 1);
		assert.ok(derived.length > 0 && derived.length <= TITLE_MAX, `derived title too long: ${derived}`);
		assert.equal(normalizeTitle(derived).ok, true);
	}
});

test("age: entryTimestamp reads the first message timestamp, idle rows show no age", () => {
	assert.equal(entryTimestamp(undefined), undefined);
	assert.equal(entryTimestamp({ model: [] }), undefined);
	assert.equal(entryTimestamp({ model: [{ role: "system" }, { role: "user", timestamp: 1_700_000_000_000 }] }), 1_700_000_000_000);
	const now = 1_700_000_000_000;
	const report: AgentReport = {
		database: "/tmp/state.sqlite",
		finishedSubagents: 0,
		rows: [
			{ kind: "supervisor", label: "supervisor", conversationId: 1, projectLabel: "supervisor", busy: false, since: now - 500_000, queued: 0, placed: 0 },
			{ kind: "project", label: "star", conversationId: 8, projectLabel: "star", busy: true, since: now - 90_000, queued: 0, placed: 0 },
		],
	};
	const lines = formatAgents(report, { width: 80, now }).split("\n");
	const supervisorRow = lines.find((line) => line.startsWith("supervisor"))!;
	const projectRow = lines.find((line) => line.startsWith("project star"))!;
	assert.match(supervisorRow, /idle\s+-\s+0\s+-\s+-/);
	assert.match(projectRow, /busy\s+-\s+0\s+1m30s/);
});

test("formatting: durations, tokens and truncation stay compact", () => {
	assert.equal(formatAge(12_000), "12s");
	assert.equal(formatAge(134_000), "2m14s");
	assert.equal(formatAge(3_900_000), "1h05m");
	assert.equal(formatAge(183_600_000), "2d3h");
	assert.equal(formatTokens(845_000), "845K");
	assert.equal(formatTokens(12_300_000), "12.3M");
	assert.equal(formatTokens(1_440_000_000), "1.44B");
	assert.equal(truncate("abcdef", 4), "abc…");
	assert.equal(truncate("abc", 4), "abc");
});

test("lock: one holder at a time, and a stale lock is taken over", () => {
	const dir = mkdtempSync(join(tmpdir(), "rand-swarm-test-"));
	const path = join(dir, "swarm.lock");

	const first = acquireLock(path);
	assert.throws(() => acquireLock(path), /already|another rand-swarm is running/);
	first.release();
	assert.ok(acquireLock(path));

	// A lock naming a pid that is gone must not block the next start.
	writeFileSync(path, "999999999");
	const taken = acquireLock(path);
	taken.release();
});

test("config: compaction models are parsed, and absent compaction is empty", () => {
	const config = loadConfig(configFile(MINIMAL));
	assert.deepEqual(config.compaction, { models: {} });

	const set = loadConfig(
		configFile(
			`${MINIMAL}compaction:\n  profile: balanced\n  models:\n    openkodo/muse-ember-1.1:\n      compactAtPercent: 85\n      backgroundAtPercent: 80\n      keepRecentPercent: 5\n`,
		),
	);
	assert.equal(set.compaction.profile, "balanced");
	assert.deepEqual(set.compaction.models["openkodo/muse-ember-1.1"], {
		compactAtPercent: 85,
		backgroundAtPercent: 80,
		keepRecentPercent: 5,
	});
});

test("config: compaction percentages are validated", () => {
	const bad: [string, RegExp][] = [
		["compactAtPercent: 0", /compactAtPercent/],
		["compactAtPercent: 101", /compactAtPercent/],
		["backgroundAtPercent: -1", /backgroundAtPercent/],
		["keepRecentPercent: 101", /keepRecentPercent/],
		["compactAtPercent: high", /compactAtPercent/],
		["reserveTokens: 100", /reserveTokens/],
	];
	for (const [body, pattern] of bad) {
		const path = configFile(`${MINIMAL}compaction:\n  models:\n    openkodo/muse-ember-1.1:\n      ${body}\n`);
		assert.throws(() => loadConfig(path), (error: unknown) => error instanceof ConfigError && pattern.test(String(error)));
	}
	assert.throws(
		() => loadConfig(configFile(`${MINIMAL}compaction:\n  models:\n    muse-ember-1.1:\n      compactAtPercent: 80\n`)),
		/provider\/modelId/,
	);
	assert.throws(() => loadConfig(configFile(`${MINIMAL}compaction:\n  default:\n    compactAtPercent: 80\n`)), /compaction\.default/);
	assert.throws(() => loadConfig(configFile(`${MINIMAL}compaction:\n  profile: turbo\n`)), /compaction\.profile/);
});

test("compaction: the balanced preset matches the recommended table on a 1Mi window", () => {
	const models = fakeModels({ "openkodo/muse-ember-1.1": 1_048_576 });
	const balanced = resolveCompaction({ profile: "balanced", models: {} }, models);
	assert.deepEqual(balanced?.settings.modelOverrides, {
		"openkodo/muse-ember-1.1": { reserveTokens: 655_360, keepRecentTokens: 65_536, backgroundTokens: 65_536 },
	});
	const cost = resolveCompaction({ profile: "cost", models: {} }, models);
	assert.deepEqual(cost?.settings.modelOverrides, {
		"openkodo/muse-ember-1.1": { reserveTokens: 786_432, keepRecentTokens: 32_768, backgroundTokens: 32_768 },
	});
	const long = resolveCompaction({ profile: "long", models: {} }, models);
	assert.deepEqual(long?.settings.modelOverrides, {
		"openkodo/muse-ember-1.1": { reserveTokens: 524_288, keepRecentTokens: 131_072, backgroundTokens: 65_536 },
	});
	assert.match(balanced?.log[0] ?? "", /compact at 37\.5% \(393216 tokens\), background at 31\.25% \(327680 tokens\), keep recent 6\.25% \(65536 tokens\)/);
});

test("compaction: percentages become per-model token overrides, and entries beat the profile", () => {
	const models = fakeModels({ "openkodo/muse-ember-1.1": 1_000_000, "openkodo/other": 1_000_000 });
	const resolved = resolveCompaction(
		{
			profile: "balanced",
			models: { "openkodo/muse-ember-1.1": { compactAtPercent: 80, backgroundAtPercent: 75 } },
		},
		models,
	);
	assert.deepEqual(resolved?.settings.modelOverrides, {
		"openkodo/muse-ember-1.1": { reserveTokens: 200_000, keepRecentTokens: 62_500, backgroundTokens: 50_000 },
		"openkodo/other": { reserveTokens: 625_000, keepRecentTokens: 62_500, backgroundTokens: 62_500 },
	});
	assert.equal(resolveCompaction({ models: {} }, models), undefined);
});

test("compaction: backgroundAtPercent 0 disables background; absent keeps the default window", () => {
	const models = fakeModels({ "openkodo/x": 1_000_000 });
	const off = resolveCompaction({ models: { "openkodo/x": { compactAtPercent: 80, backgroundAtPercent: 0 } } }, models);
	assert.deepEqual(off?.settings.modelOverrides, { "openkodo/x": { reserveTokens: 200_000, backgroundTokens: 0 } });
	const dflt = resolveCompaction({ models: { "openkodo/x": { compactAtPercent: 80 } } }, models);
	assert.deepEqual(dflt?.settings.modelOverrides, { "openkodo/x": { reserveTokens: 200_000 } });
});

test("compaction: unknown model, missing window, tiny windows, and bad ordering fail", () => {
	const models = {
		getModel: (provider: string, id: string) => {
			if (provider === "openkodo" && id === "nowindow") return {};
			if (provider === "openkodo" && id === "tiny") return { contextWindow: 20_000 };
			return undefined;
		},
		getModels: () => [],
	};
	assert.throws(() => resolveCompaction({ models: { "openkodo/missing": { compactAtPercent: 80 } } }, models), /not in models\.json/);
	assert.throws(() => resolveCompaction({ models: { "openkodo/nowindow": { compactAtPercent: 80 } } }, models), /contextWindow/);
	assert.throws(() => resolveCompaction({ models: { "openkodo/tiny": { compactAtPercent: 80 } } }, models), /recent tokens/);
	assert.throws(
		() => resolveCompaction({ models: { "openkodo/x": { backgroundAtPercent: 30 } } }, fakeModels({ "openkodo/x": 1_000_000 })),
		/no compactAtPercent/,
	);
	assert.throws(
		() =>
			resolveCompaction(
				{ models: { "openkodo/x": { compactAtPercent: 50, backgroundAtPercent: 60 } } },
				fakeModels({ "openkodo/x": 1_000_000 }),
			),
		/below compactAtPercent/,
	);
	assert.throws(
		() =>
			resolveCompaction(
				{ models: { "openkodo/x": { compactAtPercent: 50, keepRecentPercent: 60 } } },
				fakeModels({ "openkodo/x": 1_000_000 }),
			),
		/keepRecentPercent below compactAtPercent/,
	);
});

/** A fake `Models` whose catalog is the given `provider/modelId` windows. */
function fakeModels(windows: Record<string, number>) {
	const entries = Object.entries(windows).map(([key, contextWindow]) => {
		const slash = key.indexOf("/");
		return { provider: key.slice(0, slash), id: key.slice(slash + 1), contextWindow };
	});
	return {
		getModel: (provider: string, id: string) => entries.find((model) => model.provider === provider && model.id === id),
		getModels: () => entries,
	};
}

test("board items: Status is read from gh's top-level status or fieldValues", () => {
	assert.equal(boardItemStatus({ status: "In Progress" }), "In Progress");
	assert.equal(boardItemStatus({ status: { name: "Done" } }), "Done");
	assert.equal(
		boardItemStatus({ fieldValues: [{ field: { name: "Status" }, name: "In Review" }] }),
		"In Review",
	);
	assert.equal(
		boardItemStatus({ fieldValues: [{ field: { name: "Status" }, value: { name: "Todo" } }] }),
		"Todo",
	);
	assert.equal(boardItemStatus({ fieldValues: [{ field: { name: "Priority" }, name: "High" }] }), undefined);
	assert.equal(boardItemStatus({}), undefined);
});

test("codemode: a script without timeout_ms gets the default deadline", () => {
	const plain = "text(await tools.github({ action: \"issue_list\" }));";
	assert.equal(
		withDefaultTimeout(plain, 600_000),
		`// @options: {"timeout_ms": 600000}\n${plain}`,
	);
	assert.equal(withDefaultTimeout(plain), `// @options: {"timeout_ms": 600000}\n${plain}`);
	const explicit = `// @options: {"timeout_ms": 1800000}\n${plain}`;
	assert.equal(withDefaultTimeout(explicit), explicit);
	const merged = withDefaultTimeout(`// @options: {"max_output_tokens": 500}\n${plain}`, 1234);
	assert.equal(merged, `// @options: {"max_output_tokens":500,"timeout_ms":1234}\n${plain}`);
	const malformed = `// @options: {oops}\n${plain}`;
	assert.equal(withDefaultTimeout(malformed), malformed);
});

test("pr watch: a check rollup reduces to green, red, pending, or none", () => {
	assert.equal(checkStateOf(undefined), "none");
	assert.equal(checkStateOf([]), "none");
	assert.equal(checkStateOf([{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }]), "green");
	assert.equal(checkStateOf([{ status: "COMPLETED", conclusion: "SKIPPED" }, { state: "NEUTRAL" }]), "green");
	assert.equal(checkStateOf([{ status: "IN_PROGRESS", conclusion: null }]), "pending");
	assert.equal(checkStateOf([{ state: "PENDING" }]), "pending");
	assert.equal(checkStateOf([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "QUEUED" }]), "pending");
	assert.equal(checkStateOf([{ status: "COMPLETED", conclusion: "FAILURE" }]), "red");
	assert.equal(checkStateOf([{ state: "ERROR" }]), "red");
	assert.equal(checkStateOf([{ status: "COMPLETED", conclusion: "FAILURE" }, { status: "IN_PROGRESS" }]), "red");
	// An unknown shape is never called green.
	assert.equal(checkStateOf([{ something: "else" }]), "pending");
});

test("pr watch: the message names the pull request, the commit, and the merge permission", () => {
	const project = {
		id: "app",
		name: "app",
		repo: "owner/app",
		path: "/src/app",
		baseBranch: "main",
		merge: true,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const pr = {
		number: 12,
		title: "Fix the thing",
		url: "https://github.com/owner/app/pull/12",
		headRefName: "fix-thing",
		headRefOid: "abcdef1234567890",
		isDraft: false,
		checks: "green" as const,
	};
	const green = prWatchMessage(project, pr);
	assert.match(green, /PR #12 "Fix the thing" \(커밋 abcdef1\)/);
	assert.match(green, /머지/);
	const noMerge = prWatchMessage({ ...project, merge: false }, pr);
	assert.match(noMerge, /머지하지 마라/);
	assert.doesNotMatch(noMerge, /머지하고/);
	const red = prWatchMessage(project, { ...pr, checks: "red" });
	assert.match(red, /빨간색/);
	assert.match(red, /delegate/);
	const none = prWatchMessage(project, { ...pr, checks: "none" });
	assert.match(none, /CI 검사가 없다/);
});

test("worktrees: porcelain output is parsed into path and branch", () => {
	const listing = [
		"worktree /src/app",
		"HEAD 1111111",
		"branch refs/heads/main",
		"",
		"worktree /src/app-worktrees/feat-x",
		"HEAD 2222222",
		"branch refs/heads/feat-x",
		"",
		"worktree /src/app-worktrees/detached",
		"HEAD 3333333",
		"detached",
		"",
	].join("\n");
	assert.deepEqual(parseWorktreeList(listing), [
		{ path: "/src/app", branch: "main" },
		{ path: "/src/app-worktrees/feat-x", branch: "feat-x" },
		{ path: "/src/app-worktrees/detached" },
	]);
	assert.deepEqual(parseWorktreeList(""), []);
});

test("worktrees: only clean worktrees of merged branches are removed", async () => {
	const listing = [
		"worktree /src/app",
		"HEAD 1111111",
		"branch refs/heads/main",
		"",
		"worktree /src/app-worktrees/feat-x",
		"HEAD 2222222",
		"branch refs/heads/feat-x",
		"",
		"worktree /src/app-worktrees/dirty",
		"HEAD 3333333",
		"branch refs/heads/dirty",
		"",
		"worktree /src/app-worktrees/unmerged",
		"HEAD 4444444",
		"branch refs/heads/unmerged",
		"",
	].join("\n");
	const calls: string[] = [];
	const run = async (_command: string, args: readonly string[], options: { cwd?: string } = {}): Promise<string> => {
		calls.push(`${args.join(" ")} @${options.cwd ?? ""}`);
		if (args[0] === "worktree" && args[1] === "list") return listing;
		if (args[0] === "status") return options.cwd?.endsWith("/dirty") ? " M file.ts\n" : "";
		return "";
	};
	const logs: string[] = [];
	const removed = await removeMergedWorktrees("/src/app", new Set(["main", "feat-x", "dirty"]), run, (line) => logs.push(line));
	assert.deepEqual(removed, ["/src/app-worktrees/feat-x"]);
	assert.ok(!calls.some((call) => call.includes("worktree remove /src/app ")), "the main checkout is never removed");
	assert.ok(!calls.some((call) => call.includes("worktree remove /src/app-worktrees/dirty")), "a dirty worktree is kept");
	assert.ok(calls.some((call) => call.includes("worktree prune")));
	assert.ok(logs.some((line) => line.includes("uncommitted changes")));
	// Nothing to do when no pull request has been merged.
	calls.length = 0;
	assert.deepEqual(await removeMergedWorktrees("/src/app", new Set(), run, () => undefined), []);
	assert.deepEqual(calls, []);
});

test("board items: the URL query picks the item of the right project", () => {
	const response = {
		data: {
			resource: {
				projectItems: {
					nodes: [
						{ id: "other", project: { id: "P_other" }, fieldValueByName: { name: "Todo" } },
						{ id: "mine", project: { id: "P_mine" }, fieldValueByName: { name: "In Review" } },
					],
				},
			},
		},
	};
	assert.deepEqual(selectBoardItem(response, "P_mine"), { id: "mine", status: "In Review" });
	assert.equal(selectBoardItem(response, "P_missing"), undefined);
	assert.equal(selectBoardItem({}, "P_mine"), undefined);
});

test("monitor: enabled provider quota shows only percentages and turns red at 98% used", () => {
	const report: AgentReport = { database: "/tmp/state.sqlite", rows: [], finishedSubagents: 0 };
	const base = {
		report,
		now: 1_700_000_000_000,
		width: 80,
		height: 20,
		maxConcurrent: 5,
		paused: false,
	};
	const providers = [
		{ provider: "routerplus", windows: [{ id: "pass", usedPercent: 98, remainingPercent: 2 }], checkedAt: 1 },
		{ provider: "opencode-go", windows: [{ id: "monthly", usedPercent: 50, remainingPercent: 50 }], checkedAt: 1 },
	];
	const plain = renderMonitor({ ...base, color: false, providers }).join("\n");
	assert.match(plain, /quota routerplus monthly 2% · opencode-go monthly 50%/);
	const colored = renderMonitor({ ...base, color: true, providers }).join("\n");
	assert.match(colored, /\x1b\[31m monthly 2%\x1b\[0m/);
	assert.ok(!colored.includes("\x1b[31m monthly 50%"));
});
