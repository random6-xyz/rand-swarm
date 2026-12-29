/**
 * The swarm tool namespace: everything agents do that is not a file edit.
 *
 * The coding tools (`read`, `write`, `edit`, `bash`) handle the working directory; these cover
 * GitHub through the `gh` CLI, project registration, agent-to-agent messages, Discord
 * notifications, and one level of delegation to a subagent.
 *
 * Every agent runs code mode only, so the model reaches these as `await tools.github({ ... })`
 * from inside a script, never as a direct tool call.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { ROOT_CONVERSATION_ID, defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import type { Harness, ToolExecutionApi, ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { SwarmConfig } from "./config.ts";
import { DiscordError, notify as postToDiscord, postNotice, type Notice } from "./discord.ts";
import type { Discord } from "./discord.ts";
import { configureSubagent, createProjectConversation } from "./provision.ts";
import { removeMergedWorktrees } from "./worktree.ts";
import {
	SUPERVISOR,
	SubagentDoc,
	TITLE_MAX,
	deriveTitle,
	newId,
	nowIso,
	projectList,
	readState,
	stateIn,
	type ProjectRecord,
	type SwarmState,
} from "./state.ts";

export { deriveTitle };

/** The fixed notice kinds an agent may report; `api_failure` is the harness's own. */
const NOTICE_KINDS: readonly Notice["kind"][] = [
	"issue_resolved",
	"pr_merged",
	"issues_exhausted",
	"security",
	"breaking_change",
];

const COMMAND_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export { TITLE_MAX };

/** Task kind of the background anchor that owns a subagent conversation. */
export const SUBAGENT_TASK_KIND = "swarm.subagent.run";

/** Validate and normalize a subagent title: one line of printable English, at most 30 chars. */
export function normalizeTitle(raw: string | undefined): { ok: true; title?: string } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true };
	const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	if (cleaned === "") return { ok: true };
	if (!/^[\x20-\x7e]+$/.test(cleaned)) return { ok: false, error: "title must be English text (printable ASCII), e.g. \"issue #12\" or \"issue scan\"." };
	if (cleaned.length > TITLE_MAX) {
		return { ok: false, error: `title too long (${cleaned.length} chars): keep it to ${TITLE_MAX} characters or fewer, 10 or fewer recommended.` };
	}
	return { ok: true, title: cleaned };
}

export class CommandError extends Error {
	readonly exitCode: number;
	readonly stderr: string;

	constructor(message: string, exitCode: number, stderr: string) {
		super(message);
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

/** Run a program without a shell and collect its output; rejects on a nonzero exit. */
export function runCommand(
	command: string,
	args: readonly string[],
	options: { cwd?: string; input?: string; timeoutMs?: number } = {},
): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			env: { ...process.env, NO_COLOR: "1", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(new CommandError(`${command} ${args.join(" ")} timed out after ${Math.round((options.timeoutMs ?? COMMAND_TIMEOUT_MS) / 1000)}s`, -1, stderr));
		}, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
			if (stdout.length > MAX_OUTPUT_BYTES) child.kill("SIGKILL");
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new CommandError(`${command}: ${error.message}`, -1, stderr));
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) resolve(stdout);
			else {
				const detail = (stderr || stdout).trim().slice(-1_500);
				const rateLimited = /api rate limit|rate limit already exceeded|secondary rate limit/i.test(detail);
				const note = rateLimited ? " [GitHub API rate limit reached; wait for the window to reset]" : "";
				reject(new CommandError(`${command} ${args.join(" ")} exited ${code}: ${detail}${note}`, code ?? 1, stderr));
			}
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.input ?? "");
	});
}

/** Canonical GitHub issue URL used as the board item key. */
export function issueUrl(repo: string, number: number): string {
	return `https://github.com/${repo}/issues/${number}`;
}

/**
 * Issue URLs a pull-request body closes: GitHub closing keywords followed by `#N`, `owner/repo#N`,
 * or a full issue URL. Bare `#N` resolves against `defaultRepo`.
 */
export function closingIssueUrls(body: string, defaultRepo: string | undefined): string[] {
	const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+)|#(\d+))/gi;
	const urls = new Map<string, string>();
	for (const match of body.matchAll(pattern)) {
		let repo: string | undefined;
		let number: string | undefined;
		if (match[1] && match[2]) {
			repo = match[1];
			number = match[2];
		} else if (match[3] && match[4]) {
			repo = match[3];
			number = match[4];
		} else if (match[5] && defaultRepo) {
			repo = defaultRepo;
			number = match[5];
		}
		if (!repo || !number) continue;
		const url = issueUrl(repo, Number(number));
		urls.set(url.toLowerCase(), url);
	}
	return [...urls.values()];
}

/** How a pull request's checks stand: all green, something red, still running, or none configured. */
export type PrCheckState = "green" | "red" | "pending" | "none";

const FAILED_CHECKS = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSING_CHECKS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * Reduce `gh pr view/list --json statusCheckRollup` to one word. A CheckRun carries `status` and
 * `conclusion`; a legacy commit status carries only `state`. Anything the swarm does not
 * recognize counts as pending, so a pull request is never called green on an unknown shape.
 */
export function checkStateOf(rollup: unknown): PrCheckState {
	if (!Array.isArray(rollup) || rollup.length === 0) return "none";
	let pending = false;
	for (const raw of rollup) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { status?: unknown; conclusion?: unknown; state?: unknown };
		const status = typeof entry.status === "string" ? entry.status.toUpperCase() : "";
		const verdict = (typeof entry.conclusion === "string"
			? entry.conclusion
			: typeof entry.state === "string"
				? entry.state
				: ""
		).toUpperCase();
		if (FAILED_CHECKS.has(verdict)) return "red";
		if (PASSING_CHECKS.has(verdict) && (status === "" || status === "COMPLETED")) continue;
		pending = true;
	}
	return pending ? "pending" : "green";
}

export interface OpenPullRequest {
	number: number;
	title: string;
	url: string;
	headRefName: string;
	/** The commit the checks ran on; a new push is a new commit and so a new nudge. */
	headRefOid: string;
	isDraft: boolean;
	checks: PrCheckState;
}

/** The open pull requests of a project, each with its checks reduced to one word. */
export async function openPullRequests(project: ProjectRecord): Promise<OpenPullRequest[]> {
	const raw = await runCommand(
		"gh",
		[
			"pr",
			"list",
			"--repo",
			project.repo,
			"--state",
			"open",
			"--limit",
			"50",
			"--json",
			"number,title,url,headRefName,headRefOid,isDraft,statusCheckRollup",
		],
		{ cwd: project.path },
	);
	const parsed = JSON.parse(raw) as unknown;
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((item) => {
		if (!item || typeof item !== "object") return [];
		const pr = item as Record<string, unknown>;
		if (typeof pr.number !== "number") return [];
		return [
			{
				number: pr.number,
				title: typeof pr.title === "string" ? pr.title : "",
				url: typeof pr.url === "string" ? pr.url : "",
				headRefName: typeof pr.headRefName === "string" ? pr.headRefName : "",
				headRefOid: typeof pr.headRefOid === "string" ? pr.headRefOid : "",
				isDraft: pr.isDraft === true,
				checks: checkStateOf(pr.statusCheckRollup),
			},
		];
	});
}

