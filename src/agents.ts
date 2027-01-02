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
import { Semaphore } from "./concurrency.ts";
import {
	GenerationTask,
	Harness,
	LiveDoc,
	createRegistry,
	defineExtension,
	hook,
	section,
} from "@earendil-works/pi-durable";
import type { Extension, Registry, RunEnd, Submission } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { SwarmConfig } from "./config.ts";
import { resolveCompaction } from "./compaction.ts";
import { Discord, postNotice, type Notice } from "./discord.ts";
import { classify } from "./failures.ts";
import { createModels, limitModels, routeModels } from "./models.ts";
import type { Router } from "./routing.ts";

export { classify } from "./failures.ts";
import { configureProjectConversation, createProjectConversation, readPrompt } from "./provision.ts";
import { createSkillsExtension } from "./skills.ts";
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
import { SUBAGENT_TASK_KIND, SUPERVISOR_CONVERSATION, answerOf, createSwarmExtension, mergedPullRequestBranches, openPullRequests, projectOfConversation, runCommand } from "./tools.ts";
import type { OpenPullRequest } from "./tools.ts";
import { removeMergedWorktrees } from "./worktree.ts";

export interface SwarmOptions {
	config: SwarmConfig;
	log?: (message: string) => void;
	/** A client to use instead of building one from config (probers pass a fake). */
	discord?: Discord;
}

/** Notification throttling: one notice per conversation and kind per window. */
const NOTICE_WINDOW_MS = 5 * 60_000;

/** Run failures worth a notice and a resume; provider trouble and work a restart cut off. */
const RECOVERABLE = new Set(["model_error", "no_model", "interrupted", "restart_limit"]);

/**
 * What a project agent is told when a pull request's checks have settled. The message carries
 * what the agent would otherwise spend a tool call to learn: which pull request, which commit,
 * and whether it is allowed to merge.
 */
export function prWatchMessage(project: ProjectRecord, pr: OpenPullRequest): string {
	const head = pr.headRefOid ? ` (커밋 ${pr.headRefOid.slice(0, 7)})` : "";
	const label = `PR #${pr.number}${pr.title ? ` "${pr.title}"` : ""}${head}`;
	if (pr.checks === "red") {
		return `${label}의 검사가 빨간색이다. pr_view로 실패한 검사와 원인을 확인하고, 고칠 수 있으면 수정 작업을 delegate하라. 고칠 수 없으면 실패한 검사와 원인을 보고하라.`;
	}
	const what = pr.checks === "none" ? "설정된 CI 검사가 없다" : "검사가 모두 초록이다";
	if (project.merge === false) {
		return `${label}: ${what}. pr_view로 확인하고 검토 결과를 보고하라. 이 프로젝트는 머지 권한이 없으니 머지하지 마라.`;
	}
	return `${label}: ${what}. pr_view로 확인하고, 변경이 올바르면 머지하고 연결된 이슈를 닫아라. 고칠 것이 있으면 수정 작업을 delegate하라.`;
}

/** Whether two project records carry the same config-owned fields. */
function sameProject(a: ProjectRecord, b: ProjectRecord): boolean {
	const fields = [
		"name",
		"repo",
		"path",
		"baseBranch",
		"enabled",
		"merge",
		"recommendedParallelSubagents",
		"projectOwner",
		"projectNumber",
		"channelId",
	] as const;
	return fields.every((field) => a[field] === b[field]);
}

export class Swarm {
	private readonly config: SwarmConfig;
	private readonly log: (message: string) => void;
	private harness!: Harness;
	private registry!: Registry;
	private discord: Discord | undefined;
	/** A client built here is connected and stopped here; an injected one is the caller's. */
	private readonly ownsDiscord: boolean;
	private readonly notices = new Map<string, number>();
	/** The answer entry already posted to Discord for a conversation: several steers, one answer. */
	private readonly lastReplies = new Map<number, number>();
	/** The last PR fingerprint nudged per `project:pr`: one message per commit and check state. */
	private readonly prNudges = new Map<string, string>();
	private sweeper: ReturnType<typeof setInterval> | undefined;
	private router: Router | undefined;
	private stopping = false;

