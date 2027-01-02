# rand-swarm — specification

An autonomous software swarm: one supervisor agent and one agent per project, all running in a
single Node.js process on Pi Durable, coordinated through Discord and GitHub.

This document is the contract the implementation is held to. Where the code and this document
disagree, one of them is a bug.

## Principles

- KISS. Maximum autonomy, maximum parallelism. Prefer the agent's judgement over a fixed
  workflow, and prefer a Pi Durable built-in over code of our own.
- One process, one Harness, one SQLite database. Everything durable is durable because the
  Harness committed it, not because we wrote a status file.
- No abstraction without a second caller. No dependency that the platform already provides.

## Environment

- Debian server, Node.js 22.19+ (Node 26 is what it runs on), TypeScript executed directly by
  Node's type stripping — there is no build step and no output directory.
- Pi Durable 1.11.0, `@earendil-works/pi-codemode` 1.11.0, Node's built-in `node:sqlite`.
- Providers and models come from `models.json` in this repository: OpenKodo, OpenCode Go
  (`opencode-go`, the OpenCode Go text catalog under `https://opencode.ai/inference/go/...`,
  keyed by `OPENCODE_API_KEY`), and RouterPlus (keyed by `ROUTERPLUS_API_KEY`), each key from the
  swarm's own `.env`. **The swarm never reads the machine's Pi agent credentials** — no
  `~/.pi/agent/models.json`, no `auth.json`, no `$PI_CODING_AGENT_DIR`. The one credential it
  borrows from the machine is the `gh` CLI's own login, which `gh` reads itself.
- The Discord bot is our own client (`src/discord.ts`), derived from the `pi-discord-bridge`
  extension that already runs on this machine, authenticated with the swarm's own bot token
  (`DISCORD_BOT_TOKEN` in `.env`). The deployment's `.env` **overrides the inherited
  environment**: a Pi agent shell on this machine exports its own `DISCORD_BOT_TOKEN` (the
  `pi-agent` bot), and that must never stand in for the `rand-swarm` bot.

## Language policy

- **Discord is Korean.** Every message an agent sends to a person — a `notify`, a fixed notice,
  a reply — is written in Korean, whatever language the user wrote in.
- **Repo artifacts follow the project.** Commits, code, comments, issue and pull-request titles
  and bodies follow the project's own conventions (its `AGENTS.md`, or its existing practice,
  usually English). A project's docs language never changes how its agent talks to a person.
- **This repository is English.** Code, comments, docs, and configuration examples here are
  English. The prompts under `prompts/` are the exception: they are written in Korean, because
  they are what the agents read when they speak to Korean users.
- Anything that does not live in this repository — a deployment's `config.yaml`, its `.env`,
  operator notes — may be Korean.

## Architecture

```text
Supervisor (root conversation)
├── Project agent A → subagents
├── Project agent B → subagents
├── Project agent C → subagents
└── Project agent D → subagents
```

- **One process.** `src/main.ts` opens the Harness on `data/state.sqlite` and stays up. Every
  conversation — supervisor, project, subagent — runs in that process, so four projects work at
  the same time rather than in turn.
- **The supervisor is the root conversation** (`ROOT_CONVERSATION_ID`). One per database.
- **A project agent is an ownerless conversation** with its own working directory, the project
  model, and `prompts/project.md`. Every project runs the same implementation; only the
  directory, the repository, and the base branch differ.
- **A project agent is a scheduler, not an implementer.** It triages issues, reads the repository
  (`read`), delegates the work, reviews the result, and merges when allowed. It is **forbidden to
  implement anything itself**, and that is enforced, not just asked: the project conversation's
  tool filter removes `write`, `edit`, and `bash`, so the only way it can change a repository is
  through a subagent.
- **A subagent is a task-owned conversation** created by the `delegate` tool and owned by a
  background anchor task (`swarm.subagent.run`) in the caller's conversation. `delegate` returns
  at once; the caller's run answers and its conversation goes idle while the subagent works. It
  inherits the caller's working directory, gets the implementation tools back (`read`, `write`,
  `edit`, `bash`), and loses the `delegate` tool, so **delegation is one level deep**. The
  subagent is what makes the branch and worktree, implements, tests, pushes, and opens the pull
  request. When it finishes, the anchor task posts its answer (or failure) back to the caller's
  conversation as a follow-up input, which starts a new run for the caller.