/** Branches of the project's recently merged pull requests, for worktree cleanup. */
export async function mergedPullRequestBranches(project: ProjectRecord): Promise<Set<string>> {
	const raw = await runCommand(
		"gh",
		["pr", "list", "--repo", project.repo, "--state", "merged", "--limit", "30", "--json", "headRefName"],
		{ cwd: project.path },
	);
	const parsed = JSON.parse(raw) as unknown;
	if (!Array.isArray(parsed)) return new Set();
	return new Set(
		parsed.flatMap((item) => {
			const branch = item && typeof item === "object" ? (item as { headRefName?: unknown }).headRefName : undefined;
			return typeof branch === "string" && branch !== "" ? [branch] : [];
		}),
	);
}

const GITHUB_ACTIONS = [
	"issue_list",
	"issue_view",
	"issue_create",
	"issue_comment",
	"issue_close",
	"issue_reopen",
	"pr_list",
	"pr_view",
	"pr_create",
	"pr_merge",
	"project_list",
	"project_view",
	"project_items",
	"project_add",
	"project_status",
	"repo_view",
] as const;

type GithubAction = (typeof GITHUB_ACTIONS)[number];

/** Actions that work on the shared GitHub Project instead of a repository. */
const PROJECT_ACTIONS: readonly GithubAction[] = [
	"project_list",
	"project_view",
	"project_items",
	"project_add",
	"project_status",
];

interface GithubArgs {
	action: GithubAction;
	repo?: string;
	number?: number;
	title?: string;
	body?: string;
	labels?: string;
	head?: string;
	base?: string;
	state?: string;
	limit?: number;
	projectOwner?: string;
	projectNumber?: number;
	url?: string;
	draft?: boolean;
	/** Status option name for project_status, e.g. "In Progress". */
	status?: string;
	/** Issue number linked to pr_create/pr_merge/issue_close for the automatic board status change. */
	issue?: number;
}

/** State a tool reads: enough of the Harness to read the swarm document. */
type StateReader = Pick<Harness, "snapshot">;

export interface SwarmToolsOptions {
	config: SwarmConfig;
	discord?: Discord | undefined;
	/** The open Harness; unset while the registry is being built. */
	harness: () => Harness;
	log: (message: string) => void;
}

/** The root conversation is the supervisor. */
export const SUPERVISOR_CONVERSATION = ROOT_CONVERSATION_ID;

export function projectOfConversation(state: SwarmState, conversationId: number): ProjectRecord | undefined {
	return projectList(state).find((project) => project.conversationId === conversationId);
}

/** Discord channel for a conversation: the project's own, else the supervisor's. */
export function channelOf(config: SwarmConfig, state: SwarmState, conversationId: number): string | undefined {
	if (conversationId === SUPERVISOR_CONVERSATION) return config.discord.supervisorChannelId;
	return projectOfConversation(state, conversationId)?.channelId;
}

function asText(value: unknown): string {
	const rendered = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	return rendered.length > 60_000 ? `${rendered.slice(0, 60_000)}\n…(truncated)` : rendered;
}

function failure(message: string) {
	return { output: [{ type: "text" as const, text: message }], isError: true as const };
}

/** How an agent message meets a recipient that is busy: queued after the run, or steered into it. */
const DELIVERY_MODES = ["followUp", "steer"] as const;
type DeliveryMode = (typeof DELIVERY_MODES)[number];

/** Submit a message to another agent's conversation as a follow-up or a steer. */
async function deliver(
	api: Pick<ToolExecutionApi, "conversation">,
	conversationId: number,
	content: string,
	context: Context,
	requestId: string,
	whenBusy: DeliveryMode = "followUp",
): Promise<void> {
	const handle = await api.conversation(conversationId as never, context);
	if (!handle) return;
	await handle.submit(
		{ type: "input", content, whenBusy, requestId, onAbort: "keep" },
		context,
	);
}

