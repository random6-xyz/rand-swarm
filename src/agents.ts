/**
 * Wire the swarm: one Harness on SQLite, one registry, three agent kinds, and the loops that
 * keep the whole thing moving.
 *
 * Agents differ only in model, working directory, and instructions. The supervisor is the root
 * conversation; every project gets a conversation of its own; a subagent is a task-owned
 * conversation created by the `delegate` tool. All of them run the same extension set, so code
 * mode and the swarm tools are always there.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { Codemode, CODEMODE_ONLY } from "./codemode.ts";
import {
	GenerationTask,
	Harness,
	LiveDoc,
	createRegistry,
	defineExtension,
	hook,
	section,
} from "@earendil-works/pi-durable";
import type { Extension, Registry, RunEnd } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { SwarmConfig } from "./config.ts";
import { Discord, postNotice, type Notice } from "./discord.ts";
import { createModels } from "./models.ts";
import { createProjectConversation, readPrompt } from "./provision.ts";
import {
	SUPERVISOR,
	SwarmStateDoc,
	emptyState,
	projectList,
	readState,
	stateIn,
	type ProjectRecord,
	type SwarmState,
} from "./state.ts";
import { SUPERVISOR_CONVERSATION, createSwarmExtension, projectOfConversation } from "./tools.ts";

export interface SwarmOptions {
	config: SwarmConfig;
	log?: (message: string) => void;
}

/** Notification throttling: one notice per conversation and kind per window. */
const NOTICE_WINDOW_MS = 5 * 60_000;

/** Run failures worth a notice and a resume; provider trouble and work a restart cut off. */
const RECOVERABLE = new Set(["model_error", "no_model", "interrupted", "restart_limit"]);

/**
 * What kind of provider failure this is. Authentication and quota problems look the same in a
 * run's ending, but only one of them is fixed by waiting, so the detail text decides.
 */
export function classify(reason: string, detail: string | undefined): "authentication" | "usage" | "other" {
	const text = `${reason} ${detail ?? ""}`.toLowerCase();
	if (/unauthor|authentic|invalid[_ ]?api[_ ]?key|401|403|no_model|model.{0,20}not.{0,20}(found|available)|permission/.test(text)) {
		return "authentication";
	}
	if (/quota|insufficient|rate.?limit|429|too many|balance|credit|payment|billing|capacity/.test(text)) return "usage";
	return "other";
}

export class Swarm {
	private readonly config: SwarmConfig;
	private readonly log: (message: string) => void;
	private harness!: Harness;
	private registry!: Registry;
	private discord: Discord | undefined;
	private readonly notices = new Map<string, number>();
	private sweeper: ReturnType<typeof setInterval> | undefined;
	private stopping = false;

	constructor(options: SwarmOptions) {
		this.config = options.config;
		this.log = options.log ?? ((message) => console.log(`[swarm] ${message}`));
	}

	/** The open Harness, for tools that need to read conversations. */
	handle(): Harness {
		return this.harness;
	}

	// ---- lifecycle ----------------------------------------------------------

	async start(): Promise<void> {
		const { config } = this;
		const models = await createModels(config.agentDir);
		const storage = await openNodeSqliteStorage(config.database);

		this.registry = createRegistry();

		if (config.discord.enabled && config.discord.botToken) {
			this.discord = new Discord({
				botToken: config.discord.botToken,
				allowedUserIds: config.discord.allowedUserIds,
				onMessage: (message) => void this.routeDiscord(message.channel_id, message.content, message.id),
				log: this.log,
			});
		}

		const extension = createSwarmExtension({
			config,
			discord: this.discord,
			harness: () => this.harness,
			log: this.log,
		});

		this.registry.install(CodingTools);
		this.registry.install(Codemode);
		this.registry.install(extension);
		this.registry.install(this.noticeExtension());

		this.harness = await Harness.open(
			storage,
			{
				models: models.models,
				registry: this.registry,
				settings: {
					retry: {
						enabled: true,
						maxRetries: config.runtime.modelRetries,
						baseDelayMs: config.runtime.retryBaseDelayMs,
					},
					stream: { timeoutMs: config.runtime.modelTimeoutMs },
					toolExecution: "parallel",
				},
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
				onReport: (report) => {
					if (report.kind === "storage_failed") this.log(`storage failed: ${String(report.error)}`);
				},
				conversationCreated: (tx) => {
					// Every conversation — supervisor, project, subagent — starts with the swarm document.
					return tx.doc(SwarmStateDoc).then(() => undefined);
				},
			},
			BACKGROUND_CONTEXT,
		);

		this.harness.closed.then((end) => {
			if (end.kind === "failed") this.log(`harness closed after a failure: ${String(end.error)}`);
		});

		await this.bootstrap(models);
		this.harness.resume();

		if (this.discord) {
			try {
				const me = await this.discord.me();
				this.log(`discord bot ${me.username} ready`);
				this.discord.start();
			} catch (error) {
				this.log(`discord is unavailable: ${(error as Error).message}`);
			}
		}

		const interval = this.config.runtime.sweepIntervalMs;
		if (interval > 0) {
			this.sweeper = setInterval(() => void this.sweep().catch((error) => this.log(`sweep failed: ${String(error)}`)), interval);
			this.log(`supervisor sweep every ${Math.round(interval / 1000)}s`);
		}
	}