- **Every subagent carries a short title.** `delegate({ title, task })` requires `title` (a call
  without it fails) and stores it in the subagent conversation's `swarm.subagent` document
  together with the conversation itself. The title is a short English label for people — 10
  characters or less recommended, 30 max, e.g. `issue #12`, `issue scan`, `title edit`. When a
  stored document has no title (older children, or an adopted in-flight delegate), the
  scheduler derives a fallback from the anchor task's brief (`deriveTitle`: issue number,
  role keywords, or the first words of the brief) so the monitor never shows a bare `sub`.
  It is mutable: `set_title({ title, conversationId? })` renames a subagent the caller delegated
  (or itself, from inside the subagent), and `list_subagents({})` lists the children with
  their ids, titles, and busy state.
- **Conversations with nowhere to join.** Every conversation the swarm needs is created in a
  commit, with its configuration in that same commit, so a crash between creating a
  conversation and configuring it is impossible.
- **All agents are code mode only.** The model is offered exactly one tool, `codemode`, and
  reaches the coding tools (`read`, `write`, `edit`, `bash`) and the swarm tools
  (`github`, `list_projects`, `add_project`, `send_message`, `notify`, `delegate`,
  `list_subagents`, `set_title`) from inside a script as `await tools.<name>(args)`.
- **Projects never talk to each other.** A project may only address `supervisor`; the
  supervisor may address any project. Everything crosses through the supervisor.
- **Projects are added, never removed.** The supervisor creates projects with `add_project`
  and gives them their first brief in the same commit. There is no delete path.

## Projects and work

- Each project is an external repository the user already checked out: the swarm never clones,
  copies, or moves it, and never writes a project inside `rand-swarm/`.
- **`merge` is the per-project merge permission.** `merge: true` (the default) lets the project's
  agent merge its own pull requests into `baseBranch`; `merge: false` means the agent opens and
  reviews the pull request and a human merges. The flag lives in `config.yaml`, is copied into the
  project record at boot (and re-synced whenever the file changes), is shown to the agent in its
  prompt section and `list_projects`, and `github`'s `pr_merge` refuses a project with
  `merge: false` — so the permission is enforced, not just described.
- **`enabled` is the per-project on/off switch.** `enabled: true` (the default) runs the project;
  `enabled: false` means the project does nothing at all — no project agent conversation is
  created for it, an existing one is not configured or swept, its in-flight runs and subagents
  are aborted at boot (so `Harness.resume()` cannot run it once more), its queued inputs are
  withdrawn, Discord messages in its channel are ignored, and `send_message` refuses to deliver
  to it. Enabling it again reuses the conversation it already had.
- **`recommendedParallelSubagents` is the per-project parallel recommendation** (default 2). It is
  copied into the project record like `merge`, shown to the project agent in its prompt section
  and `list_projects`, and the scheduler is told to brief at most that many subagents at once.
- Work is tracked in GitHub Issues plus one shared GitHub Project, through the `gh` CLI
  (`github` tool: `issue_list`, `issue_view`, `issue_create`, `issue_comment`, `issue_close`,
  `issue_reopen`, `pr_list`, `pr_view`, `pr_create`, `pr_merge`, `project_list`, `project_view`,
  `project_items`, `project_add`, `project_status`, `repo_view`). `project_list` lists the
  accessible projects, `project_view` returns a project with its fields and Status options, and
  `project_items` returns the items with their Status (`status` filters by Status, `limit` caps
  rows); all three are read-only and default to the project's own board. `project_status` moves
  an item's Status field (`Todo`, `In Progress`, `In Review`, `Done` — whatever the board's Status
  options are); `project_add` only adds an item, which lands in `Todo`. Transitions resolve the
  project's Status field and the item for an issue or PR URL with small GraphQL queries (cached
  briefly, and skipped when the item is already in the target Status) instead of scanning the whole
  board with `gh project item-list`.
