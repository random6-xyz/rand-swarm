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
import { ConfigError, loadConfig } from "../src/config.ts";
import { formatNotice, splitMessage } from "../src/discord.ts";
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

test("discord: notices carry a title and the project", () => {
	const text = formatNotice({ kind: "pr_merged", project: "demo", detail: "#12 landed" });
	assert.match(text, /Pull request merged/);
	assert.match(text, /demo/);
	assert.match(text, /#12 landed/);
});

test("failure classification: auth is not retried, quota is waited out", () => {
	assert.equal(classify("model_error", "401 Unauthorized"), "authentication");
	assert.equal(classify("no_model", "openkodo/missing"), "authentication");
	assert.equal(classify("model_error", "429 too many requests"), "usage");
	assert.equal(classify("model_error", "insufficient quota"), "usage");
	assert.equal(classify("model_error", "connection reset"), "other");
	assert.equal(classify("interrupted", "restart cut the run off"), "other");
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