	async stop(): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;
		if (this.sweeper) clearInterval(this.sweeper);
		this.sweeper = undefined;
		this.discord?.stop();
		await this.harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
	}

	// ---- conversations ------------------------------------------------------

	private async bootstrap(models: Awaited<ReturnType<typeof createModels>>): Promise<void> {
		const { config } = this;
		const supervisorAgent = {
			model: models.ref(config.agents.supervisor),
			thinkingLevel: config.agents.supervisor.thinkingLevel,
			...(config.agents.supervisor.maxTurns ? { maxTurns: config.agents.supervisor.maxTurns } : {}),
		};
		const root = await this.harness.root(BACKGROUND_CONTEXT, { agent: supervisorAgent });
		await root.configure({ instructions: readPrompt("supervisor"), modelTools: CODEMODE_ONLY }, BACKGROUND_CONTEXT);

		const state = await readState(this.harness, BACKGROUND_CONTEXT);
		for (const project of config.projects) {
			const existing = state.projects[project.id];
			if (existing?.conversationId) continue;
			await this.registerProject(project.id, {
				id: project.id,
				name: project.name,
				repo: project.repo,
				path: project.path,
				baseBranch: project.baseBranch,
				...(project.projectOwner ? { projectOwner: project.projectOwner } : {}),
				...(project.projectNumber !== undefined ? { projectNumber: project.projectNumber } : {}),
				...(project.channelId ? { channelId: project.channelId } : {}),
				createdAt: new Date().toISOString(),
			});
		}

		// Adopt projects the state already knows but that config.yaml dropped: they keep working.
		const known = projectList(state).filter((project) => !project.conversationId);
		for (const project of known) {
			await this.attachConversation(project);
		}
	}

	/** Record a project from config.yaml and give it a conversation. */
	private async registerProject(id: string, record: ProjectRecord): Promise<void> {
		const conversationId = await this.harness.commit(async (tx) => {
			const state = await stateIn(tx);
			const created = await createProjectConversation(tx, this.config, record.path);
			state.projects[id] = { ...record, conversationId: created };
			return created;
		}, BACKGROUND_CONTEXT);
		this.log(`project ${id} runs in conversation ${conversationId}`);
	}

	/** Give a project in the state a conversation, for one recorded before it could start. */
	private async attachConversation(project: ProjectRecord): Promise<void> {
		await this.harness.commit(async (tx) => {
			const state = await stateIn(tx);
			const stored = state.projects[project.id];
			if (!stored) return;
			stored.conversationId = await createProjectConversation(tx, this.config, project.path);
		}, BACKGROUND_CONTEXT);
	}

	/** Submit text to a conversation, waiting only until it is durably admitted. */
	async say(conversationId: number, text: string, requestId?: string): Promise<boolean> {
		const conversation = await this.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
		if (!conversation) return false;
		try {
			await conversation.submit(
				{
					type: "input",
					content: text,
					whenBusy: "followUp",
					onAbort: "keep",
					...(requestId ? { requestId } : {}),
				},
				BACKGROUND_CONTEXT,
			);
			return true;
		} catch (error) {
			this.log(`could not deliver to conversation ${conversationId}: ${(error as Error).message}`);
			return false;
		}
	}

	private async isIdle(conversationId: number): Promise<boolean> {
		const live = await this.harness.snapshot(LiveDoc, conversationId as never, BACKGROUND_CONTEXT);
		return live?.run === undefined;
	}

	// ---- Discord routing ----------------------------------------------------

	private async routeDiscord(channelId: string, content: string, messageId: string): Promise<void> {
		const state = await readState(this.harness, BACKGROUND_CONTEXT);
		const text = content.trim();
		if (!text) return;
		const project = projectList(state).find((candidate) => candidate.channelId === channelId);
		const supervisor = this.config.discord.supervisorChannelId;
		const target = project?.conversationId ?? (channelId === supervisor ? SUPERVISOR_CONVERSATION : undefined);
		if (target === undefined) {
			this.log(`discord: ignoring a message in unregistered channel ${channelId}`);
			return;
		}
		const label = project?.id ?? SUPERVISOR;
		await this.say(target, text, `discord:${label}:${messageId}`);
	}

	// ---- autonomous continuation -------------------------------------------

	/**
	 * Keep every project working. An agent message is a submission to the recipient's
	 * conversation, so mail needs no forwarding here; what is left is the pulse that stops a
	 * project from sitting idle after it finished a piece of work and answered.
	 */
	async sweep(): Promise<void> {
		if (this.stopping) return;
		const state = await readState(this.harness, BACKGROUND_CONTEXT);
		for (const project of projectList(state)) {
			if (!project.conversationId) continue;
			if (!(await this.isIdle(project.conversationId))) continue;
			await this.say(
				project.conversationId,
				`Continue your work on ${project.repo}. Review the open issues and pull requests, pick the most valuable next change, and land it. If the issue list is empty, analyse the project and file what is genuinely worth doing. Report progress to the supervisor when you finish a piece of work.`,
				`tick:${project.id}:${Math.floor(Date.now() / Math.max(1, this.config.runtime.sweepIntervalMs))}`,
			);
		}
		await this.harness.commit(async (tx) => {
			(await stateIn(tx)).lastSweep = new Date().toISOString();
		}, BACKGROUND_CONTEXT);
	}

	// ---- notices ------------------------------------------------------------

	/** A hook extension that turns run failures and finished work into Discord notices. */
	private noticeExtension(): Extension {
		return defineExtension({
			name: "swarm-notices",
			sections: [
				section(
					"caller",
					async (input) => {
						const line = await this.callerLine(input.conversationId as unknown as number);
						return line;
					},
					{ tag: false },
				),
			],
			hooks: [
				hook(GenerationTask, {
					onRunEnd: (end, api, context) => this.onRunEnd(end, api.conversationId as unknown as number, context),
				}),
			],
		});
	}

	/** Which agent this conversation is, for the prompt. */
	private async callerLine(conversationId: number): Promise<string | undefined> {
		if (conversationId === SUPERVISOR_CONVERSATION) return "You are the swarm supervisor.";
		const state: SwarmState = (await this.harness.snapshot(SwarmStateDoc, BACKGROUND_CONTEXT)) ?? emptyState();
		const project = projectOfConversation(state, conversationId);
		if (project) return `You are the project agent for ${project.name} (${project.repo}), working in ${project.path}.`;
		return "You are a subagent working on one delegated task.";
	}

	private async onRunEnd(end: RunEnd, conversationId: number, _context: Context): Promise<void> {
		if (end.kind !== "unanswered") return;
		// Only failures the swarm can do something about: a model that did not answer, or work a
		// restart cut off. An abort is a human decision, and a turn limit is a normal ending.
		if (!RECOVERABLE.has(end.reason)) return;
		const failure = classify(end.reason, end.detail);
		const wait = Math.round(this.config.runtime.failureBackoffMs / 60_000);
		const detail =
			failure === "authentication"
				? `The model rejected the credentials or the model is not available: ${end.detail ?? end.reason}. Retrying will not help; fix the auth and the next run continues.`
				: failure === "usage"
					? `The provider refused the request for quota or rate reasons: ${end.detail ?? end.reason}. Waiting ${wait} minutes, then resuming.`
					: `No answer (${end.reason})${end.detail ? `: ${end.detail}` : "."} Waiting ${wait} minutes, then resuming.`;
		// An authentication problem needs a human, so it is reported and not retried; everything
		// else resumes on its own after the configured wait.
		await this.notice(conversationId, "api_failure", detail, failure !== "authentication");
	}

	/** Post a notice to the conversation's channel, at most once per kind per window. */
	async notice(conversationId: number, kind: Notice["kind"], detail: string, resume = false): Promise<void> {
		if (!this.discord) return;
		const key = `${conversationId}:${kind}`;
		const now = Date.now();
		const last = this.notices.get(key) ?? 0;
		if (now - last < NOTICE_WINDOW_MS) return;
		this.notices.set(key, now);

		const state = await readState(this.harness, BACKGROUND_CONTEXT);
		const project = projectOfConversation(state, conversationId);
		const channelId =
			conversationId === SUPERVISOR_CONVERSATION
				? this.config.discord.supervisorChannelId
				: project?.channelId;
		await postNotice(this.discord, channelId, { kind, project: project?.name ?? SUPERVISOR, detail }, this.log);

		// A failed run resumes after the configured wait, when the conversation is idle again.
		if (resume && kind === "api_failure" && this.config.runtime.failureBackoffMs > 0) {
			setTimeout(() => {
				void this.retryConversation(conversationId);
			}, this.config.runtime.failureBackoffMs);
		}
	}

	private async retryConversation(conversationId: number): Promise<void> {
		if (this.stopping) return;
		if (!(await this.isIdle(conversationId))) return;
		const conversation = await this.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
		if (!conversation) return;
		try {
			await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
			this.log(`resumed conversation ${conversationId} after an API failure`);
		} catch (error) {
			this.log(`could not resume conversation ${conversationId}: ${(error as Error).message}`);
		}
	}
}