- **The board's Status follows the work, enforced by code.** A project's
  `delegate({ title, task, issue })` puts the issue on the board if it is not there yet and moves
  it to `In Progress` before the subagent starts; the title convention `issue #N` infers the
  issue when `issue` is omitted. `board.enforce` (default `true`) makes a failed transition fail
  the `delegate` call instead of starting the work with a stale board; `board.statuses` names the
  board's `inProgress`/`inReview`/`done` options (default `In Progress`/`In Review`/`Done`).
  `pr_create` moves issues linked by `Closes #N` in the PR body (or an explicit `issue`) to
  `In Review`, and `pr_merge`/`issue_close` move linked issues to `Done`, adding them to the
  board when missing. Transitions never undo the GitHub action: a board failure on `pr_create`,
  `pr_merge`, or `issue_close` is returned as a `board warning` in the tool result. The project
  agent may still call `project_status` to correct any item by hand. A subagent resolves its
  project through its `swarm.subagent` document, so its `pr_create` moves the right board.
- **Parallelism is the default.** A project agent delegates through one code-mode script that
  submits several `delegate` calls at once with `Promise.all`; each returns immediately, the
  project answers and goes idle, and the subagent conversations run concurrently in the
  background. Investigation, implementation, and verification of different issues run side by
  side — at least two subagents per project while there is work, up to the project's
  `recommendedParallelSubagents`. The supervisor sweep does not nudge a project that has live
  background subagents.
- **The API concurrency caps are enforced, not just described.** Without routing,
  `runtime.maxConcurrentRequests` (default 8) limits how many model requests the whole swarm —
  supervisor, projects, and subagents together — has in flight at once. `src/concurrency.ts` is a
  FIFO semaphore, and `limitModels()` in `src/models.ts` wraps the harness's `Models` so every
  provider request (`streamSimple`, `completeSimple`, deferred polls, codemode model tools) takes
  a slot and waits its turn when all slots are busy instead of failing. With `routing.candidates`
  configured, `routeModels()` wraps `Models` instead: each provider has its own cap
  (`providers.<id>.maxConcurrent`, defaulting to `runtime.maxConcurrentRequests`), the global cap
  is the sum of the enabled candidates' provider caps (`totalModelConcurrency()` in
  `src/config.ts`), and candidate selection runs per request.
- **After the first instruction the project agent runs on its own.** It picks the most valuable
  next change, briefs a subagent to do it in a Git worktree under a branch beside the project's
  checkout, checks the result and the pull request's state, merges it when green (if the project
  allows merging), and closes the issue.
- **When the issue list is empty** the agent re-analyses the project and files what is genuinely
  worth doing — real gaps, real bugs, real debt. Never issue spam. The idle pulse in
  `Swarm.sweep()` exists to make sure an agent that ran out of work is asked again.
