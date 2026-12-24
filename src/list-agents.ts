/**
 * `swarm.sh agents`: what agents exist right now, and what each one is doing.
 *
 * Reads the same SQLite database the running swarm writes, through the storage layer's read
 * calls (no Harness, no second writer): the swarm document for the project registry, each
 * conversation's live document for its run, and submission counts for queued input. Works
 * whether the swarm is running or not.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ConversationRecord, Cursor, DocumentAddress, Page } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadConfig } from "./config.ts";
import type { ProjectRecord } from "./state.ts";

/** What one conversation's `pi.live` document says about its run. */
type LiveValue = {
	run?: { turns?: number };
	runFailure?: { reason?: string; detail?: string };
};

export interface AgentRow {
	kind: "supervisor" | "project" | "subagent";
	/** `supervisor`, the project id, or `subagent`. */
	label: string;
	conversationId: number;
	/** The project a subagent belongs to, or the project row itself. */
	project?: ProjectRecord;
	/** The project conversation a subagent was delegated from, and the delegate task. */
	parentConversationId?: number;
	taskId?: number;
	busy: boolean;
	turns?: number;
	/** Why the last run ended without an answer, when it did. */
	failure?: string;
	queued: number;
	placed: number;
}

export interface AgentReport {
	/** The pid in `data/swarm.pid`, when that process is alive. */
	pid?: number;
	database: string;
	rows: AgentRow[];
	/** Subagent conversations that are finished and idle, counted rather than listed. */
	finishedSubagents: number;
}

/** Read one document's current value from the storage, if it exists. */
async function readDocument<T>(storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>, address: DocumentAddress): Promise<T | undefined> {
	const record = await storage.findDocument(address, "current", BACKGROUND_CONTEXT);
	if (!record) return undefined;
	const document = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
	return document?.value as T | undefined;
}

async function scanAll<T>(scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): Promise<T[]> {
	const items: T[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await scan(cursor);
		items.push(...page.items);
		if (page.next === undefined) return items;
		cursor = page.next;
	}
}

