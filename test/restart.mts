/**
 * Recovery probe: kill the swarm mid-run, start again, and check what it recovered.
 *
 * The restart requirements are that state comes back, that no work is duplicated, and that a
 * second process never shares the database. This runs the real entry point as a child process,
 * SIGKILLs it, starts it again, and reports what each process saw.
 *
 *   node test/restart.mts [/tmp/scratch]
 */
import { spawn } from "node:child_process";
import { scratch } from "./scratch.mts";

const env = scratch({ projects: ["restart"] });
const entry = new URL("../src/main.ts", import.meta.url).pathname;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Child {
	child: ReturnType<typeof spawn>;
	log: () => string;
	exit: () => Promise<number | null>;
}

/** Start the entry point and collect its output. */
function start(): Child {
	const child = spawn(process.execPath, [entry, env.config], { stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (log += chunk));
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (log += chunk));
	const exit = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
	return { child, log: () => log.trim(), exit: () => exit };
}

const first = start();
await wait(5000);
console.log("--- first process ---");
console.log(first.log());

// A second copy on the same database must be refused, not share it.
const second = start();
const secondCode = await second.exit();
console.log(`--- second process (exit ${secondCode}) ---`);
console.log(second.log());

// Kill without a chance to clean up: the lock it left names a pid that is gone.
first.child.kill("SIGKILL");
await first.exit();
console.log("--- killed the first process with SIGKILL ---");

const third = start();
await wait(6000);
console.log("--- after restart ---");
console.log(third.log());
third.child.kill("SIGTERM");
console.log(`third process exit: ${await third.exit()}`);

env.clean();
