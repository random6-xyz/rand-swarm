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
import { ROOT_CONVERSATION_ID, defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Harness, ToolExecutionApi } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { SwarmConfig } from "./config.ts";
import { DiscordError, notify as postToDiscord, postNotice, type Notice } from "./discord.ts";
import type { Discord } from "./discord.ts";
import { configureSubagent, createProjectConversation } from "./provision.ts";
import {
	SUPERVISOR,
	newId,
	projectList,
	readState,
	stateIn,
	type ProjectRecord,
	type SwarmState,
} from "./state.ts";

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
				reject(new CommandError(`${command} ${args.join(" ")} exited ${code}: ${detail}`, code ?? 1, stderr));
			}
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.input ?? "");
	});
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
	"project_add",
	"project_status",
	"repo_view",
] as const;

type GithubAction = (typeof GITHUB_ACTIONS)[number];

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

/** Submit a message to another agent's conversation as a follow-up. */
async function deliver(
	api: Pick<ToolExecutionApi, "conversation">,
	conversationId: number,
	content: string,
	context: Context,
	requestId: string,
): Promise<void> {
	const handle = await api.conversation(conversationId as never, context);
	if (!handle) return;
	await handle.submit(
		{ type: "input", content, whenBusy: "followUp", requestId, onAbort: "keep" },
		context,
	);
}