- **The swarm watches pull requests; no subagent waits for CI.** `Swarm.sweep()` lists each
  project's open pull requests (`openPullRequests` in `src/tools.ts`, one `gh pr list --json
  number,title,url,headRefName,headRefOid,isDraft,statusCheckRollup` per project per sweep) and
  reduces each rollup to `green`, `red`, `pending`, or `none` (`checkStateOf`). A draft or a
  `pending` pull request is left alone. A settled one is announced to the project's agent with
  `prWatchMessage` — all green and it merges, red and it fixes, `none` and it judges — as a
  submission whose request id is `prwatch:<project>:<pr>:<headRefOid>:<state>`. One message per
  commit and check state, and a new push is a new message. When a project was told about a pull
  request, that sweep does not also send it the idle tick.
- **Worktrees are cleaned up after merge.** The subagent works in `../<repo>-worktrees/<branch>`
  and never removes it. `pr_merge` removes that pull request's worktree right after the merge,
  and `Swarm.sweep()` removes the worktrees of recently merged pull requests
  (`mergedPullRequestBranches` + `removeMergedWorktrees` in `src/worktree.ts`), which also covers
  a merge done by a human. The main checkout is never touched, and a worktree with uncommitted
  changes is kept and logged instead of deleted.
- **Branch protection and CI are never bypassed.** A red check means the change is not done; no
  force push, no merge on red.
- A **security problem** is fixed first and reported after (`notify` with `kind: "security"`,
  plus a message to the supervisor).
- A **breaking change** is announced in Discord before it lands; then the project decides and
  proceeds.

## Skills

- **Every agent is offered the skills of its own directory.** `src/skills.ts` renders a `<skills>`
  prompt section listing each skill found under `.agents/skills` — name, description, and the
  absolute path of its `SKILL.md` — for the supervisor the rand-swarm repository itself, for a
  project agent and its subagents the project's checkout. The directory is hardcoded to
  `.agents/skills` (no ancestor walk, no configuration), and it is scanned from the filesystem
  rather than git, so a skill that is untracked or ignored still counts.
- **Loading is progressive.** Only the routing lines are in the prompt; the model reads
  `SKILL.md` with `read` when the task calls for it. A `SKILL.md` is a skill when its frontmatter
  has a valid `name` (lowercase, hyphenated, ≤64 characters) and `description` (≤1024); malformed
  files, skills without a description, and `disable-model-invocation: true` skills are skipped. A
  directory holding a `SKILL.md` is a skill and is not searched further; name collisions keep the
  first discovered.
- **The section is rendered before every model request.** Pi Durable patches only what changed, so
  a skill committed and merged later shows up on the next request at no prompt cost while the list
  stays the same. The supervisor sees only rand-swarm's own `.agents/skills`; a subagent inherits
  the project agent's working directory and therefore the project's skills.
- **Subagents keep the checkout current.** Before creating its worktree a subagent runs
  `git -C <checkout> fetch origin` and `git -C <checkout> pull --ff-only origin <base>` (falling
  back to a worktree based on `origin/<base>` when the pull cannot fast-forward), so a merged skill
  or code change reaches the next agent instead of staying on the remote.

## Failure handling

- One model request: Pi Durable's built-in retry — 5 attempts, 240 s idle timeout, exponential
  backoff from 2 s. Configured under `runtime` in `config.yaml`. Without routing, the whole
  swarm's concurrent model requests are capped by `runtime.maxConcurrentRequests` (FIFO queue, no
  failures); with routing, each provider is capped by `providers.<id>.maxConcurrent` and the whole
  swarm's concurrency is the sum of those enabled caps.
- **Provider routing and quota** (`src/routing.ts`, `src/quota.ts`): `routing.candidates` lists
  `provider/model/thinkingLevel` entries with relative `weight`s. Every agent's requests —
  supervisor, project, subagent, compaction — are routed per request by smooth weighted
  round-robin over the currently usable candidates, rewriting the model and reasoning level.
  Quota probes (`opencode-go`, `openkodo`, `routerplus-pass`) run in the background and before a stale
  snapshot is used; snapshots live in `data/quota.sqlite`. A provider with a usage window at or
  below `reservePercent` is skipped until its reset time and the rest renormalise. A request that
  fails before producing content fails over to the next candidate: authentication failures block
  the provider until restart, quota/rate-limit answers cool it down for `quotaErrorCooldownMs`,
  transient errors for `errorCooldownMs`. When no candidate is usable the request fails and the
  normal retry/backoff/resume above applies. `providers.<id>.enabled: false` (default true)
  removes the provider from the routing pool and quota polling and waives its key check at boot;
  disabling every candidate fails the boot.
- When a run ends without an answer for a reason the swarm can act on (`model_error`,
  `no_model`, `interrupted`, `restart_limit`), it posts an `api_failure` notice to the
  conversation's Discord channel and **resumes the conversation after 5 minutes**, once it is
  idle. Restores are deduplicated by request id, so a resume never duplicates work.
- **Authentication and quota failures are classified apart** (`classify()` in
  `src/failures.ts`, re-exported from `src/agents.ts`). A quota problem is waited out; an
  authentication problem is reported and **not** retried, because a human has to fix it. The same
  classification decides whether the router fails over to another provider.
- **No separate gateway process.** Provider fallback is in-process in the `Models` proxy
  (`src/models.ts`) with the routing/quota rules above; Pi Durable's retry plus the resume above
  remain the outer policy when every candidate is unavailable.
- A **second process is refused**: `data/swarm.lock` holds the owner's pid, and a live owner
  means the newcomer exits with status 3. A stale lock (owner gone) is taken over, so a crash
  never leaves a swarm that cannot start.
- **A restart recovers the state**, because the Harness finds unfinished work in SQLite and
  resumes it. `test/restart.mts` checks exactly this with a SIGKILL.

## Discord

- One bot (`DISCORD_BOT_TOKEN`), one supervisor channel, one channel per project. A message in
  a registered channel becomes input to that channel's conversation; a message in an
  unregistered channel is logged and dropped. Only user ids in `discord.allowedUserIds` are
  obeyed; empty means everyone.
- **A person's message steers the agent.** When the conversation is busy, the message is
  submitted with `whenBusy: "steer"`, so it joins the run in flight at the next tool round
  instead of waiting behind it; when the conversation is idle it starts a run by itself. (Agent
  to agent messages are follow-ups: `send_message` places them after the run answers.)
- **The agent's answer is posted back to that channel.** The submission's answer is read from
  the conversation and sent to Discord, once per answer however many steered messages shared
  the run. If the run ends without an answer, a recoverable failure posts its `api_failure`
  notice and resumes; any other ending is reported in one Korean line.
- **Fixed notices**, posted by the swarm itself (one per conversation and kind per 5 minutes):
  `issue_resolved`, `pr_merged`, `issues_exhausted`, `security`, `breaking_change`,
  `api_failure`.
- **Autonomous notices**: any agent may post anything else with `notify` (no `kind`).
- **Agent messages can queue or steer.** `send_message` takes `whenBusy`: `followUp` (the default)
  places the message after the recipient's current run answers; `steer` joins the run in flight at
  its next tool round (the same delivery a person's Discord message gets).
- Agent messages are not posted to Discord: `send_message` is a delivery into the recipient's
  conversation, and the recipient decides what a human needs to know.

## Process management

systemd runs `swarm.sh start`; `swarm.sh` is the only entry point a human uses.

```bash
./swarm.sh start
./swarm.sh stop
./swarm.sh restart
./swarm.sh status
./swarm.sh logs [lines]
./swarm.sh agents
./swarm.sh monitor
./swarm.sh web
```

- `start` refuses to run a second copy (pid file, plus the lock inside `src/lock.ts`).
- `stop` sends SIGTERM and waits up to 60 s for the Harness to close, so no commit is cut in
  half; then it resorts to SIGKILL.
- `restart` is stop then start; the Harness resumes the work that was in flight.
- Logs go to `data/swarm.log`; `start` rotates it before launching when it has passed 8 MiB
  (`SWARM_LOG_MAX_BYTES`), keeping five old files. The systemd path (`run`) logs to the journal
  and is rotated by journald.
- `agents` prints the current agents — the supervisor, each project (with repo, merge flag and
  directory), and every active subagent labelled `<project>/<title>` directly under the project
  that delegated it — with each one's state (busy/idle), turns, age since the current run woke
  from idle (`-` when idle), queued input, current activity (tool name, `thinking`, or `waiting`),
  and last failure. It reads the database through the
  storage layer's read calls, so it works while the swarm is running and never starts a second
  writer. `monitor` is the same data as a one-second live frame sized for half a laptop screen.
- `web` is the same frame over HTTP, for a browser on another device: `/` is an HTML page that
  reloads itself (`?w=<cols>`, 40..200), `/raw` is the plain-text frame. It is read-only, has no
  authentication, and listens only when `SWARM_MONITOR_HOST` names an address — a Tailscale
  address on the tailnet, never `0.0.0.0` (a warning is printed if you do). `SWARM_MONITOR_PORT`
  (default 8787) and `SWARM_MONITOR_INTERVAL_MS` (default 2000) set the rest. It resolves the
  database and pid file from `config.yaml` like every other subcommand (`dataDir`/`database`),
  so it reads the same database without competing for the writer lock. `deploy/rand-swarm-monitor.service`
  runs it under systemd, separate from the swarm process. A terminal on another tailnet machine
  does not need it: `ssh -t <host> 'cd /opt/rand-swarm && ./swarm.sh monitor'` is the same TUI.

## File layout

```text
rand-swarm/
├── package.json
├── models.json                # providers and models; apiKey names an env var (no secrets)
├── config.example.yaml        # copy to config.yaml and edit
├── swarm.sh                   # start | stop | restart | status | logs | agents | monitor | web
├── docs/SPEC.md               # this document
├── deploy/rand-swarm.service  # systemd unit
├── deploy/rand-swarm-monitor.service  # systemd unit: the web view
├── src/
│   ├── main.ts                # entry point, signals, single-writer lock
│   ├── agents.ts              # Harness wiring, bootstrap, sweep, notices
│   ├── codemode.ts            # code mode only: the one tool the model is offered
│   ├── config.ts              # config.yaml loading and validation
│   ├── concurrency.ts         # the global API request semaphore
│   ├── failures.ts            # authentication/usage/transient failure classification
│   ├── quota.ts               # provider quota probes, SQLite snapshots, cooldowns
│   ├── routing.ts             # weighted candidate selection and per-provider slots
│   ├── discord.ts             # gateway + REST client, notices
│   ├── list-agents.ts         # `swarm.sh agents`: the current agents and what they do
│   ├── monitor.ts             # `swarm.sh monitor`: the live one-second frame
│   ├── monitor-web.ts         # `swarm.sh web`: the same frame over HTTP (read-only)
│   ├── lock.ts                # one writer per database
│   ├── models.ts              # models.json providers, keys from .env, no stored credentials
│   ├── provision.ts           # how a project and a subagent conversation is configured
│   ├── state.ts               # the project registry document
│   ├── worktree.ts            # worktree parsing and post-merge cleanup
│   └── tools.ts               # the swarm tool namespace
├── prompts/
│   ├── supervisor.md
│   ├── project.md
│   └── subagent.md
├── test/
│   ├── unit.test.ts           # pure parts, `npm test`
│   ├── routing.test.ts        # routing, quota adapters, failover, `npm test`
│   ├── discord.test.ts        # fake gateway and REST, `npm test`
│   ├── probe.mts              # end-to-end against the real model
│   ├── shape.mts              # what each conversation is actually offered
│   ├── parallel.mts           # two projects running at once
│   └── restart.mts            # SIGKILL, restart, second copy refused
└── data/
    ├── state.sqlite           # every conversation, task, entry, usage record
    └── swarm.lock
