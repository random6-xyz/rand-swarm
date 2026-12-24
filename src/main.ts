/**
 * Entrypoint: load config.yaml, start the swarm, and stay up until the process is asked to stop.
 *
 * The Harness owns all durable state, so a restart is safe at any moment: reopening the
 * SQLite database picks the work up where it stopped. systemd restarts the process; `swarm.sh`
 * is the single management entry point.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Swarm } from "./agents.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { acquireLock, type Lock } from "./lock.ts";

const configPath = process.argv[2];
const log = (message: string): void => {
	console.log(`${new Date().toISOString()} ${message}`);
};

let swarm: Swarm | undefined;
let lock: Lock | undefined;

async function main(): Promise<void> {
	let config;
	try {
		config = loadConfig(configPath);
	} catch (error) {
		if (error instanceof ConfigError) {
			console.error(`rand-swarm: ${error.message}`);
			process.exit(2);
		}
		throw error;
	}

	try {
		mkdirSync(config.dataDir, { recursive: true });
		lock = acquireLock(join(config.dataDir, "swarm.lock"));
	} catch (error) {
		console.error(`rand-swarm: ${(error as Error).message}`);
		process.exit(3);
	}

	log(`starting rand-swarm from ${config.source}`);
	log(`database ${config.database}, ${config.projects.length} project(s) configured, discord ${config.discord.enabled ? "on" : "off"}`);

	swarm = new Swarm({ config, log });
	await swarm.start();
	log("rand-swarm is running");

	const shutdown = (signal: string): void => {
		log(`${signal} received; stopping`);
		const timer = setTimeout(() => {
			log("shutdown took too long; exiting");
			process.exit(1);
		}, 30_000);
		timer.unref?.();
		void (swarm?.stop() ?? Promise.resolve()).finally(() => {
			clearTimeout(timer);
			clearInterval(keepAlive);
			lock?.release();
			log("stopped");
			process.exit(0);
		});
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));

	// The Harness keeps its work in SQLite and wakes on submissions, not on timers, so nothing
	// holds the event loop open for it. This does, until a signal or a failure ends the process.
	const keepAlive = setInterval(() => undefined, 1 << 30);

	// A failed Harness closes itself; the process must not linger half-alive.
	const harness = swarm.handle();
	const closed = await harness.closed;
	clearInterval(keepAlive);
	log(`harness closed (${closed.kind}); exiting`);
	lock?.release();
	process.exit(closed.kind === "failed" ? 1 : 0);
}

main().catch((error) => {
	const failure = error as Error;
	console.error(`rand-swarm: ${failure?.message ?? String(error)}`);
	if (process.env.DEBUG && failure?.stack) console.error(failure.stack);
	process.exit(1);
});