export function createSwarmExtension(options: SwarmToolsOptions) {
	const { config, discord, log } = options;
	const github = defineTool({
		name: "github",
		description:
			"Work with GitHub through the `gh` CLI: list, read, create, comment on, close, and reopen issues; list, read, create, and squash-merge pull requests; read the shared GitHub Project (`project_list`, `project_view` with its fields and Status options, `project_items` with each item's Status), add an issue to it (`project_add`), and move an item's Status (`project_status`, e.g. Todo, In Progress, In Review, Done). `pr_create` moves linked issues (`Closes #N` in the body or explicit `issue`) to In Review, and `pr_merge`/`issue_close` move them to Done. `repo` is `owner/name` and defaults to the calling project's repository. `pr_merge` is refused for a project whose config has merge: false.",
		parameters: obj({
			action: str({ description: `One of: ${GITHUB_ACTIONS.join(", ")}.` }),
			repo: opt(str({ description: "Repository as owner/name. Defaults to the calling project's repository." })),
			number: opt(int({ description: "Issue or pull request number." })),
			title: opt(str({ description: "Title for issue_create or pr_create." })),
			body: opt(str({ description: "Markdown body for a new issue, a pull request, or a comment." })),
			labels: opt(str({ description: "Comma-separated labels for issue_create." })),
			head: opt(str({ description: "Source branch for pr_create." })),
			base: opt(str({ description: "Target branch for pr_create; defaults to the project's base branch." })),
			state: opt(str({ description: "Filter for issue_list or pr_list: open (default), closed, or all." })),
			limit: opt(int({ description: "Maximum rows for a list action (default 30; project_items defaults to 30, at most 1000)." })),
			projectOwner: opt(str({ description: "Owner of the shared GitHub Project." })),
			projectNumber: opt(int({ description: "Number of the shared GitHub Project." })),
			url: opt(str({ description: "Issue or pull request URL for project_add or project_status." })),
			status: opt(str({ description: "Status option to set with project_status, e.g. \"In Progress\" or \"In Review\"; also filters project_items by Status when given." })),
			issue: opt(int({ description: "Issue number linked to pr_create, pr_merge, or issue_close for the automatic board status change. pr_create/pr_merge also read closing keywords from the PR body." })),
			draft: opt(bool({ description: "Open the pull request as a draft." })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const state = await readState(api as unknown as StateReader, context).catch(() => undefined);
			const caller = state ? projectOfConversation(state, api.conversationId) : undefined;
			// A subagent acts for the project that delegated it: its conversation carries projectId.
			let project = caller;
			if (!project && state) {
				const info = await api.snapshot(SubagentDoc, api.conversationId, context).catch(() => undefined);
				if (info?.projectId) project = state.projects[info.projectId];
			}
			// A project acts on its own repository by default. The supervisor has none, so it must
			// say which one — never guess, since a wrong guess writes to the wrong repository.
			const repo = args.repo ?? project?.repo;
			if (!GITHUB_ACTIONS.includes(args.action as GithubAction)) {
				return failure(`Unknown action "${args.action}". Use one of: ${GITHUB_ACTIONS.join(", ")}.`);
			}
			try {
				const githubArgs = { ...args, action: args.action as GithubAction };
				return {
					output: [{ type: "text" as const, text: await runGithub(githubArgs, repo, project, state, config, log) }],
				};
			} catch (error) {
				return failure((error as Error).message);
			}
		},
	});

	const listProjects = defineTool({
		name: "list_projects",
		description:
			"List every registered project with its repository, working directory, base branch, GitHub Project, Discord channel, and conversation id.",
		parameters: obj({}),
		replay: "safe",
		execute: async (_args, api, context) => {
			const state = await readState(api as unknown as StateReader, context);
			const projects = projectList(state).map((project) => ({
				id: project.id,
				name: project.name,
				repo: project.repo,
				path: project.path,
				baseBranch: project.baseBranch,
				enabled: project.enabled !== false,
				merge: project.merge,
				recommendedParallelSubagents: project.recommendedParallelSubagents ?? 2,
				projectOwner: project.projectOwner,
				projectNumber: project.projectNumber,
				channelId: project.channelId,
				conversationId: project.conversationId,
			}));
			return { output: [{ type: "text" as const, text: asText(projects) }] };
		},
	});

	const addProject = defineTool({
		name: "add_project",
		description:
			"Supervisor only: register an existing repository directory as a project and start its agent. The directory must already exist on this machine; it is never cloned or moved. Projects cannot be removed.",
		parameters: obj({
			repo: str({ description: "Repository as owner/name." }),
			path: str({ description: "Absolute path of the project's existing checkout." }),
			id: opt(str({ description: "Short project id. Defaults to the repository name." })),
			name: opt(str({ description: "Display name. Defaults to the id." })),
			baseBranch: opt(str({ description: "Branch pull requests target (default main)." })),
			merge: opt(bool({ description: "Whether this project's agent may merge pull requests (default true)." })),
			recommendedParallelSubagents: opt(
				int({ description: "How many subagents the project's scheduler is advised to run at once (default 2)." }),
			),
			projectOwner: opt(str({ description: "Owner of the shared GitHub Project." })),
			projectNumber: opt(int({ description: "Number of the shared GitHub Project." })),
			channelId: opt(str({ description: "Discord channel that talks to this project." })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			if (api.conversationId !== SUPERVISOR_CONVERSATION) return failure("Only the supervisor registers projects.");
			const path = args.path.trim();
			if (!existsSync(path)) return failure(`No directory at ${path}. The path must already exist on this machine.`);
			const repo = args.repo.trim();
			if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return failure(`"${repo}" is not owner/name.`);
			const id = (args.id ?? repo.split("/")[1] ?? basename(path)).toLowerCase();
			if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) return failure(`Project id "${id}" must use lower-case letters, digits, "-" or "_".`);
			const configured = config.projects.find((project) => project.id === id);
			if (configured && !configured.enabled) {
				return failure(`Project "${id}" is disabled in config.yaml (enabled: false); enable it there before registering it.`);
			}
			if (args.recommendedParallelSubagents !== undefined && (!Number.isInteger(args.recommendedParallelSubagents) || args.recommendedParallelSubagents < 1)) {
				return failure("recommendedParallelSubagents must be an integer of 1 or more.");
			}

			const brief = `You now own ${repo}, checked out at ${path}. Your base branch is ${args.baseBranch ?? "main"}. Take stock: read the repository, list the open issues and pull requests, and review what the project needs. Then report what you found to the supervisor with send_message.`;
			let created: ProjectRecord;
			try {
				created = await api.commit(async (tx) => {
					const state = await stateIn(tx);
					if (state.projects[id]) throw new Error(`Project "${id}" already exists.`);
					const conversationId = await createProjectConversation(tx, config, path);
					const record: ProjectRecord = {
						id,
						name: args.name ?? id,
						repo,
						path,
						baseBranch: args.baseBranch ?? "main",
						enabled: true,
						merge: args.merge ?? true,
						recommendedParallelSubagents: args.recommendedParallelSubagents ?? 2,
						...(args.projectOwner ?? config.github.projectOwner
							? { projectOwner: args.projectOwner ?? config.github.projectOwner }
							: {}),
						...(args.projectNumber ?? config.github.projectNumber
							? { projectNumber: args.projectNumber ?? config.github.projectNumber }
							: {}),
						...(args.channelId ? { channelId: args.channelId } : {}),
						conversationId,
						createdAt: new Date().toISOString(),
					};
					state.projects[id] = record;
					return record;
				}, context);
			} catch (error) {
				return failure((error as Error).message);
			}

			await deliver(api, created.conversationId!, brief, context, `project-start:${created.id}`);
			log(`registered project ${created.id} (${repo}) at ${created.path}`);
			return {
				output: [
					{
						type: "text" as const,
						text: `Registered project "${created.id}" (${repo}) at ${created.path}${created.channelId ? `, Discord channel ${created.channelId}` : ""}. Its agent has started.`,
					},
				],
			};
		},
	});

	const sendMessage = defineTool({
		name: "send_message",
		description:
			'Message another agent. A project always reports to "supervisor"; only the supervisor may address a project id. Projects never talk to each other directly. `whenBusy` decides how the message meets a busy recipient: "followUp" (default) queues it after the current run answers; "steer" joins the run in flight at its next tool round.',
		parameters: obj({
			to: str({ description: "Recipient: \"supervisor\", or a project id when the supervisor sends." }),
			body: str({ description: "The message." }),
			whenBusy: opt(
				str({
					description:
						'How the message meets work in flight: "followUp" (default) queues it after the current run answers; "steer" joins the run in flight at its next tool round.',
				}),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const state = await readState(api as unknown as StateReader, context);
			const from = projectOfConversation(state, api.conversationId)?.id ?? SUPERVISOR;
			const to = args.to.trim();
			const mode = (args.whenBusy ?? "followUp").trim();
			if (!DELIVERY_MODES.includes(mode as DeliveryMode)) {
				return failure(`Unknown whenBusy "${mode}". Use one of: ${DELIVERY_MODES.join(", ")}.`);
			}
			const isSupervisor = from === SUPERVISOR;
			if (to === from) return failure("A message needs another recipient.");
			if (!isSupervisor && to !== SUPERVISOR) {
				return failure('A project reports to the supervisor: use to="supervisor". Projects never message each other directly.');
			}
			const target = to === SUPERVISOR ? undefined : state.projects[to];
			if (to !== SUPERVISOR && !target) {
				const known = projectList(state).map((project) => project.id).join(", ");
				return failure(`Unknown recipient "${to}". Known recipients: supervisor${known ? `, ${known}` : ""}.`);
			}
			if (target && !target.conversationId) return failure(`Project "${to}" has no conversation.`);
			if (target && target.enabled === false) return failure(`Project "${to}" is disabled in config.yaml (enabled: false) and does not run.`);

			const body = args.body;
			const destination = to === SUPERVISOR ? SUPERVISOR_CONVERSATION : target!.conversationId!;
			// The message is the delivery: it lands in the recipient's conversation as its own input,
			// so it survives a restart with the conversation instead of living in a second place.
			await deliver(api, destination, `Message from ${from}:\n\n${body}`, context, newId("msg"), mode as DeliveryMode);
			return { output: [{ type: "text" as const, text: `Message delivered to ${to} (${mode}).` }] };
		},
	});

	const notifyTool = defineTool({
		name: "notify",
		description:
			"Post to this agent's Discord channel: the supervisor's channel, or the project's own. Pass `kind` for the events the swarm reports in a fixed format — an issue resolved, a pull request merged, a project out of issues, a security fix, a breaking change — and leave it out for anything else a human should read now.",
		parameters: obj({
			message: str({ description: "The text to post. Numbers, links, and what landed." }),
			kind: opt(
				str({
					description: `One of: ${NOTICE_KINDS.join(", ")}. Chooses the notice's title and emoji.`,
				}),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			if (!discord) return failure("Discord is disabled in config.yaml.");
			const state = await readState(api as unknown as StateReader, context);
			const channelId = channelOf(config, state, api.conversationId);
			if (!channelId) return failure("This agent has no Discord channel configured.");
			const kind = args.kind?.trim();
			if (kind !== undefined && !NOTICE_KINDS.includes(kind as Notice["kind"])) {
				return failure(`Unknown notice kind "${kind}". Use one of: ${NOTICE_KINDS.join(", ")}.`);
			}
			const project = projectOfConversation(state, api.conversationId)?.name ?? SUPERVISOR;
			try {
				if (kind !== undefined) {
					await postNotice(discord, channelId, { kind: kind as Notice["kind"], project, detail: args.message }, log);
				} else {
					await postToDiscord(discord, channelId, args.message);
				}
				return { output: [{ type: "text" as const, text: `Posted to Discord channel ${channelId}.` }] };
			} catch (error) {
				if (error instanceof DiscordError) return failure(error.message);
				throw error;
			}
		},
	});

	type SubagentRunState = { phase: "spawn" } | { phase: "wait"; childId: number };

	/** Make sure the subagent conversation and its title document exist for this anchor task. */
	async function ensureSubagent(
		tx: Tx,
		input: {
			anchorTaskId: number;
			parentConversationId: number;
			title?: string;
			config: SwarmConfig;
			remove: readonly ToolRegistration[];
			/** A conversation created by the old foreground delegate before a restart. */
			existingChildId?: number;
		},
	): Promise<number> {
		// Read state and the ownership index before writing anything in this transaction.
		const state = await stateIn(tx);
		const project = Object.values(state.projects).find((candidate) => Number(candidate.conversationId) === input.parentConversationId);
		const existing = (await tx.scanConversations({ ownerTaskId: input.anchorTaskId as never }, 1)).items[0];
		const childId = input.existingChildId !== undefined
			? input.existingChildId
			: existing
				? Number(existing.id)
				: Number((await tx.createConversation({ ownership: { kind: "task", taskId: input.anchorTaskId as never } })).id);
		if (existing === undefined && input.existingChildId === undefined) {
			await configureSubagent(tx, input.config, childId, input.remove);
		}
		const info = await tx.doc(SubagentDoc, childId as never);
		if (!info.createdAt) {
			const now = nowIso();
			info.version = 1;
			if (input.title !== undefined) info.title = input.title;
			info.taskId = input.anchorTaskId;
			info.parentKind = project ? "project" : input.parentConversationId === Number(SUPERVISOR_CONVERSATION) ? "supervisor" : "project";
			if (project) info.projectId = project.id;
			info.createdAt = now;
			info.updatedAt = now;
		} else if (input.title !== undefined && !info.title) {
			info.title = input.title;
			info.updatedAt = nowIso();
		}
		return childId;
	}

	// A background anchor task owns the subagent conversation, so the parent conversation can go
	// idle while the subagent works. Its answer is posted back as a follow-up input.
	const subagentTask = defineTask<
		{ parentConversationId: number; task: string; title?: string; childId?: number; requestId?: string },
		SubagentRunState,
		null,
		object
	>({
		name: SUBAGENT_TASK_KIND,
		version: 1,
		initial: () => ({ phase: "spawn" }),
		phases: {
			spawn: async (task, runtime, context) => {
				const title = task.input.title ?? deriveTitle(task.input.task, Number(runtime.taskId));
				await runtime.commit(async (tx) => {
					const childId = await ensureSubagent(tx, {
						anchorTaskId: Number(runtime.taskId),
						parentConversationId: task.input.parentConversationId,
						title,
						config,
						remove: [delegate],
						...(task.input.childId !== undefined ? { existingChildId: task.input.childId } : {}),
					});
					return { status: "running", checkpoint: { phase: "wait", childId } };
				}, context);
			},
			wait: async (task, runtime, context) => {
				const childId = task.state.checkpoint.childId;
				const harness = options.harness();
				const child = await harness.conversation(childId as never, context);
				if (!child) {
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
					return;
				}
				const submission = await child.submit(
					{
						type: "input",
						content: task.input.task,
						requestId: task.input.requestId ?? `subagent:${runtime.taskId}`,
						onAbort: "keep",
					},
					context,
				);
				const settled = await submission.wait(context);
				const title = task.input.title !== undefined ? `"${task.input.title}" ` : "";
				let report: string;
				if (settled.status === "done") {
					const answer = settled.answer === undefined ? "" : await answerOf(harness, childId, settled.answer, context);
					report =
						`Subagent ${title}(conversation ${childId}) finished.` +
						`\n\n${answer || "(the subagent answered nothing)"}`;
				} else {
					const why = await runFailureOf(harness, childId, context);
					report = `Subagent ${title}(conversation ${childId}) ended without an answer${why ? `: ${why}` : "."}`;
				}
				const parent = await harness.conversation(task.input.parentConversationId as never, context);
				if (parent) {
					await parent.submit(
						{ type: "input", content: report, whenBusy: "followUp", requestId: `subagent-report:${runtime.taskId}`, onAbort: "keep" },
						context,
					);
				}
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});

	const delegate: ToolRegistration = defineTool({
		name: "delegate",
		description:
			"Start a subagent on one self-contained task in the background and return at once. The subagent shares this working directory and tools but cannot delegate further. Its answer is sent back to this conversation later as a new message when it finishes, so end your turn after launching instead of waiting or polling. `title` is REQUIRED: a short English label (10 characters or less recommended, 30 max, e.g. \"issue #12\", \"issue scan\", \"title edit\") so people can see what the subagent is doing; a call without it fails. Rename it later with set_title. `issue` is the issue number this task works on: before the subagent starts, the swarm puts the issue on the shared GitHub Project and moves its Status to In Progress; if that fails and `board.enforce` is true, the call fails instead of starting.",
		parameters: obj({
			title: str({
				description: "REQUIRED short English label for people: 10 characters or less recommended, 30 max. Examples: \"issue #12\", \"issue scan\", \"title edit\".",
			}),
			task: str({
				description: "A complete brief: the goal, the constraints, the files or commands that matter, and what to report back.",
			}),
			issue: opt(int({
				description: "Issue number in the project's repository that this task implements. Required for RUNNER work on an issue: the swarm adds it to the shared GitHub Project and sets Status to In Progress before starting the subagent.",
			})),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const normalized = normalizeTitle(args.title);
			if (!normalized.ok) return failure(normalized.error);
			if (normalized.title === undefined) {
				return failure(
					"title is required for delegate: pass a short English label (10 characters or less recommended, 30 max, e.g. \"issue #12\", \"issue scan\").",
				);
			}
			const title = normalized.title;
			const state = await readState(api as unknown as StateReader, context).catch(() => undefined);
			const caller = state ? projectOfConversation(state, api.conversationId) : undefined;
			const inferred = /^\s*issue\s+#(\d+)\b/i.exec(title)?.[1];
			const issueNumber = args.issue ?? (inferred !== undefined ? Number(inferred) : undefined);
			let boardLine = "";
			if (issueNumber !== undefined) {
				if (!Number.isInteger(issueNumber) || issueNumber < 1) return failure("issue must be an issue number of 1 or more.");
				if (!caller) return failure("`issue` is only accepted from a project agent: it has the repository and shared board.");
				const url = issueUrl(caller.repo, issueNumber);
				try {
					const target = boardTargetFor(caller, config);
					if (!target) throw new Error("This action needs `projectOwner` and `projectNumber` (or `github.*` in config.yaml).");
					const moved = await setProjectStatus(target.owner, target.number, url, config.board.statuses.inProgress, caller.path, {
						addIfMissing: true,
					});
					boardLine = `\n${moved}`;
				} catch (error) {
					const message = `Could not move ${url} to "${config.board.statuses.inProgress}" on the project board: ${(error as Error).message}`;
					if (config.board.enforce) {
						return failure(`${message}. Fix the board (or set board.enforce: false in config.yaml) before delegating this issue.`);
					}
					log(message);
					boardLine = `\nWarning: ${message}.`;
				}
			} else if (caller && !/\b(?:scan|audit|triage|survey|verify|verification)\b/i.test(title)) {
				boardLine = `\nNote: no \`issue\` number was passed, so the board Status was not set to "${config.board.statuses.inProgress}". Pass \`issue\` when delegating work on an open issue.`;
			}
			const parentConversationId = Number(api.conversationId);
			// A call that was in flight during the upgrade from the old foreground delegate already
			// has a child conversation owned by this tool task; adopt it instead of starting a second.
			const legacyChildId = await api.commit(async (tx) => {
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				return existing ? Number(existing.id) : undefined;
			}, context);
			const anchorId = await api.createTask(
				subagentTask,
				{
					parentConversationId,
					task: args.task,
					title,
					...(legacyChildId !== undefined ? { childId: legacyChildId, requestId: `subagent:${api.taskId}` } : {}),
				},
				{ ownership: { kind: "conversation" }, background: true, key: "delegate" },
				context,
			);
			const childId = await api.commit(
				(tx) =>
					ensureSubagent(tx, {
						anchorTaskId: Number(anchorId),
						parentConversationId,
						title,
						config,
						remove: [delegate],
						...(legacyChildId !== undefined ? { existingChildId: legacyChildId } : {}),
					}),
				context,
			);
			await api.details({ conversationId: childId, taskId: Number(anchorId), ...(title ? { title } : {}) }, context);
			const label = title !== undefined ? `"${title}"` : `conversation ${childId}`;
			return {
				output: [
					{
						type: "text" as const,
						text: `Started subagent ${label} (conversation ${childId}) in the background. Its answer will arrive as a new message when it finishes; end your turn or do other work now — do not wait or poll.${boardLine}`,
					},
				],
			};
		},
	});

	const listSubagents = defineTool({
		name: "list_subagents",
		description:
			"List the subagent conversations this agent delegated, with each one's conversation id, task id, title, and whether it is busy. Use the conversation id with set_title to rename one.",
		parameters: obj({}),
		structuredOutputSchema: arr(
			obj({
				conversationId: num(),
				taskId: opt(num()),
				title: str(),
				busy: bool(),
			}),
		),
		replay: "safe",
		execute: async (_args, api, context) => {
			const harness = options.harness();
			const conversations = await harness.commit(async (tx) => {
				const items = [];
				let cursor: Parameters<typeof tx.scanConversations>[2];
				for (;;) {
					const page = await tx.scanConversations({ ownerConversationId: api.conversationId }, 200, cursor);
					items.push(...page.items);
					if (page.next === undefined) return items;
					cursor = page.next;
				}
			}, context);
			const inspection = await harness.inspect(context);
			const busy = new Set<number>();
			for (const task of inspection.tasks) {
				if (task.state.kind === "running" || task.state.kind === "waiting") busy.add(Number(task.record.conversationId));
			}
			const rows: { conversationId: number; taskId?: number; title: string; busy: boolean }[] = [];
			for (const conversation of conversations) {
				const info = await api.snapshot(SubagentDoc, conversation.id, context);
				const taskId = conversation.owner?.taskId !== undefined ? Number(conversation.owner.taskId) : undefined;
				let title = info?.title ?? "";
				if (title === "") {
					const anchorId = info?.taskId ?? taskId;
					const brief = await options.harness().commit(async (tx) => {
						const record = anchorId !== undefined ? await tx.task(anchorId as never) : undefined;
						const input = record?.input as { task?: unknown } | undefined;
						return typeof input?.task === "string" ? input.task : undefined;
					}, context);
					title = deriveTitle(brief, anchorId ?? Number(conversation.id));
				}
				rows.push({
					conversationId: Number(conversation.id),
					...(taskId !== undefined ? { taskId } : {}),
					title,
					busy: busy.has(Number(conversation.id)),
				});
			}
			return { output: [{ type: "text" as const, text: asText(rows) }], structuredOutput: rows };
		},
	});

	const setTitle = defineTool({
		name: "set_title",
		description:
			"Change a subagent's short English title. Omit `conversationId` to rename yourself (a subagent relabeling its own work); pass a subagent's conversation id from list_subagents to rename one this agent delegated. 10 characters or less recommended, 30 max (e.g. \"issue #12\", \"title edit\").",
		parameters: obj({
			title: str({ description: "New short English title: 10 characters or less recommended, 30 max." }),
			conversationId: opt(int({ description: "Conversation id of a subagent this agent delegated; omit to rename yourself." })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const normalized = normalizeTitle(args.title);
			if (!normalized.ok) return failure(normalized.error);
			if (normalized.title === undefined) return failure("title is required and must not be empty.");
			const targetId = args.conversationId ?? Number(api.conversationId);
			const record = await options.harness().commit(async (tx) => tx.conversation(targetId as never), context);
			if (!record) return failure(`No conversation ${targetId}.`);
			if (args.conversationId !== undefined) {
				const owner = record.owner ? Number(record.owner.conversationId) : undefined;
				if (owner !== Number(api.conversationId)) {
					return failure(`Conversation ${targetId} is not a subagent delegated by this agent (see list_subagents).`);
				}
			}
			const existing = await api.snapshot(SubagentDoc, targetId as never, context);
			if (!existing) {
				return failure(
					args.conversationId === undefined
						? "Only a subagent conversation has a title to change."
						: `Conversation ${targetId} is not a subagent.`,
				);
			}
			const now = nowIso();
			await api.commit(async (tx) => {
				const info = await tx.doc(SubagentDoc, targetId as never);
				info.title = normalized.title;
				info.updatedAt = now;
			}, context);
			return { output: [{ type: "text" as const, text: `Title of conversation ${targetId} set to "${normalized.title}".` }] };
		},
	});

	return defineExtension({
		name: "swarm",
		tasks: [subagentTask],
		namespace: {
			name: "swarm",
			description: "GitHub, project registry, agent messaging, Discord notifications, and delegation.",
			instructions:
				"Every action a script takes on GitHub goes through `tools.github()`. Report to the supervisor with `tools.send_message()`. Post anything a human must read now with `tools.notify()`.",
		},
		tools: [github, listProjects, addProject, sendMessage, notifyTool, delegate, listSubagents, setTitle],
	});
}

/** Text of the assistant entry an answered submission pointed at. */
export async function answerOf(
	harness: Harness,
	conversationId: number,
	entryId: number,
	context: Context,
): Promise<string> {
	const handle = await harness.conversation(conversationId as never, context);
	if (!handle) return "";
	const page = await handle.entries(
		{ minEntryId: entryId as never, maxEntryId: entryId as never },
		1,
		undefined,
		context,
	);
	const entry = page.items[0];
	if (!entry) return "";
	const messages = (entry.model ?? []) as unknown as { role: string; content?: { type: string; text?: string }[] }[];
	return messages
		.filter((message) => message.role === "assistant")
		.flatMap((message) => message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n")
		.trim();
}

/** Why a run in `conversationId` ended without an answer, if it did. */
async function runFailureOf(harness: Harness, conversationId: number, context: Context): Promise<string | undefined> {
	const { LiveDoc } = await import("@earendil-works/pi-durable");
	const live = await harness.snapshot(LiveDoc, conversationId as never, context);
	const failure = live?.runFailure;
	if (!failure) return undefined;
	return failure.detail ?? failure.reason;
}

async function runGithub(
	args: GithubArgs,
	repo: string | undefined,
	project: ProjectRecord | undefined,
	state: SwarmState | undefined,
	config: SwarmConfig,
	log: (message: string) => void,
): Promise<string> {
	const needsRepo = !PROJECT_ACTIONS.includes(args.action);
	if (needsRepo && !repo) throw new Error("This action needs `repo` as owner/name.");
	const repoArgs = repo ? ["--repo", repo] : [];
	const cwd = project?.path;

	switch (args.action) {
		case "issue_list":
			return asText(
				JSON.parse(
					await runCommand(
						"gh",
						["issue", "list", ...repoArgs, "--state", args.state ?? "open", "--json", "number,title,labels,state,assignees,updatedAt,url", "--limit", String(args.limit ?? 30)],
						{ cwd },
					),
				),
			);
		case "issue_view":
			requireNumber(args, "issue_view");
			return asText(
				JSON.parse(
					await runCommand("gh", ["issue", "view", String(args.number), ...repoArgs, "--json", "number,title,body,state,labels,assignees,comments,url,createdAt,updatedAt"], { cwd }),
				),
			);
		case "issue_create": {
			if (!args.title) throw new Error("issue_create needs `title`.");
			const cliArgs = ["issue", "create", ...repoArgs, "--title", args.title, "--body-file", "-"];
			if (args.labels) cliArgs.push("--label", args.labels);
			const created = (await runCommand("gh", cliArgs, { cwd, input: args.body ?? "" })).trim();
			// Every issue the swarm opens belongs on the shared board: add it now, idempotently (a
			// GitHub auto-add workflow may already have put it there). A board failure is a warning,
			// not an error — the issue itself exists.
			const target = boardTargetFor(project, config);
			if (!target) return created;
			try {
				await ensureBoardItem(target.owner, target.number, created, cwd);
				return `${created}\nAdded to project ${target.owner}/${target.number}.`;
			} catch (error) {
				const warning = `board warning (issue_create): ${(error as Error).message}`;
				log(warning);
				return `${created}\n${warning}`;
			}
		}
		case "issue_comment":
			requireNumber(args, "issue_comment");
			if (!args.body) throw new Error("issue_comment needs `body`.");
			return (await runCommand("gh", ["issue", "comment", String(args.number), ...repoArgs, "--body-file", "-"], { cwd, input: args.body })).trim();
		case "issue_close": {
			requireNumber(args, "issue_close");
			if (args.body) await runCommand("gh", ["issue", "comment", String(args.number), ...repoArgs, "--body-file", "-"], { cwd, input: args.body });
			await runCommand("gh", ["issue", "close", String(args.number), ...repoArgs], { cwd });
			const urls = repo ? [issueUrl(repo, args.number!)] : [];
			const note = await applyStatusToIssues(config, project, urls, "done", cwd, log, "issue_close");
			return `Closed issue #${args.number}.${note}`;
		}
		case "issue_reopen":
			requireNumber(args, "issue_reopen");
			await runCommand("gh", ["issue", "reopen", String(args.number), ...repoArgs], { cwd });
			return `Reopened issue #${args.number}.`;
		case "pr_list":
			return asText(
				JSON.parse(
					await runCommand(
						"gh",
						["pr", "list", ...repoArgs, "--state", args.state ?? "open", "--json", "number,title,headRefName,baseRefName,mergeable,url", "--limit", String(args.limit ?? 30)],
						{ cwd },
					),
				),
			);
		case "pr_view":
			requireNumber(args, "pr_view");
			return asText(
				JSON.parse(
					await runCommand(
						"gh",
						["pr", "view", String(args.number), ...repoArgs, "--json", "number,title,body,state,headRefName,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,url"],
						{ cwd },
					),
				),
			);
		case "pr_create": {
			if (!args.title) throw new Error("pr_create needs `title`.");
			if (!args.head) throw new Error("pr_create needs `head`.");
			const base = args.base ?? project?.baseBranch ?? "main";
			const cliArgs = ["pr", "create", ...repoArgs, "--title", args.title, "--body-file", "-", "--head", args.head, "--base", base];
			if (args.draft) cliArgs.push("--draft");
			const created = (await runCommand("gh", cliArgs, { cwd, input: args.body ?? "" })).trim();
			const urls = new Map<string, string>();
			if (args.issue !== undefined && repo) {
				const url = issueUrl(repo, args.issue);
				urls.set(url.toLowerCase(), url);
			}
			if (repo) {
				for (const url of closingIssueUrls(args.body ?? "", repo)) urls.set(url.toLowerCase(), url);
			}
			const note = await applyStatusToIssues(config, project, [...urls.values()], "inReview", cwd, log, "pr_create");
			return `${created}${note}`;
		}
		case "pr_merge": {
			requireNumber(args, "pr_merge");
			// Merge permission is a per-project flag; a project with merge: false gets its pull
			// requests opened and reviewed, and a human merges them.
			const target = state ? projectList(state).find((project) => project.repo.toLowerCase() === (repo ?? "").toLowerCase()) : undefined;
			if (target && target.merge === false) {
				throw new Error(`Merging is disabled for ${target.repo} (merge: false). Open the pull request and report; a human merges.`);
			}
			await runCommand("gh", ["pr", "merge", String(args.number), ...repoArgs, "--squash", "--delete-branch"], { cwd });
			// The worktree the change was built in has done its job. A dirty one is kept.
			if (project) {
				try {
					const view = JSON.parse(
						await runCommand("gh", ["pr", "view", String(args.number), ...repoArgs, "--json", "headRefName"], { cwd }),
					) as { headRefName?: string };
					if (view.headRefName) {
						const removed = await removeMergedWorktrees(project.path, new Set([view.headRefName]), runCommand, log);
						if (removed.length > 0) log(`pr_merge: removed worktree ${removed.join(", ")}`);
					}
				} catch (error) {
					log(`pr_merge: worktree cleanup failed for #${args.number}: ${(error as Error).message}`);
				}
			}
			let urls: string[] = [];
			try {
				if (args.issue !== undefined && repo) {
					urls = [issueUrl(repo, args.issue)];
				} else if (repo) {
					const view = JSON.parse(
						await runCommand("gh", ["pr", "view", String(args.number), ...repoArgs, "--json", "url,body"], { cwd }),
					) as { url?: string; body?: string };
					const found = new Map<string, string>();
					for (const url of closingIssueUrls(view.body ?? "", repo)) found.set(url.toLowerCase(), url);
					// The PR sidebar can link closing issues without a keyword in the body; ask GitHub.
					if (view.url) {
						try {
							const raw = await runCommand(
								"gh",
								[
									"api",
									"graphql",
									"-f",
									`query=query($url: URI!) { resource(url: $url) { ... on PullRequest { closingIssuesReferences(first: 20) { nodes { url number } } } } }`,
									"-F",
									`url=${view.url}`,
								],
								{ cwd },
							);
							const data = JSON.parse(raw) as {
								data?: { resource?: { closingIssuesReferences?: { nodes?: { url?: string }[] } } };
							};
							for (const node of data.data?.resource?.closingIssuesReferences?.nodes ?? []) {
								if (typeof node.url === "string" && node.url !== "") found.set(node.url.toLowerCase(), node.url);
							}
						} catch (error) {
							log(`pr_merge: closingIssuesReferences query failed for #${args.number}: ${(error as Error).message}`);
						}
					}
					urls = [...found.values()];
				}
			} catch (error) {
				log(`pr_merge: could not read linked issues for #${args.number}: ${(error as Error).message}`);
			}
			const note = await applyStatusToIssues(config, project, urls, "done", cwd, log, "pr_merge");
			return `Merged pull request #${args.number}.${note}`;
		}
		case "project_list": {
			const owner = args.projectOwner ?? project?.projectOwner ?? config.github.projectOwner;
			if (!owner) throw new Error("project_list needs `projectOwner` (or github.projectOwner in config.yaml).");
			return asText(
				JSON.parse(
					await runCommand(
						"gh",
						["project", "list", "--owner", owner, "--format", "json", "--limit", String(args.limit ?? 30)],
						{ cwd },
					),
				),
			);
		}
		case "project_view": {
			const { owner, number } = projectTarget(args, project, config);
			const view = JSON.parse(
				await runCommand("gh", ["project", "view", String(number), "--owner", owner, "--format", "json"], { cwd }),
			) as Record<string, unknown>;
			const fields = JSON.parse(
				await runCommand(
					"gh",
					["project", "field-list", String(number), "--owner", owner, "--format", "json", "--limit", "100"],
					{ cwd },
				),
			) as { fields?: unknown[] };
			return asText({ ...view, fields: fields.fields ?? [] });
		}
		case "project_items": {
			const { owner, number } = projectTarget(args, project, config);
			const limit = Math.min(Math.max(args.limit ?? 30, 1), 1000);
			const list = JSON.parse(
				await runCommand(
					"gh",
					["project", "item-list", String(number), "--owner", owner, "--format", "json", "--limit", String(limit)],
					{ cwd },
				),
			) as { items?: BoardItem[]; totalCount?: number };
			const items = Array.isArray(list.items) ? list.items : [];
			const wanted = args.status?.trim().toLowerCase();
			const filtered = wanted ? items.filter((item) => boardItemStatus(item)?.trim().toLowerCase() === wanted) : items;
			return asText({ ...list, items: filtered, shownCount: filtered.length });
		}
		case "project_add": {
			if (!args.url) throw new Error("project_add needs `url`.");
			const { owner, number } = projectTarget(args, project, config);
			await runCommand("gh", ["project", "item-add", String(number), "--owner", owner, "--url", args.url], { cwd });
			boardItemCache.delete(boardItemKey(owner, number, args.url));
			return `Added ${args.url} to project ${owner}/${number}.`;
		}
		case "project_status": {
			if (!args.url) throw new Error("project_status needs `url`.");
			if (!args.status) throw new Error("project_status needs `status`.");
			const { owner, number } = projectTarget(args, project, config);
			return await setProjectStatus(owner, number, args.url, args.status, cwd);
		}
		case "repo_view":
			return asText(JSON.parse(await runCommand("gh", ["repo", "view", repo!, "--json", "nameWithOwner,defaultBranchRef,description,isPrivate"], { cwd })));
		default:
			throw new Error(`Unsupported action "${String(args.action)}".`);
	}
}

/** One item as `gh project item-list --format json` renders it (shape varies by gh version). */
export interface BoardItem {
	id?: string;
	title?: string;
	status?: string | { name?: string };
	fieldValues?: { field?: { name?: string }; name?: string; value?: unknown }[];
}

/** The Status of a board item, across the shapes `gh project item-list` has used. */
export function boardItemStatus(item: BoardItem): string | undefined {
	if (typeof item.status === "string") return item.status;
	if (item.status && typeof item.status === "object" && typeof item.status.name === "string") return item.status.name;
	const entry = item.fieldValues?.find((candidate) => candidate.field?.name?.trim().toLowerCase() === "status");
	if (!entry) return undefined;
	if (typeof entry.name === "string") return entry.name;
	const value = entry.value;
	if (typeof value === "string") return value;
	if (value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string") {
		return (value as { name: string }).name;
	}
	return undefined;
}

/** The shared GitHub Project an action targets: explicit arguments, else the project, else config. */
function projectTarget(
	args: GithubArgs,
	project: ProjectRecord | undefined,
	config: SwarmConfig,
): { owner: string; number: number } {
	const number = args.projectNumber ?? project?.projectNumber ?? config.github.projectNumber;
	const owner = args.projectOwner ?? project?.projectOwner ?? config.github.projectOwner;
	if (number === undefined || !owner) throw new Error("This action needs `projectOwner` and `projectNumber` (or `github.*` in config.yaml).");
	return { owner, number };
}

/** The board target for a project's automatic transitions: project settings, else config. */
function boardTargetFor(
	project: ProjectRecord | undefined,
	config: SwarmConfig,
): { owner: string; number: number } | undefined {
	const number = project?.projectNumber ?? config.github.projectNumber;
	const owner = project?.projectOwner ?? config.github.projectOwner;
	return owner !== undefined && number !== undefined ? { owner, number } : undefined;
}

/** Move an issue to one of the configured board statuses, adding it to the board if missing. */
async function moveIssueStatus(
	config: SwarmConfig,
	project: ProjectRecord | undefined,
	url: string,
	statusKey: keyof SwarmConfig["board"]["statuses"],
	cwd: string | undefined,
): Promise<string> {
	const target = boardTargetFor(project, config);
	if (!target) throw new Error("This action needs `projectOwner` and `projectNumber` (or `github.*` in config.yaml).");
	return await setProjectStatus(target.owner, target.number, url, config.board.statuses[statusKey], cwd, { addIfMissing: true });
}

/** Apply a board status transition to every linked issue; failures become warnings, not errors. */
async function applyStatusToIssues(
	config: SwarmConfig,
	project: ProjectRecord | undefined,
	urls: readonly string[],
	statusKey: keyof SwarmConfig["board"]["statuses"],
	cwd: string | undefined,
	log: (message: string) => void,
	label: string,
): Promise<string> {
	const lines: string[] = [];
	for (const url of urls) {
		try {
			lines.push(await moveIssueStatus(config, project, url, statusKey, cwd));
		} catch (error) {
			const warning = `board warning (${label}): ${(error as Error).message}`;
			log(warning);
			lines.push(warning);
		}
	}
	return lines.length > 0 ? `\n${lines.join("\n")}` : "";
}

interface BoardMeta {
	projectId: string;
	fieldId: string;
	options: { id: string; name: string }[];
}

const BOARD_META_TTL_MS = 10 * 60_000;
const boardMetaCache = new Map<string, { at: number; meta: BoardMeta }>();

/**
 * One GraphQL query for the project id and its Status field/options. The `gh project view` and
 * `gh project field-list` commands would each resolve the owner type with an extra request, and
 * GraphQL points are the scarce resource here.
 */
const BOARD_META_QUERY = `query($login: String!, $number: Int!) { repositoryOwner(login: $login) { ... on ProjectV2Owner { projectV2(number: $number) { id field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } } } } }`;

/** Resolve the project id and Status field/options, cached briefly to keep transitions fast. */
async function boardMeta(owner: string, number: number, cwd: string | undefined): Promise<BoardMeta> {
	const key = `${owner}/${number}`;
	const cached = boardMetaCache.get(key);
	if (cached && Date.now() - cached.at < BOARD_META_TTL_MS) return cached.meta;
	const raw = await runCommand(
		"gh",
		["api", "graphql", "-f", `query=${BOARD_META_QUERY}`, "-F", `login=${owner}`, "-F", `number=${number}`],
		{ cwd },
	);
	const parsed = JSON.parse(raw) as {
		data?: {
			repositoryOwner?: {
				projectV2?: { id?: string; field?: { id?: string; options?: { id?: string; name?: string }[] } };
			};
		};
	};
	const project = parsed.data?.repositoryOwner?.projectV2;
	if (!project?.id) throw new Error(`project ${owner}/${number} was not found or is not visible.`);
	const field = project.field;
	if (!field?.id) throw new Error(`project ${owner}/${number} has no Status field.`);
	const meta: BoardMeta = {
		projectId: project.id,
		fieldId: field.id,
		options: (field.options ?? []).flatMap((option) =>
			option.id && option.name ? [{ id: option.id, name: option.name }] : [],
		),
	};
	boardMetaCache.set(key, { at: Date.now(), meta });
	return meta;
}

/** A board item as the URL query below returns it. */
export interface BoardItemRef {
	id: string;
	status?: string;
}

/** The project's item for one issue/PR URL, picked out of the URL query's response. */
export function selectBoardItem(
	response: unknown,
	projectId: string,
): BoardItemRef | undefined {
	const nodes = (response as {
		data?: {
			resource?: {
				projectItems?: {
					nodes?: { id?: string; project?: { id?: string }; fieldValueByName?: { name?: string } | null }[];
				};
			};
		};
	})?.data?.resource?.projectItems?.nodes;
	const node = (nodes ?? []).find((candidate) => typeof candidate.id === "string" && candidate.project?.id === projectId);
	if (!node?.id) return undefined;
	const status = node.fieldValueByName?.name;
	return { id: node.id, ...(typeof status === "string" ? { status } : {}) };
}

/**
 * One small query for the item an issue or PR has on a project: by URL, filtered to the project,
 * with its current Status. This replaces `gh project item-list --limit 1000`, whose full-board
 * scan cost hundreds of GraphQL points on every transition.
 */
const BOARD_ITEM_QUERY = `query($url: URI!) { resource(url: $url) { ... on Issue { projectItems(first: 50) { nodes { id project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } ... on PullRequest { projectItems(first: 50) { nodes { id project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } }`;

const BOARD_ITEM_TTL_MS = 60_000;
const boardItemCache = new Map<string, { at: number; item: BoardItemRef | undefined }>();

function boardItemKey(owner: string, number: number, url: string): string {
	return `${owner}/${number}:${url.trim().replace(/\/$/, "").toLowerCase()}`;
}

async function findBoardItem(
	owner: string,
	number: number,
	url: string,
	cwd: string | undefined,
): Promise<BoardItemRef | undefined> {
	const key = boardItemKey(owner, number, url);
	const cached = boardItemCache.get(key);
	if (cached && Date.now() - cached.at < BOARD_ITEM_TTL_MS) return cached.item;
	const meta = await boardMeta(owner, number, cwd);
	const raw = await runCommand("gh", ["api", "graphql", "-f", `query=${BOARD_ITEM_QUERY}`, "-F", `url=${url}`], { cwd });
	const item = selectBoardItem(JSON.parse(raw), meta.projectId);
	boardItemCache.set(key, { at: Date.now(), item });
	return item;
}

/** Add the issue to the board when it is missing and return its item id. */
async function ensureBoardItem(owner: string, number: number, url: string, cwd: string | undefined): Promise<string> {
	const found = await findBoardItem(owner, number, url, cwd);
	if (found) return found.id;
	await runCommand("gh", ["project", "item-add", String(number), "--owner", owner, "--url", url], { cwd });
	boardItemCache.delete(boardItemKey(owner, number, url));
	for (let attempt = 0; attempt < 2; attempt++) {
		if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300));
		const item = await findBoardItem(owner, number, url, cwd);
		if (item) return item.id;
	}
	throw new Error(`${url} was added to project ${owner}/${number} but its item id could not be found.`);
}

/**
 * Move an issue or pull request on the shared GitHub Project to a Status option. `gh project
 * item-edit` wants four GraphQL ids: the project id and Status field/options come from one small
 * query (`boardMeta`, cached), and the item id and its current Status from one query by URL
 * (`findBoardItem`, cached). `addIfMissing` puts an issue on the board first; an item already in
 * the target Status is left alone.
 */
async function setProjectStatus(
	owner: string,
	number: number,
	url: string,
	status: string,
	cwd: string | undefined,
	options: { addIfMissing?: boolean } = {},
): Promise<string> {
	const meta = await boardMeta(owner, number, cwd);
	const option = meta.options.find((candidate) => candidate.name.trim().toLowerCase() === status.trim().toLowerCase());
	if (!option) {
		const known = meta.options.map((candidate) => candidate.name).join(", ");
		throw new Error(`project ${owner}/${number} has no Status "${status}" (available: ${known}).`);
	}
	let itemId: string;
	if (options.addIfMissing) {
		itemId = await ensureBoardItem(owner, number, url, cwd);
	} else {
		const item = await findBoardItem(owner, number, url, cwd);
		if (!item) throw new Error(`${url} is not on project ${owner}/${number}; add it with project_add first.`);
		if (item.status?.trim().toLowerCase() === option.name.trim().toLowerCase()) {
			return `${url} is already "${option.name}" on project ${owner}/${number}.`;
		}
		itemId = item.id;
	}
	await runCommand(
		"gh",
		[
			"project",
			"item-edit",
			"--id",
			itemId,
			"--project-id",
			meta.projectId,
			"--field-id",
			meta.fieldId,
			"--single-select-option-id",
			option.id,
		],
		{ cwd },
	);
	boardItemCache.set(boardItemKey(owner, number, url), { at: Date.now(), item: { id: itemId, status: option.name } });
	return `Set ${url} to "${option.name}" on project ${owner}/${number}.`;
}

function requireNumber(args: GithubArgs, action: string): void {
	if (args.number === undefined) throw new Error(`${action} needs \`number\`.`);
}

/** A fresh id, exposed for callers that need one for a request id. */
export { newId };