```

## Testing

- **`npm test` is the pure layer**: config, compaction, message splitting, failure
  classification, board helpers, check-state reduction, worktree parsing. No model calls, no
  network, no database. The `test/probe*.mts` scripts need a real model or a real kill and are
  run by hand.
- **A fix needs proof, not necessarily a test.** A repro command, a scenario run, or a before/after
  capture counts. Commit a new test only when it catches a regression the types, the schema, or an
  existing test miss, and when the consequence is real: lost or corrupted state, a stuck run, a
  wrong board or worktree action, a wrong merge decision.
- **Extend before adding.** When a table or an existing test covers the behavior, add a row or an
  assertion there instead of a new test.
- **No time-based waiting.** A test that needs a sleep or a polling loop to pass is wrong; await
  the durable signal or the submission instead. Probers that must talk to a real model may use a
  deadline, and only there.
- **Nothing that only a type already guarantees.** No tests for `tsc`-provable shapes, for
  `JSON.stringify` round trips, or for a single `if`.

## What has to be verified

Checked by hand after any change, because each one needs a real model or a real kill:

- **Parallel execution** — `npm run probe:parallel`: both projects start before either finishes.
- **Project registration** — `npm run probe`: `add_project` creates the conversation, records
  it, and delivers the first brief in the same commit.
- **Automatic merge** — a project opens a pull request and merges it after its checks pass.
- **Pull request watching** — a subagent reports without waiting for CI; the sweep announces the
  settled checks to the project agent once per commit, and the merge follows.
- **Worktree cleanup** — a merged pull request's worktree is gone after the merge; one with
  uncommitted changes is still there and logged.
- **Discord notices** — a failed run posts `api_failure` once per window, and a project's
  `notify` reaches its own channel.
- **Failure recovery** — `npm run probe:restart`: a second copy is refused, a SIGKILLed swarm
  comes back on the same state.
- **Code mode only** — `npm run probe:shape`: every conversation offers `codemode` and nothing
  else, and a subagent has no `delegate`.

## Non-goals

No dashboard, no scheduler service, no message queue, no second database, no plugin system, no
per-project implementation forks. The swarm is a supervisor, some project agents, Discord,
GitHub, and Pi Durable.

**Keep it simple.**
