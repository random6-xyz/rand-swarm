/**
 * `swarm.sh agents` and `swarm.sh monitor`: what agents exist right now, and what each one is doing.
 *
 * Reads the same SQLite database the running swarm writes, through the storage layer's read
 * calls (no Harness, no second writer): the swarm document for the project registry, each
 * conversation's live document for its run, running/waiting tasks for the current activity, and
 * submission counts for queued input. Works whether the swarm is running or not.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ConversationRecord, Cursor, DocumentAddress, Page } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadConfig } from "./config.ts";
import { deriveTitle, type ProjectRecord, type SubagentInfo } from "./state.ts";

/** What one conversation's `pi.live` document says about its run. */
type LiveValue = {
	run?: { turns?: number; first?: number };
	runFailure?: { reason?: string; detail?: string };
};

/** The parts of a running or waiting task the activity column needs. */
type TaskView = {
	id: number;
	kind: string;
	conversationId: number;
	startedAt?: number;
	input?: { kind?: string; call?: { name?: string } };
};

export interface AgentRow {
	kind: "supervisor" | "project" | "subagent";
	/** `supervisor`, the project id, or `subagent`. */
	label: string;
	conversationId: number;
	/** The project a subagent belongs to, or the project row itself. */
	project?: ProjectRecord;
	/** Short project name shown on the row: the project id, `sup`, or `?`. */
	projectLabel: string;
	/** The project conversation a subagent was delegated from, and the delegate task. */
	parentConversationId?: number;
	taskId?: number;
	/** Short English title the scheduler gave a subagent (`swarm.subagent` document). */
	title?: string;
	busy: boolean;
	turns?: number;
	/** What the agent is doing right now: a tool name, `thinking`, or `waiting`. */
	activity?: string;
	/** Epoch ms when this agent woke from idle for its current run. */
	since?: number;
	/** Active subagents of a project row. */
	subagents?: number;
	/** Why the last run ended without an answer, when it did. */
	failure?: string;
	queued: number;
	placed: number;
}

export interface UsageTotals {
	tokens: number;
	cost: number;
}

export interface AgentReport {
	/** The pid in `data/swarm.pid`, when that process is alive. */
	pid?: number;
	database: string;
	rows: AgentRow[];
	/** Subagent conversations that are finished and idle, counted rather than listed. */
	finishedSubagents: number;
	/** ISO timestamp of the last supervisor sweep, when one ran. */
	lastSweep?: string;
	/** Session totals from every conversation's `pi.usage`, when asked for. */
	usage?: UsageTotals;
	/** Model requests in flight across every conversation (against the API concurrency limit). */
	generating?: number;
}

export interface CollectOptions {
	/** Also sum `pi.usage` across all conversations (slower; the monitor refreshes it rarely). */
	usage?: boolean;
}

export type AgentStorage = Awaited<ReturnType<typeof openNodeSqliteStorage>>;