	constructor(options: SwarmOptions) {
		this.config = options.config;
		this.log = options.log ?? ((message) => console.log(`[swarm] ${message}`));
		this.discord = options.discord;
		this.ownsDiscord = options.discord === undefined;
	}

	/** The open Harness, for tools that need to read conversations. */
	handle(): Harness {
		return this.harness;
	}

	// ---- lifecycle ----------------------------------------------------------

	async start(): Promise<void> {
		const { config } = this;
		const models = await createModels(config, this.log);
		const compaction = resolveCompaction(config.compaction, models.models);
		const limiter = new Semaphore(config.runtime.maxConcurrentRequests);
		this.router = models.router;
		// The writer must outlast any transient read-path lock (monitor snapshots, `swarm.sh agents`)
		// instead of closing the Harness on SQLite's 5s default.
		const storage = await openNodeSqliteStorage(config.database, { busyTimeoutMs: 30_000 });

		this.registry = createRegistry();

		if (!this.discord && config.discord.enabled && config.discord.botToken) {
			this.discord = new Discord({
				botToken: config.discord.botToken,
				allowedUserIds: config.discord.allowedUserIds,
				onMessage: (message) => void this.onDiscordMessage(message.channel_id, message.content, message.id),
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
		this.registry.install(createSkillsExtension({ log: this.log }));
		this.registry.install(extension);
		this.registry.install(this.noticeExtension());

		this.harness = await Harness.open(
			storage,
			{
				models: models.router ? routeModels(models.models, models.router) : limitModels(models.models, limiter),
				registry: this.registry,
				settings: {
					retry: {
						enabled: true,
						maxRetries: config.runtime.modelRetries,
						baseDelayMs: config.runtime.retryBaseDelayMs,
					},
					stream: { timeoutMs: config.runtime.modelTimeoutMs },
					toolExecution: "parallel",
					...(compaction ? { compaction: compaction.settings } : {}),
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
		this.log(`at most ${this.router?.globalLimit ?? config.runtime.maxConcurrentRequests} model request(s) in flight at once`);
		for (const line of this.router?.summary() ?? []) this.log(line);
		for (const line of compaction?.log ?? []) this.log(line);

		await this.bootstrap(models);
		this.harness.resume();

		if (this.discord && this.ownsDiscord) {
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
		if (this.ownsDiscord) this.discord?.stop();
		await this.harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
		this.router?.close();
		this.router = undefined;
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
		/** Projects disabled in config.yaml that still have an agent conversation from before. */
		const disabledWithAgents: { id: string; conversationId: number }[] = [];
		for (const project of config.projects) {
			const existing = state.projects[project.id];
			const record: ProjectRecord = {
				id: project.id,
				name: project.name,
				repo: project.repo,
				path: project.path,
				baseBranch: project.baseBranch,
				enabled: project.enabled,
				merge: project.merge,
				recommendedParallelSubagents: project.recommendedParallelSubagents,
				...(project.projectOwner ? { projectOwner: project.projectOwner } : {}),
				...(project.projectNumber !== undefined ? { projectNumber: project.projectNumber } : {}),
				...(project.channelId ? { channelId: project.channelId } : {}),
				createdAt: existing?.createdAt ?? new Date().toISOString(),
			};
			if (!project.enabled) {
				// A disabled project does nothing: no agent is created for it, and one that existed
				// from before stays stopped (its conversation is kept for when it is enabled again).
				if (existing) {
					const stopped: ProjectRecord = {
						...record,
						...(existing.conversationId !== undefined ? { conversationId: existing.conversationId } : {}),
					};
					if (!sameProject(existing, stopped)) {
						await this.harness.commit(async (tx) => {
							(await stateIn(tx)).projects[project.id] = stopped;
						}, BACKGROUND_CONTEXT);
						this.log(`project ${project.id} disabled in config.yaml; it will not run`);
					}
					if (existing.conversationId !== undefined) {
						disabledWithAgents.push({ id: project.id, conversationId: existing.conversationId });
					}
				}
				continue;
			}
			if (!existing?.conversationId) {
				await this.registerProject(project.id, record);
				continue;
			}
			// config.yaml is the source of truth for everything but the conversation and when the
			// project was first recorded, so editing the file changes an existing project too.
			const synced: ProjectRecord = { ...record, conversationId: existing.conversationId };
			const changed = !sameProject(existing, synced);
			// Re-apply the project settings every boot: a changed prompt or tool set in this
			// repository must reach the projects that already exist.
			await this.harness.commit(async (tx) => {
				await configureProjectConversation(tx, config, existing.conversationId!, synced.path);
				if (changed) (await stateIn(tx)).projects[project.id] = synced;
			}, BACKGROUND_CONTEXT);
			if (changed) this.log(`project ${project.id} updated from config.yaml`);
		}

		// Adopt projects the state already knows but that config.yaml dropped: they keep working.
		const known = projectList(state).filter((project) => !project.conversationId && project.enabled !== false);
		for (const project of known) {
			await this.attachConversation(project);
		}

		// The Harness resumes interrupted work when it opens, so a disabled project with an agent
		// conversation from before must have its in-flight work (and its subagents) stopped here;
		// otherwise it would run once more on every restart.
		await this.stopDisabledProjects(disabledWithAgents);
	}

	/** Abort and drain whatever a disabled project's old agent conversation still had in flight. */
	private async stopDisabledProjects(stopped: readonly { id: string; conversationId: number }[]): Promise<void> {
		const withdrawQueued = async (conversationId: number): Promise<void> => {
			const inspection = await this.harness.inspect(BACKGROUND_CONTEXT);
			for (const submission of inspection.submissions) {
				if ((submission.conversationId as unknown as number) !== conversationId) continue;
				if (submission.status !== "queued") continue;
				await this.harness.abortSubmission(submission.id, BACKGROUND_CONTEXT, conversationId as never).catch(() => undefined);
			}
		};
		for (const { id, conversationId } of stopped) {
			const conversation = await this.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
			if (!conversation) continue;
			// Withdraw queued inputs before aborting: they carry onAbort: "keep", and a run ended by
			// the abort must not immediately start another one from the queue.
			await withdrawQueued(conversationId);
			try {
				// Aborting turns the scheduler on, so wait for the cascade to settle, but never hang boot.
				const timeout = new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 60_000);
					timer.unref?.();
				});
				await Promise.race([
					conversation.abort(BACKGROUND_CONTEXT, { background: true }).then(() => undefined),
					timeout,
				]);
			} catch (error) {
				this.log(`project ${id}: could not stop its agent conversation ${conversationId}: ${(error as Error).message}`);
			}
			await withdrawQueued(conversationId);
			this.log(`project ${id} is disabled; stopped its agent conversation ${conversationId}`);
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

	/**
	 * Submit text to a conversation, waiting only until it is durably admitted. `whenBusy` says
	 * how a message meets work in flight: `steer` takes it into the current run at the next
	 * tool round; `followUp` places it after the run answers.
	 */
	async say(
		conversationId: number,
		text: string,
		requestId?: string,
		whenBusy: "steer" | "followUp" = "followUp",
	): Promise<Submission | undefined> {
		const conversation = await this.harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
		if (!conversation) return undefined;
		try {
			return await conversation.submit(
				{
					type: "input",
					content: text,
					whenBusy,
					onAbort: "keep",
					...(requestId ? { requestId } : {}),
				},
				BACKGROUND_CONTEXT,
			);
		} catch (error) {
			this.log(`could not deliver to conversation ${conversationId}: ${(error as Error).message}`);
			return undefined;
		}
	}

	private async isIdle(conversationId: number): Promise<boolean> {
		const live = await this.harness.snapshot(LiveDoc, conversationId as never, BACKGROUND_CONTEXT);
		return live?.run === undefined;
	}

	// ---- Discord routing ----------------------------------------------------

	/** One incoming Discord message: route it to the channel's conversation and answer there. */
	async onDiscordMessage(channelId: string, content: string, messageId: string): Promise<void> {
		const state = await readState(this.harness, BACKGROUND_CONTEXT);
		const text = content.trim();
		if (!text) return;
		const project = projectList(state).find((candidate) => candidate.channelId === channelId && candidate.enabled !== false);
		const supervisor = this.config.discord.supervisorChannelId;
		const target = project?.conversationId ?? (channelId === supervisor ? SUPERVISOR_CONVERSATION : undefined);
		if (target === undefined) {
			this.log(`discord: ignoring a message in unregistered channel ${channelId}`);
			return;
		}
		const label = project?.id ?? SUPERVISOR;
		// A person talking to the agent steers it: the message joins the run in flight at the
		// next tool round instead of waiting behind it, and starts a run by itself when idle.
		const submission = await this.say(target, text, `discord:${label}:${messageId}`, "steer");
		if (submission) void this.replyToDiscord(channelId, target, submission);
	}

	/**
	 * Post the agent's answer back to the Discord channel that asked. Several steered messages
	 * in one run share its answer, so each answer is posted once per conversation.
	 */
	private async replyToDiscord(channelId: string, conversationId: number, submission: Submission): Promise<void> {
		const settled = await submission.wait(BACKGROUND_CONTEXT).catch(() => undefined);
		if (!this.discord || !settled) return;
		if (settled.status === "done") {
			if (settled.answer === undefined) return;
			if (this.lastReplies.get(conversationId) === settled.answer) return;
			this.lastReplies.set(conversationId, settled.answer);
			const answer = await answerOf(this.harness, conversationId, settled.answer, BACKGROUND_CONTEXT).catch(() => "");
			if (!answer) return;
			try {
				await this.discord.send(channelId, answer);
			} catch (error) {
				this.log(`discord: could not post the answer: ${(error as Error).message}`);
			}
			return;
		}
		// No answer: a recoverable failure posts its own notice and resumes by itself. Anything
		// else (a turn limit, an abort) is said here, so the person is not left wondering.
		const live = await this.harness.snapshot(LiveDoc, conversationId as never, BACKGROUND_CONTEXT).catch(() => undefined);
		const reason = live?.runFailure?.reason;
		if (reason !== undefined && RECOVERABLE.has(reason)) return;
		try {
			await this.discord.send(channelId, `응답 없이 실행이 끝났습니다${reason ? ` (${reason})` : ""}.`);
		} catch (error) {
			this.log(`discord: could not post the failure note: ${(error as Error).message}`);
		}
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
		// A project that answered after launching background subagents is idle while they work;
		// do not nudge it with a new tick before their answers have come back.
		const inspection = await this.harness.inspect(BACKGROUND_CONTEXT);
		const delegating = new Set(
			inspection.tasks
				.filter((task) => task.record.kind === SUBAGENT_TASK_KIND)
				.map((task) => Number(task.record.conversationId)),
		);
		for (const project of projectList(state)) {
			if (!project.conversationId) continue;
			if (project.enabled === false) continue;
			if (delegating.has(project.conversationId)) continue;
			if (!(await this.isIdle(project.conversationId))) continue;
			// A pull request whose checks have settled is the most valuable next thing to do, so it
			// replaces the idle tick: the agent is told about the PR instead of being told to look.
			const nudged = await this.watchPullRequests(project);
			await this.cleanupWorktrees(project);
			if (nudged) continue;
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

	// ---- pull requests and worktrees ----------------------------------------

	/**
	 * Tell a project agent when a pull request's checks have settled, so no subagent ever has to
	 * sit waiting for CI. One message per pull request per commit and check state: the request id
	 * makes a later sweep a no-op, and a new push is a new nudge. Returns whether it sent one.
	 */
	private async watchPullRequests(project: ProjectRecord): Promise<boolean> {
		if (!project.conversationId) return false;
		let prs: OpenPullRequest[];
		try {
			prs = await openPullRequests(project);
		} catch (error) {
			this.log(`pr watch: could not list the pull requests of ${project.id}: ${(error as Error).message}`);
			return false;
		}
		let nudged = false;
		for (const pr of prs) {
			if (pr.isDraft || pr.checks === "pending") continue;
			const key = `${project.id}:${pr.number}`;
			const fingerprint = `${pr.headRefOid}:${pr.checks}`;
			if (this.prNudges.get(key) === fingerprint) continue;
			this.prNudges.set(key, fingerprint);
			const submission = await this.say(
				project.conversationId,
				prWatchMessage(project, pr),
				`prwatch:${key}:${fingerprint}`,
			);
			if (submission) nudged = true;
		}
		return nudged;
	}

	/** Remove the worktrees of merged pull requests; a worktree with changes in it is kept. */
	private async cleanupWorktrees(project: ProjectRecord): Promise<void> {
		try {
			const merged = await mergedPullRequestBranches(project);
			const removed = await removeMergedWorktrees(project.path, merged, runCommand, this.log);
			if (removed.length > 0) this.log(`worktrees: removed ${removed.length} merged worktree(s) of ${project.id}`);
		} catch (error) {
			this.log(`worktrees: cleanup failed for ${project.id}: ${(error as Error).message}`);
		}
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

	/** Which agent this conversation is, for the prompt. Korean: the prompts are Korean. */
	private async callerLine(conversationId: number): Promise<string | undefined> {
		const routed = this.config.routing.candidates.length > 0
			? ` 모델 요청은 설정된 provider/model/thinkingLevel 후보들에 가중치 비율로 분배되고, provider마다 동시 요청 한도가 있다. 남은 쿼터가 소진된 provider는 건너뛰고 다른 후보로 처리한다.`
			: "";
		const limit = `전체 스웜의 동시 API 요청은 최대 ${this.router?.globalLimit ?? this.config.runtime.maxConcurrentRequests}개다(활성 provider 동시성 합). 한도를 넘는 요청은 실패하지 않고 차례를 기다린다.${routed}`;
		if (conversationId === SUPERVISOR_CONVERSATION) return `너는 이 스웜의 슈퍼바이저다. ${limit}`;
		const state: SwarmState = (await this.harness.snapshot(SwarmStateDoc, BACKGROUND_CONTEXT)) ?? emptyState();
		const project = projectOfConversation(state, conversationId);
		if (project) {
			const merge = project.merge === false
				? "이 프로젝트는 머지 권한이 없다(merge: false). PR을 열고 검토와 보고까지만 하고, 머지는 사람이 한다."
				: "이 프로젝트는 머지 권한이 있다. 검사가 초록이고 올바르면 PR을 머지한다.";
			const parallel = project.recommendedParallelSubagents ?? 2;
			return `너는 ${project.name} (${project.repo}) 프로젝트 에이전트, 즉 이 프로젝트의 스케줄러다. 작업 디렉터리는 ${project.path}다. 직접 구현하지 않고 서브에이전트에게 맡긴다. ${merge} 한 라운드에 서브에이전트 ${parallel}개를 Promise.all로 동시에 띄우는 것이 권장된다. 1개씩 순차로 띄우지 않는다. delegate는 백그라운드로 시작하고 바로 답하며, 서브에이전트의 결과는 새 메시지로 돌아온다. 위임한 뒤에는 기다리지 말고 답을 마쳐 턴을 끝내라. ${limit}`;
		}
		return "너는 위임받은 작업 하나를 수행하는 서브에이전트다.";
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
				? `모델이 자격증명을 거부했거나 해당 모델을 쓸 수 없습니다: ${end.detail ?? end.reason}. 다시 시도해도 해결되지 않으니 인증을 고치면 다음 실행이 이어집니다.`
				: failure === "usage"
					? `사용량이나 요청 한도 때문에 제공자가 요청을 거부했습니다: ${end.detail ?? end.reason}. ${wait}분 뒤에 이어서 진행합니다.`
					: `응답을 받지 못했습니다(${end.reason})${end.detail ? `: ${end.detail}` : "."} ${wait}분 뒤에 이어서 진행합니다.`;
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