export function createSwarmExtension(options: SwarmToolsOptions) {
	const { config, discord, log } = options;
	const github = defineTool({
		name: "github",
		description:
			"Work with GitHub through the `gh` CLI: list, read, create, comment on, close, and reopen issues; list, read, create, and squash-merge pull requests; add an issue to the shared GitHub Project (`project_add`) and move its Status (`project_status`, e.g. Todo, In Progress, In Review, Done). `repo` is `owner/name` and defaults to the calling project's repository. `pr_merge` is refused for a project whose config has merge: false.",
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
			limit: opt(int({ description: "Maximum rows for a list action (default 30)." })),
			projectOwner: opt(str({ description: "Owner of the shared GitHub Project." })),
			projectNumber: opt(int({ description: "Number of the shared GitHub Project." })),
			url: opt(str({ description: "Issue or pull request URL for project_add or project_status." })),
			status: opt(str({ description: "Status option to set with project_status, e.g. \"In Progress\" or \"In Review\"." })),
			draft: opt(bool({ description: "Open the pull request as a draft." })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const state = await readState(api as unknown as StateReader, context).catch(() => undefined);
			const caller = state ? projectOfConversation(state, api.conversationId) : undefined;
			// A project acts on its own repository by default. The supervisor has none, so it must
			// say which one — never guess, since a wrong guess writes to the wrong repository.
			const repo = args.repo ?? caller?.repo;
			if (!GITHUB_ACTIONS.includes(args.action as GithubAction)) {
				return failure(`Unknown action "${args.action}". Use one of: ${GITHUB_ACTIONS.join(", ")}.`);
			}
			try {
				const githubArgs = { ...args, action: args.action as GithubAction };
				return { output: [{ type: "text" as const, text: await runGithub(githubArgs, repo, caller, state, config) }] };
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
				merge: project.merge,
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
						merge: args.merge ?? true,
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
			"Message another agent. A project always reports to \"supervisor\"; only the supervisor may address a project id. Projects never talk to each other directly.",
		parameters: obj({
			to: str({ description: "Recipient: \"supervisor\", or a project id when the supervisor sends." }),
			body: str({ description: "The message." }),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const state = await readState(api as unknown as StateReader, context);
			const from = projectOfConversation(state, api.conversationId)?.id ?? SUPERVISOR;
			const to = args.to.trim();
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

			const body = args.body;
			const destination = to === SUPERVISOR ? SUPERVISOR_CONVERSATION : target!.conversationId!;
			// The message is the delivery: it lands in the recipient's conversation as its own input,
			// so it survives a restart with the conversation instead of living in a second place.
			await deliver(api, destination, `Message from ${from}:\n\n${body}`, context, newId("msg"));
			return { output: [{ type: "text" as const, text: `Message delivered to ${to}.` }] };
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

	const delegate = defineTool({
		name: "delegate",
		description:
			"Delegate one self-contained task to a subagent and get its answer back. The subagent shares this working directory and tools but cannot delegate further. Use it to keep long, isolated work out of this conversation.",
		parameters: obj({
			task: str({
				description: "A complete brief: the goal, the constraints, the files or commands that matter, and what to report back.",
			}),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const childId = await api.commit(async (tx) => {
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				if (existing) return existing.id;
				const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
				await configureSubagent(tx, config, created.id as unknown as number, [delegate]);
				return created.id;
			}, context);

			await api.details({ conversationId: childId }, context);
			const handle = await api.conversation(childId, context);
			if (!handle) return failure("The subagent conversation is gone.");
			const submission = await handle.submit(
				{ type: "input", content: args.task, requestId: `subagent:${api.taskId}`, onAbort: "keep" },
				context,
			);
			const settled = await submission.wait(context);
			if (settled.status !== "done") {
				const why = await runFailureOf(options.harness(), childId, context);
				return failure(`The subagent ended without an answer${why ? `: ${why}` : "."}`);
			}
			const answer = settled.answer === undefined ? "" : await answerOf(options.harness(), childId, settled.answer, context);
			return { output: [{ type: "text" as const, text: answer || "(the subagent answered nothing)" }] };
		},
	});

	return defineExtension({
		name: "swarm",
		namespace: {
			name: "swarm",
			description: "GitHub, project registry, agent messaging, Discord notifications, and delegation.",
			instructions:
				"Every action a script takes on GitHub goes through `tools.github()`. Report to the supervisor with `tools.send_message()`. Post anything a human must read now with `tools.notify()`.",
		},
		tools: [github, listProjects, addProject, sendMessage, notifyTool, delegate],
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
	caller: ProjectRecord | undefined,
	state: SwarmState | undefined,
	config: SwarmConfig,
): Promise<string> {
	const needsRepo = args.action !== "project_add";
	if (needsRepo && !repo) throw new Error("This action needs `repo` as owner/name.");
	const repoArgs = repo ? ["--repo", repo] : [];
	const cwd = caller?.path;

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
			return (await runCommand("gh", cliArgs, { cwd, input: args.body ?? "" })).trim();
		}
		case "issue_comment":
			requireNumber(args, "issue_comment");
			if (!args.body) throw new Error("issue_comment needs `body`.");
			return (await runCommand("gh", ["issue", "comment", String(args.number), ...repoArgs, "--body-file", "-"], { cwd, input: args.body })).trim();
		case "issue_close":
			requireNumber(args, "issue_close");
			if (args.body) await runCommand("gh", ["issue", "comment", String(args.number), ...repoArgs, "--body-file", "-"], { cwd, input: args.body });
			await runCommand("gh", ["issue", "close", String(args.number), ...repoArgs], { cwd });
			return `Closed issue #${args.number}.`;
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
			const base = args.base ?? caller?.baseBranch ?? "main";
			const cliArgs = ["pr", "create", ...repoArgs, "--title", args.title, "--body-file", "-", "--head", args.head, "--base", base];
			if (args.draft) cliArgs.push("--draft");
			return (await runCommand("gh", cliArgs, { cwd, input: args.body ?? "" })).trim();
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
			return `Merged pull request #${args.number}.`;
		}
		case "project_add": {
			if (!args.url) throw new Error("project_add needs `url`.");
			const { owner, number } = projectTarget(args, caller, config);
			await runCommand("gh", ["project", "item-add", String(number), "--owner", owner, "--url", args.url], { cwd });
			return `Added ${args.url} to project ${owner}/${number}.`;
		}
		case "project_status": {
			if (!args.url) throw new Error("project_status needs `url`.");
			if (!args.status) throw new Error("project_status needs `status`.");
			const { owner, number } = projectTarget(args, caller, config);
			return await setProjectStatus(owner, number, args.url, args.status, cwd);
		}
		case "repo_view":
			return asText(JSON.parse(await runCommand("gh", ["repo", "view", repo!, "--json", "nameWithOwner,defaultBranchRef,description,isPrivate"], { cwd })));
		default:
			throw new Error(`Unsupported action "${String(args.action)}".`);
	}
}

/** The shared GitHub Project an action targets: explicit arguments, else the project, else config. */
function projectTarget(
	args: GithubArgs,
	caller: ProjectRecord | undefined,
	config: SwarmConfig,
): { owner: string; number: number } {
	const number = args.projectNumber ?? caller?.projectNumber ?? config.github.projectNumber;
	const owner = args.projectOwner ?? caller?.projectOwner ?? config.github.projectOwner;
	if (number === undefined || !owner) throw new Error("This action needs `projectOwner` and `projectNumber` (or `github.*` in config.yaml).");
	return { owner, number };
}

/** Normalize an issue/PR URL for comparison: scheme, host, trailing slash, case. */
function sameUrl(a: string, b: string): boolean {
	const clean = (value: string): string => value.trim().replace(/\/$/, "").toLowerCase();
	return clean(a) === clean(b);
}

/**
 * Move an issue or pull request on the shared GitHub Project to a Status option. `gh project
 * item-edit` wants four GraphQL ids, so this resolves them the way the gh docs describe: the
 * project id from `project view`, the Status field and option ids from `field-list`, and the
 * item id from `item-list` by the issue's URL.
 */
async function setProjectStatus(
	owner: string,
	number: number,
	url: string,
	status: string,
	cwd: string | undefined,
): Promise<string> {
	const project = JSON.parse(await runCommand("gh", ["project", "view", String(number), "--owner", owner, "--format", "json"], { cwd })) as {
		id?: string;
	};
	if (!project.id) throw new Error(`gh project view returned no project id for ${owner}/${number}.`);

	const fields = JSON.parse(
		await runCommand("gh", ["project", "field-list", String(number), "--owner", owner, "--format", "json", "--limit", "100"], { cwd }),
	) as { fields?: { id?: string; name?: string; options?: { id?: string; name?: string }[] }[] };
	const field = fields.fields?.find((candidate) => candidate.name?.toLowerCase() === "status");
	if (!field?.id) throw new Error(`project ${owner}/${number} has no Status field.`);
	const option = field.options?.find((candidate) => candidate.name?.toLowerCase() === status.toLowerCase());
	if (!option?.id) {
		const known = (field.options ?? []).map((candidate) => candidate.name).join(", ");
		throw new Error(`project ${owner}/${number} has no Status "${status}" (available: ${known}).`);
	}

	const items = JSON.parse(
		await runCommand("gh", ["project", "item-list", String(number), "--owner", owner, "--format", "json", "--limit", "1000"], { cwd }),
	) as { items?: { id?: string; content?: { url?: string } }[] };
	const item = items.items?.find((candidate) => candidate.content?.url !== undefined && sameUrl(candidate.content.url, url));
	if (!item?.id) throw new Error(`${url} is not on project ${owner}/${number}; add it with project_add first.`);

	await runCommand(
		"gh",
		[
			"project",
			"item-edit",
			"--id",
			item.id,
			"--project-id",
			project.id,
			"--field-id",
			field.id,
			"--single-select-option-id",
			option.id,
		],
		{ cwd },
	);
	return `Set ${url} to "${option.name}" on project ${owner}/${number}.`;
}

function requireNumber(args: GithubArgs, action: string): void {
	if (args.number === undefined) throw new Error(`${action} needs \`number\`.`);
}

/** A fresh id, exposed for callers that need one for a request id. */
export { newId };
