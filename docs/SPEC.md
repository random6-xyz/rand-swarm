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
- Models: OpenKodo / DeepSeek 4.1, defined by `models.json` in this repository and keyed by
  `OPENKODO_API_KEY` from the swarm's own `.env`. **The swarm never reads the machine's Pi agent
  credentials** — no `~/.pi/agent/models.json`, no `auth.json`, no `$PI_CODING_AGENT_DIR`. The one
  credential it borrows from the machine is the `gh` CLI's own login, which `gh` reads itself.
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
- **A subagent is a task-owned conversation** created by the `delegate` tool. It inherits the
  caller's working directory, gets the implementation tools back (`read`, `write`, `edit`,
  `bash`), and loses the `delegate` tool, so **delegation is one level deep**. The subagent is
  what makes the branch and worktree, implements, tests, pushes, and opens the pull request.
- **Conversations with nowhere to join.** Every conversation the swarm needs is created in a
  commit, with its configuration in that same commit, so a crash between creating a
  conversation and configuring it is impossible.
- **All agents are code mode only.** The model is offered exactly one tool, `codemode`, and
  reaches the coding tools (`read`, `write`, `edit`, `bash`) and the swarm tools
  (`github`, `list_projects`, `add_project`, `send_message`, `notify`, `delegate`) from inside
  a script as `await tools.<name>(args)`.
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
- Work is tracked in GitHub Issues plus one shared GitHub Project, through the `gh` CLI
  (`github` tool: `issue_list`, `issue_view`, `issue_create`, `issue_comment`, `issue_close`,
  `issue_reopen`, `pr_list`, `pr_view`, `pr_create`, `pr_merge`, `project_add`, `project_status`,
  `repo_view`). `project_status` moves an item's Status field (`Todo`, `In Progress`,
  `In Review`, `Done` — whatever the board's Status options are); `project_add` only adds an
  item, which lands in `Todo`.
- **The board's Status follows the work.** The scheduler sets `In Progress` when it starts an
  issue, `In Review` when the pull request is open, and `Done` when it is merged and closed.
  Nothing moves the board on its own — a task running is not a Status change.
- **Parallelism is the default.** A project agent delegates through one code-mode script that
  submits several `delegate` calls at once with `Promise.all`; the subagent conversations are
  independent and run concurrently. `await tools.delegate(...)` one after another is sequential
  and wrong when the work does not overlap. Investigation, implementation, and verification of
  different issues run side by side — at least two subagents per project while there is work.
- **After the first instruction the project agent runs on its own.** It picks the most valuable
  next change, briefs a subagent to do it in a Git worktree under a branch beside the project's
  checkout, checks the result and the pull request's state, merges it when green (if the project
  allows merging), and closes the issue.
- **When the issue list is empty** the agent re-analyses the project and files what is genuinely
  worth doing — real gaps, real bugs, real debt. Never issue spam. The idle pulse in
  `Swarm.sweep()` exists to make sure an agent that ran out of work is asked again.
- **Branch protection and CI are never bypassed.** A red check means the change is not done; no
  force push, no merge on red.
- A **security problem** is fixed first and reported after (`notify` with `kind: "security"`,
  plus a message to the supervisor).
- A **breaking change** is announced in Discord before it lands; then the project decides and
  proceeds.

## Failure handling

- One model request: Pi Durable's built-in retry — 5 attempts, 240 s idle timeout, exponential
  backoff from 2 s. Configured under `runtime` in `config.yaml`.
- When a run ends without an answer for a reason the swarm can act on (`model_error`,
  `no_model`, `interrupted`, `restart_limit`), it posts an `api_failure` notice to the
  conversation's Discord channel and **resumes the conversation after 5 minutes**, once it is
  idle. Restores are deduplicated by request id, so a resume never duplicates work.
- **Authentication and quota failures are classified apart** (`classify()` in `src/agents.ts`).
  A quota problem is waited out; an authentication problem is reported and **not** retried,
  because a human has to fix it.
- **No circuit breaker, no gateway, no provider fallback.** Pi Durable's retry plus the resume
  above is the whole policy.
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
```

- `start` refuses to run a second copy (pid file, plus the lock inside `src/lock.ts`).
- `stop` sends SIGTERM and waits up to 60 s for the Harness to close, so no commit is cut in
  half; then it resorts to SIGKILL.
- `restart` is stop then start; the Harness resumes the work that was in flight.
- Logs go to `data/swarm.log`.
- `agents` prints the current agents — the supervisor, each project (with repo, merge flag and
  directory), and every active subagent under the project that delegated it — with each one's
  state (busy/idle), turns, queued input, and last failure. It reads the database through the
  storage layer's read calls, so it works while the swarm is running and never starts a second
  writer.

## File layout

```text
rand-swarm/
├── package.json
├── models.json                # providers and models; apiKey names an env var (no secrets)
├── config.example.yaml        # copy to config.yaml and edit
├── swarm.sh                   # start | stop | restart | status | logs
├── docs/SPEC.md               # this document
├── deploy/rand-swarm.service  # systemd unit
├── src/
│   ├── main.ts                # entry point, signals, single-writer lock
│   ├── agents.ts              # Harness wiring, bootstrap, sweep, notices
│   ├── codemode.ts            # code mode only: the one tool the model is offered
│   ├── config.ts              # config.yaml loading and validation
│   ├── discord.ts             # gateway + REST client, notices
│   ├── list-agents.ts         # `swarm.sh agents`: the current agents and what they do
│   ├── lock.ts                # one writer per database
│   ├── models.ts              # models.json providers, keys from .env, no stored credentials
│   ├── provision.ts           # how a project and a subagent conversation is configured
│   ├── state.ts               # the project registry document
│   └── tools.ts               # the swarm tool namespace
├── prompts/
│   ├── supervisor.md
│   ├── project.md
│   └── subagent.md
├── test/
│   ├── unit.test.ts           # pure parts, `npm test`
│   ├── discord.test.ts        # fake gateway and REST, `npm test`
│   ├── probe.mts              # end-to-end against the real model
│   ├── shape.mts              # what each conversation is actually offered
│   ├── parallel.mts           # two projects running at once
│   └── restart.mts            # SIGKILL, restart, second copy refused
└── data/
    ├── state.sqlite           # every conversation, task, entry, usage record
    └── swarm.lock
```

## What has to be verified

Checked by hand after any change, because each one needs a real model or a real kill:

- **Parallel execution** — `npm run probe:parallel`: both projects start before either finishes.
- **Project registration** — `npm run probe`: `add_project` creates the conversation, records
  it, and delivers the first brief in the same commit.
- **Automatic merge** — a project opens a pull request and merges it after its checks pass.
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