/** Read the swarm's state and build the current agent list. */
export async function collectAgents(database: string): Promise<AgentReport> {
	const storage = await openNodeSqliteStorage(database);
	try {
		const state = await readDocument<{ projects?: Record<string, ProjectRecord> }>(storage, {
			kind: "swarm.state",
			scope: { kind: "session" },
		});
		const projects = Object.values(state?.projects ?? {});

		const conversations = await scanAll<ConversationRecord>((cursor) => storage.scanConversations({}, 200, cursor, BACKGROUND_CONTEXT));

		const projectByConversation = new Map<number, ProjectRecord>();
		for (const project of projects) {
			if (project.conversationId !== undefined) projectByConversation.set(project.conversationId, project);
		}

		const rows: AgentRow[] = [];
		let finishedSubagents = 0;
		for (const conversation of conversations) {
			const id = conversation.id as unknown as number;
			const live = await readDocument<LiveValue>(storage, {
				kind: "pi.live",
				scope: { kind: "conversation", conversationId: conversation.id },
			});
			const queued = (await storage.scanSubmissions({ conversationId: conversation.id, status: "queued" }, 50, undefined, BACKGROUND_CONTEXT)).items.length;
			const placed = (await storage.scanSubmissions({ conversationId: conversation.id, status: "placed" }, 50, undefined, BACKGROUND_CONTEXT)).items.length;
			const busy = live?.run !== undefined;
			const turns = live?.run?.turns;
			// `nothing_to_answer` is a benign continue with nothing to answer, not a failure.
			const failure =
				live?.runFailure && live.runFailure.reason !== "nothing_to_answer"
					? `${live.runFailure.reason}${live.runFailure.detail ? `: ${live.runFailure.detail}` : ""}`
					: undefined;

			if (id === (ROOT_CONVERSATION_ID as unknown as number)) {
				rows.push({
					kind: "supervisor",
					label: "supervisor",
					conversationId: id,
					busy,
					...(turns !== undefined ? { turns } : {}),
					...(failure ? { failure } : {}),
					queued,
					placed,
				});
				continue;
			}
			const project = projectByConversation.get(id);
			if (project) {
				rows.push({
					kind: "project",
					label: project.id,
					conversationId: id,
					project,
					busy,
					...(turns !== undefined ? { turns } : {}),
					...(failure ? { failure } : {}),
					queued,
					placed,
				});
				continue;
			}
			// Everything else is a task-owned subagent conversation. Finished ones are history;
			// only the active ones belong in the list.
			if (!busy && queued === 0 && placed === 0) {
				finishedSubagents += 1;
				continue;
			}
			const owner = conversation.owner;
			const parent = owner ? projectByConversation.get(owner.conversationId as unknown as number) : undefined;
			rows.push({
				kind: "subagent",
				label: "subagent",
				conversationId: id,
				...(parent ? { project: parent } : {}),
				...(owner ? { parentConversationId: owner.conversationId as unknown as number, taskId: owner.taskId } : {}),
				busy,
				...(turns !== undefined ? { turns } : {}),
				...(failure ? { failure } : {}),
				queued,
				placed,
			});
		}

		// Supervisor first, then each project with its active subagents underneath.
		const order = (row: AgentRow): [number, number, number] => {
			if (row.kind === "supervisor") return [0, 0, 0];
			if (row.kind === "project") return [1, row.conversationId, 0];
			return [2, row.parentConversationId ?? 0, row.conversationId];
		};
		rows.sort((a, b) => {
			const [ak, ap, as] = order(a);
			const [bk, bp, bs] = order(b);
			return ak - bk || ap - bp || as - bs;
		});

		return { database, rows, finishedSubagents };
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

/** Format the report for the terminal. */
export function formatAgents(report: AgentReport): string {
	const count = (kind: AgentRow["kind"]): number => report.rows.filter((row) => row.kind === kind).length;
	const busy = report.rows.filter((row) => row.busy).length;
	const lines: string[] = [];
	lines.push(
		`rand-swarm: ${report.pid !== undefined ? `running (pid ${report.pid})` : "not running"}; ` +
			`${count("supervisor")} supervisor, ${count("project")} project(s), ${count("subagent")} active subagent(s) ` +
			`(${busy} busy), ${report.finishedSubagents} finished subagent conversation(s)`,
	);
	lines.push(`database ${report.database}`);
	lines.push("");

	const header = ["agent", "conv", "state", "turns", "queued", "detail"];
	const table: string[][] = [];
	for (const row of report.rows) {
		const indent = row.kind === "subagent" ? "  " : "";
		const name = row.kind === "project" ? `${indent}project ${row.label}` : `${indent}${row.label}`;
		const detail =
			row.kind === "project" && row.project
				? `${row.project.repo}  merge=${row.project.merge === false ? "off" : "on"}  ${row.project.path}`
				: row.kind === "subagent"
					? `of ${row.project?.id ?? row.parentConversationId ?? "?"}${row.taskId !== undefined ? `, task ${row.taskId}` : ""}`
					: "";
		table.push([
			name,
			String(row.conversationId),
			row.busy ? "busy" : "idle",
			row.turns !== undefined ? String(row.turns) : "-",
			String(row.queued),
			[detail, row.failure ? `last failure: ${row.failure}` : ""].filter(Boolean).join("  "),
		]);
	}
	const widths = header.map((title, column) => Math.max(title.length, ...table.map((cells) => cells[column]!.length)));
	const render = (cells: string[]): string =>
		cells
			.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]!)))
			.join("  ")
			.trimEnd();
	lines.push(render(header));
	for (const cells of table) lines.push(render(cells));
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const config = loadConfig(process.argv[2]);
	if (!existsSync(config.database)) {
		console.error(`rand-swarm: no database at ${config.database}`);
		process.exit(1);
	}
	const report = await collectAgents(config.database);
	const pidFile = join(config.dataDir, "swarm.pid");
	if (existsSync(pidFile)) {
		const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, 0);
				report.pid = pid;
			} catch {
				// The pid file is stale; the swarm is not running.
			}
		}
	}
	process.stdout.write(formatAgents(report));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`rand-swarm: ${(error as Error).message}`);
		process.exit(1);
	});
}
