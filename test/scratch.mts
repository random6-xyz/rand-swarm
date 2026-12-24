/**
 * Scratch environment for the probes: a temporary config, a temporary database, and throwaway
 * git repositories. Nothing here touches the real `config.yaml` or `data/`.
 *
 * The probes talk to the real model and the real `gh`, so they are run by hand; this module
 * only makes sure each run starts from a clean, self-contained directory.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDotEnv } from "../src/config.ts";

export interface Scratch {
	/** Root of the temporary environment. */
	root: string;
	/** The config file the swarm is started with. */
	config: string;
	/** Absolute path of one throwaway project checkout. */
	project(name: string): string;
	/** Remove the whole environment. */
	clean(): void;
}

export interface ScratchOptions {
	/** Projects to write into config.yaml. Each gets a fresh git repository. */
	projects?: string[];
	/** Supervisor channel id to write under `discord`, so a probe can route messages. */
	discordChannel?: string;
	/** Keep the directory afterwards, printing it so the state can be inspected. */
	keep?: boolean;
}

const MODEL = { provider: "openkodo", model: "deepseek-v4.1-flash-1214" };

/** Create the scratch environment, or return the one a previous call made. */
export function scratch(options: ScratchOptions = {}): Scratch {
	// The scratch directory has no .env of its own, so the repository's supplies the API key.
	loadDotEnv(new URL("..", import.meta.url).pathname);
	const root = process.argv[2] ?? mkdtempSync(join(tmpdir(), "rand-swarm-probe-"));
	mkdirSync(root, { recursive: true });

	const project = (name: string): string => {
		const path = join(root, name);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "README.md"), `# ${name}\n\nA scratch repository for a probe run.\n`);
		const git = (...args: string[]): void => void execFileSync("git", ["-C", path, ...args], { stdio: "ignore" });
		git("init", "-q", "-b", "main");
		git("add", "-A");
		git("-c", "user.email=probe@rand-swarm", "-c", "user.name=probe", "commit", "-qm", "init");
		return path;
	};

	const entries = (options.projects ?? []).map(
		(name) => `  - id: ${name}\n    name: ${name}\n    repo: probe/${name}\n    path: ${project(name)}\n    baseBranch: main\n`,
	);

	const config = join(root, "config.yaml");
	writeFileSync(
		config,
		[
			`dataDir: ${join(root, "data")}`,
			"agents:",
			`  defaults: { provider: ${MODEL.provider}, model: ${MODEL.model} }`,
			"  supervisor: { thinkingLevel: low }",
			"  project: { thinkingLevel: low }",
			"  subagent: { thinkingLevel: low }",
			options.discordChannel
				? `discord: { enabled: false, supervisorChannelId: "${options.discordChannel}" }`
				: "discord: { enabled: false }",
			// The probes drive conversations themselves; the idle pulse would race them.
			"runtime: { sweepIntervalMs: 0 }",
			entries.length > 0 ? "projects:" : "projects: []",
			...entries,
			"",
		].join("\n"),
	);

	return {
		root,
		config,
		project,
		clean: () => {
			if (options.keep) {
				console.log(`kept ${root}`);
				return;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}