/** Read one document's current value from the storage, if it exists. */
async function readDocument<T>(storage: AgentStorage, address: DocumentAddress): Promise<T | undefined> {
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

type ConversationActivity = {
	tools: Map<string, number>;
	thinking: boolean;
	waiting: number;
	since?: number;
};

/** Turn the running and waiting tasks into a per-conversation activity summary. */
function summarizeActivity(running: TaskView[], waiting: TaskView[]): Map<number, ConversationActivity> {
	const byConversation = new Map<number, ConversationActivity>();
	const entry = (conversationId: number): ConversationActivity => {
		let activity = byConversation.get(conversationId);
		if (!activity) {
			activity = { tools: new Map(), thinking: false, waiting: 0 };
			byConversation.set(conversationId, activity);
		}
		return activity;
	};
	for (const task of running) {
		const activity = entry(Number(task.conversationId));
		if (typeof task.startedAt === "number" && (activity.since === undefined || task.startedAt < activity.since)) {
			activity.since = task.startedAt;
		}
		if (task.kind === "pi.generation") {
			activity.thinking = true;
		} else if (task.kind === "pi.tool" && task.input?.kind === "nested") {
			const name = task.input.call?.name;
			if (name) activity.tools.set(name, (activity.tools.get(name) ?? 0) + 1);
		}
	}
	for (const task of waiting) {
		if (task.kind === "pi.generation") entry(Number(task.conversationId)).waiting += 1;
	}
	return byConversation;
}

/** The one-line activity text for a conversation: tools, then thinking, then waiting. */
function activityText(activity: ConversationActivity | undefined): string | undefined {
	if (!activity) return undefined;
	const tools = [...activity.tools.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	const parts: string[] = [];
	for (const [name, count] of tools.slice(0, 2)) parts.push(count > 1 ? `${name}×${count}` : name);
	if (tools.length > 2) parts.push(`+${tools.length - 2}`);
	if (parts.length === 0 && activity.thinking) parts.push("thinking");
	if (parts.length === 0 && activity.waiting > 0) parts.push("waiting");
	return parts.length > 0 ? parts.join(" ") : undefined;
}

/** First message timestamp recorded on an entry, in epoch ms. */
export function entryTimestamp(entry: { model?: readonly unknown[] } | undefined): number | undefined {
	for (const message of entry?.model ?? []) {
		const stamp = (message as { timestamp?: unknown })?.timestamp;
		if (typeof stamp === "number" && Number.isFinite(stamp)) return stamp;
	}
	return undefined;
}

/** The moment a busy conversation woke from idle: its run's first entry, else the live task's start. */
async function wakeTime(
	storage: AgentStorage,
	firstEntryId: number | undefined,
	fallback: number | undefined,
): Promise<number | undefined> {
	if (firstEntryId !== undefined) {
		const found = await storage.entry(firstEntryId as never, BACKGROUND_CONTEXT);
		const stamp = entryTimestamp(found?.entry);
		if (stamp !== undefined) return stamp;
	}
	return fallback;
}

/** Sum every conversation's `pi.usage` document into tokens and cost. */
async function collectUsage(
	storage: AgentStorage,
	conversations: ConversationRecord[],
): Promise<UsageTotals> {
	let tokens = 0;
	let cost = 0;
	for (const conversation of conversations) {
		const usage = await readDocument<{
			models?: Record<string, { totalTokens?: number; cost?: { total?: number } }>;
		}>(storage, { kind: "pi.usage", scope: { kind: "conversation", conversationId: conversation.id } });
		for (const model of Object.values(usage?.models ?? {})) {
			tokens += model.totalTokens ?? 0;
			cost += model.cost?.total ?? 0;
		}
	}
	return { tokens, cost };
}

/** Read the swarm's state and build the current agent list through one already-open storage. */
export async function collectAgentsFromStorage(storage: AgentStorage, database: string, options: CollectOptions = {}): Promise<AgentReport> {
	const state = await readDocument<{ projects?: Record<string, ProjectRecord>; lastSweep?: string }>(storage, {
		kind: "swarm.state",
		scope: { kind: "session" },
	});
	const projects = Object.values(state?.projects ?? {});

	const conversations = await scanAll<ConversationRecord>((cursor) => storage.scanConversations({}, 200, cursor, BACKGROUND_CONTEXT));
	const running = await scanAll<TaskView>(
		(cursor) => storage.scanTasks({ status: "running" }, 200, cursor, BACKGROUND_CONTEXT) as unknown as Promise<Page<TaskView, Cursor>>,
	);
	const waiting = await scanAll<TaskView>(
		(cursor) => storage.scanTasks({ status: "waiting" }, 200, cursor, BACKGROUND_CONTEXT) as unknown as Promise<Page<TaskView, Cursor>>,
	);
	const activityByConversation = summarizeActivity(running, waiting);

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
		const activity = activityByConversation.get(id);
		// Age counts from the moment the agent woke from idle (the run's first entry), not
		// from the current activity; idle agents have no age.
		const since = busy ? await wakeTime(storage, live?.run?.first, activity?.since) : undefined;
		const activityFields = {
			...(activityText(activity) ? { activity: activityText(activity)! } : {}),
			...(since !== undefined ? { since } : {}),
		};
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
				projectLabel: "supervisor",
				busy,
				...(turns !== undefined ? { turns } : {}),
				...activityFields,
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
				projectLabel: project.id,
				busy,
				...(turns !== undefined ? { turns } : {}),
				...activityFields,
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
		const info = await readDocument<SubagentInfo>(storage, {
			kind: "swarm.subagent",
			scope: { kind: "conversation", conversationId: conversation.id },
		});
		const parentId = owner ? (owner.conversationId as unknown as number) : undefined;
		const projectLabel =
			parent?.id ?? (parentId === (ROOT_CONVERSATION_ID as unknown as number) ? "sup" : info?.projectId ?? "?");
		// Existing documents created before `title` became required may have no title: derive
		// one from the anchor task's brief so the monitor never falls back to a bare "sub".
		const anchorId = info?.taskId ?? (owner?.taskId !== undefined ? Number(owner.taskId) : undefined);
		let title = info?.title;
		if (!title && anchorId !== undefined) {
			const record = await storage.task(anchorId as never, BACKGROUND_CONTEXT);
			const input = record?.input as { task?: unknown } | undefined;
			title = deriveTitle(typeof input?.task === "string" ? input.task : undefined, anchorId);
		}
		rows.push({
			kind: "subagent",
			label: "subagent",
			conversationId: id,
			projectLabel,
			...(parent ? { project: parent } : {}),
			...(parentId !== undefined ? { parentConversationId: parentId } : {}),
			...(owner ? { taskId: owner.taskId } : {}),
			...(title ? { title } : {}),
			busy,
			...(turns !== undefined ? { turns } : {}),
			...activityFields,
			...(failure ? { failure } : {}),
			queued,
			placed,
		});
	}

	// Supervisor first, then each project with its active subagents directly underneath.
	const projectRank = new Map<number, number>();
	[...projectByConversation.keys()].sort((a, b) => a - b).forEach((id, index) => projectRank.set(id, index + 1));
	const order = (row: AgentRow): [number, number, number] => {
		if (row.kind === "supervisor") return [0, 0, 0];
		if (row.kind === "project") return [projectRank.get(row.conversationId) ?? 999, 0, row.conversationId];
		const parentId = row.parentConversationId;
		const rank = parentId === (ROOT_CONVERSATION_ID as unknown as number) ? 0 : (projectRank.get(parentId ?? -1) ?? 999);
		return [rank, 1, row.conversationId];
	};
	rows.sort((a, b) => {
		const [ak, ap, as] = order(a);
		const [bk, bp, bs] = order(b);
		return ak - bk || ap - bp || as - bs;
	});

	for (const row of rows) {
		if (row.kind !== "project") continue;
		row.subagents = rows.filter((child) => child.kind === "subagent" && child.parentConversationId === row.conversationId).length;
	}

	const report: AgentReport = {
		database,
		rows,
		finishedSubagents,
		generating: running.filter((task) => task.kind === "pi.generation").length,
		...(state?.lastSweep ? { lastSweep: String(state.lastSweep) } : {}),
	};
	if (options.usage) report.usage = await collectUsage(storage, conversations);
	return report;
}

/** Read the swarm's state and build the current agent list. */
export async function collectAgents(database: string, options: CollectOptions = {}): Promise<AgentReport> {
	const storage = await openNodeSqliteStorage(database);
	try {
		return await collectAgentsFromStorage(storage, database, options);
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}

/**
 * Long-lived read path for the monitor loops. Opening and closing the storage on every frame made
 * the monitor a second writer: each open ran the migration transaction and each close ran
 * `PRAGMA wal_checkpoint(TRUNCATE)`, which competed with the Harness and failed it with
 * "database is locked". One connection for the process keeps the monitor out of the writer's way.
 */
export class AgentReader {
	private readonly database: string;
	private storage: AgentStorage | undefined;
	private opening: Promise<AgentStorage> | undefined;

	constructor(database: string) {
		this.database = database;
	}

	async read(options: CollectOptions = {}): Promise<AgentReport> {
		const storage = await this.open();
		return collectAgentsFromStorage(storage, this.database, options);
	}

	private open(): Promise<AgentStorage> {
		if (this.storage) return Promise.resolve(this.storage);
		if (!this.opening) {
			this.opening = openNodeSqliteStorage(this.database).then(
				(storage) => {
					this.storage = storage;
					this.opening = undefined;
					return storage;
				},
				(error) => {
					this.opening = undefined;
					throw error;
				},
			);
		}
		return this.opening;
	}

	async close(): Promise<void> {
		if (this.opening) await this.opening.catch(() => undefined);
		const storage = this.storage;
		this.storage = undefined;
		if (storage) await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
	}
}

/** The pid in `data/swarm.pid`, when that process is alive. */
export function readSwarmPid(dataDir: string): number | undefined {
	const pidFile = join(dataDir, "swarm.pid");
	if (!existsSync(pidFile)) return undefined;
	const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		process.kill(pid, 0);
		return pid;
	} catch {
		// The pid file is stale; the swarm is not running.
		return undefined;
	}
}

/** When the process started, as epoch ms: /proc on Linux, `ps` elsewhere. */
export function processStartMs(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		const fields = stat.slice(close + 2).split(" ");
		// Field 22 (1-based) is starttime in clock ticks; fields[19] after comm + state.
		const ticks = Number(fields[19]);
		const uptimeSeconds = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		if (Number.isFinite(ticks) && Number.isFinite(uptimeSeconds)) {
			// USER_HZ is 100 on Linux; starttime is measured since boot.
			return Date.now() - (uptimeSeconds - ticks / 100) * 1000;
		}
	} catch {
		// Not Linux, or the process is gone: fall through to ps.
	}
	try {
		const elapsed = Number.parseInt(execFileSync("ps", ["-o", "etimes=", "-p", String(pid)], { encoding: "utf8" }).trim(), 10);
		if (Number.isFinite(elapsed)) return Date.now() - elapsed * 1000;
	} catch {
		// No ps, or the process is gone.
	}
	return undefined;
}

