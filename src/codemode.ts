/**
 * Code mode only: every agent writes JavaScript and calls tools as `tools.<name>()`.
 *
 * The model is offered one tool, `codemode`; the coding tools and the swarm tools are still
 * installed and reachable from scripts, they are just never offered to the model directly.
 * `CODEMODE_ONLY` is what every conversation passes as `modelTools`.
 */
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { ToolRegistration } from "@earendil-works/pi-durable";

export const Codemode = createCodemodeExtension({
	sandbox: new CodemodeSandbox({ memoryLimitBytes: 512 * 1024 * 1024 }),
});

/**
 * A script that omits `timeout_ms` runs with no deadline at all in Pi Durable, and a synchronous
 * busy-wait (`while (Date.now() - t < ms) {}`) never ends inside the sandbox's virtual clock, so
 * it would hold its worker thread and its task forever. Every script gets this default deadline
 * instead; a script that needs longer (a CI wait, for example) states its own `timeout_ms`.
 */
export const DEFAULT_SCRIPT_TIMEOUT_MS = 600_000;

/**
 * Add `timeout_ms` to a script's `@options` line, or prepend one, without overriding an explicit
 * value. A malformed `@options` line is left alone so the tool reports its own error.
 */
export function withDefaultTimeout(code: string, timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS): string {
	const lines = code.split(/\r?\n/);
	const match = /^[ \t]*\/\/ @options:[ \t]*(.*)$/.exec(lines[0] ?? "");
	if (!match) return `// @options: {"timeout_ms": ${timeoutMs}}\n${code}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[1] ?? "");
	} catch {
		return code;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return code;
	const options = parsed as Record<string, unknown>;
	if (options.timeout_ms !== undefined) return code;
	options.timeout_ms = timeoutMs;
	lines[0] = `// @options: ${JSON.stringify(options)}`;
	return lines.join("\n");
}

const baseTool = Codemode.tools?.find((tool) => tool.name === "codemode");

if (!baseTool) throw new Error("the codemode extension brought no codemode tool");

/** The code mode tool, with the default deadline applied to every script it runs. */
const codemodeTool: ToolRegistration = {
	...baseTool,
	execute: (args, api, context) => {
		const record = args as Record<string, unknown>;
		const code = record.code;
		const patched = typeof code === "string" ? { ...record, code: withDefaultTimeout(code) } : args;
		return baseTool.execute(patched, api, context);
	},
};

/** The tools the model is offered: the code mode tool, and nothing else. */
export const CODEMODE_ONLY: readonly ToolRegistration[] = [codemodeTool];
