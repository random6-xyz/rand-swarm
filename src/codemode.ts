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

const codemodeTool = Codemode.tools?.find((tool) => tool.name === "codemode");

if (!codemodeTool) throw new Error("the codemode extension brought no codemode tool");

/** The tools the model is offered: the code mode tool, and nothing else. */
export const CODEMODE_ONLY: readonly ToolRegistration[] = [codemodeTool];