/** Compact duration: `12s`, `2m14s`, `1h05m`, `2d3h`. */
export function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
	const days = Math.floor(hours / 24);
	return `${days}d${hours % 24}h`;
}

/** Shorten a cell to `width`, marking the cut with `…`. */
export function truncate(text: string, width: number): string {
	if (width <= 0) return "";
	if (text.length <= width) return text;
	if (width === 1) return "…";
	return `${text.slice(0, width - 1)}…`;
}

/** Human token count: `1.4B`, `12.3M`, `845K`. */
export function formatTokens(tokens: number): string {
	if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(2)}B`;
	if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`;
	if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(0)}K`;
	return String(tokens);
}

/** The counts every view shares. */
export interface AgentCounts {
	supervisor: number;
	projects: number;
	subagents: number;
	active: number;
	busy: number;
	queued: number;
	finished: number;
}

export function countAgents(report: AgentReport): AgentCounts {
	const count = (kind: AgentRow["kind"]): number => report.rows.filter((row) => row.kind === kind).length;
	const supervisor = count("supervisor");
	const projects = count("project");
	const subagents = count("subagent");
	return {
		supervisor,
		projects,
		subagents,
		active: supervisor + projects + subagents,
		busy: report.rows.filter((row) => row.busy).length,
		queued: report.rows.reduce((sum, row) => sum + row.queued, 0),
		finished: report.finishedSubagents,
	};
}

export interface RenderOptions {
	/** Maximum line width in columns. */
	width?: number;
	now?: number;
	/** Include the project metadata line under each project row. */
	projectDetail?: boolean;
}

/** `~` for paths under the home directory, to keep the detail line inside 80 columns. */
function shortPath(path: string): string {
	const home = homedir();
	return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** How one agent is named in every view: the supervisor, a project, or `<project>/<title>`. */
export function rowLabel(row: AgentRow): string {
	if (row.kind === "supervisor") return "supervisor";
	if (row.kind === "project") return `project ${row.label}`;
	const name = row.title && row.title.length > 0 ? row.title : "sub";
	return `${row.projectLabel}/${name}`;
}

/** The label used in failure lines, with the conversation id so it can be found. */
export function rowFailureLabel(row: AgentRow): string {
	return `${rowLabel(row)} (conv ${row.conversationId})`;
}

/** The widest the agent column may grow, leaving room for the activity column on a half screen. */
const AGENT_COLUMN_MAX = 26;

/** The compact agent table shared by `agents` and `monitor`. */
export function formatAgentTable(report: AgentReport, options: RenderOptions = {}): string[] {
	const width = options.width ?? 80;
	const now = options.now ?? Date.now();
	const header = ["agent", "id", "st", "t", "q", "age", "activity"];
	const table: string[][] = [];
	const detailLines: (string | undefined)[] = [];
	for (const row of report.rows) {
		const indent = row.kind === "subagent" ? "  " : "";
		const name = `${indent}${rowLabel(row)}${row.failure ? "!" : ""}`;
		const age = row.busy && row.since !== undefined ? formatAge(now - row.since) : "-";
		table.push([
			name,
			String(row.conversationId),
			row.busy ? "busy" : "idle",
			row.turns !== undefined ? String(row.turns) : "-",
			// Only the supervisor and projects take new input while running; subagents are one-shot.
			row.kind === "subagent" ? "-" : String(row.queued),
			age,
			row.activity ?? "-",
		]);
		const project = row.project;
		const flags = project
			? [
					project.enabled === false ? "disabled" : "",
					`merge=${project.merge === false ? "off" : "on"}`,
					`p=${project.recommendedParallelSubagents ?? 2}`,
					`subs=${row.subagents ?? 0}`,
				]
					.filter(Boolean)
					.join(" ")
			: "";
		detailLines.push(
			options.projectDetail && row.kind === "project" && project
				? `  ${project.repo}  ${flags}  ${shortPath(project.path)}`
				: undefined,
		);
	}
	const natural = header.map((title, column) => Math.max(title.length, ...table.map((cells) => cells[column]!.length)));
	// The agent column is capped so `<project>/<title>` cannot squeeze out the activity column.
	const widths = [...natural];
	widths[0] = Math.min(natural[0]!, AGENT_COLUMN_MAX);
	for (const cells of table) cells[0] = truncate(cells[0]!, widths[0]!);
	// Fixed columns keep their natural width; the activity column absorbs whatever is left.
	const fixed = widths.slice(0, 6).reduce((sum, cell) => sum + cell, 0) + 6;
	const activityWidth = Math.max(8, width - fixed);
	const render = (cells: string[]): string => {
		const parts = cells.map((cell, column) => {
			if (column === 6) return truncate(cell, activityWidth);
			if (column === 1 || column === 3 || column === 4 || column === 5) return cell.padStart(widths[column]!);
			return cell.padEnd(widths[column]!);
		});
		return parts.join(" ").trimEnd();
	};
	const lines = [render(header)];
	for (let index = 0; index < table.length; index += 1) {
		lines.push(render(table[index]!));
		const detail = detailLines[index];
		if (detail) lines.push(truncate(detail, width));
	}
	return lines;
}

/** Format the report for the terminal (`swarm.sh agents`). */
export function formatAgents(report: AgentReport, options: RenderOptions = {}): string {
	const width = options.width ?? 80;
	const now = options.now ?? Date.now();
	const counts = countAgents(report);
	const lines: string[] = [];
	const uptime = report.pid !== undefined ? processStartMs(report.pid) : undefined;
	lines.push(
		`rand-swarm: ${report.pid !== undefined ? `running (pid ${report.pid})` : "not running"}` +
			(uptime !== undefined ? ` · up ${formatAge(now - uptime)}` : ""),
	);
	lines.push(
		`${counts.supervisor} supervisor, ${counts.projects} project(s), ${counts.subagents} active subagent(s) ` +
			`(${counts.busy} busy), ${counts.finished} finished`,
	);
	lines.push(`database ${report.database}`);
	lines.push("");
	lines.push(...formatAgentTable(report, { width, now, projectDetail: true }));
	const failures = report.rows.filter((row) => row.failure);
	if (failures.length > 0) {
		lines.push("");
		for (const row of failures) {
			lines.push(truncate(`! ${rowFailureLabel(row)}: last failure: ${row.failure}`, width));
		}
	}
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const config = loadConfig(process.argv[2]);
	if (!existsSync(config.database)) {
		console.error(`rand-swarm: no database at ${config.database}`);
		process.exit(1);
	}
	const report = await collectAgents(config.database);
	report.pid = readSwarmPid(config.dataDir);
	process.stdout.write(formatAgents(report, { width: process.stdout.columns || 80 }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`rand-swarm: ${(error as Error).message}`);
		process.exit(1);
	});
}
