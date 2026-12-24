/**
 * Unit tests for the pure parts: config validation, message splitting, failure classification,
 * and the lock. Run with `npm test`; no model calls, no network, no database.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify } from "../src/agents.ts";
import { ConfigError, loadConfig, loadDotEnv } from "../src/config.ts";
import { createModels } from "../src/models.ts";
import { formatNotice, splitMessage } from "../src/discord.ts";
import { formatAgents, type AgentReport } from "../src/list-agents.ts";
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
	assert.equal(config.discord.enabled, false);
	assert.deepEqual(config.projects, []);
	assert.ok(config.database.endsWith("state.sqlite"));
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
	const report: AgentReport = {
		pid: 123,
		database: "/tmp/state.sqlite",
		finishedSubagents: 4,
		rows: [
			{ kind: "supervisor", label: "supervisor", conversationId: 1, busy: true, turns: 3, queued: 0, placed: 0 },
			{ kind: "project", label: "star", conversationId: 8, project, busy: false, queued: 2, placed: 0 },
			{
				kind: "subagent",
				label: "subagent",
				conversationId: 50,
				project,
				parentConversationId: 8,
				taskId: 49,
				busy: true,
				turns: 1,
				queued: 0,
				placed: 0,
			},
		],
	};
	const text = formatAgents(report);
	assert.match(text, /running \(pid 123\)/);
	assert.match(text, /1 supervisor, 1 project\(s\), 1 active subagent\(s\) \(2 busy\)/);
	assert.match(text, /supervisor\s+1\s+busy\s+3/);
	assert.match(text, /project star\s+8\s+idle\s+-\s+2/);
	assert.match(text, /merge=off/);
	assert.match(text, /subagent\s+50\s+busy\s+1/);
	assert.match(text, /4 finished subagent conversation\(s\)/);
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
