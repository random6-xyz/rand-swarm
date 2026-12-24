# rand-swarm

An autonomous software swarm: one supervisor agent plus one agent per project, all in a single
Node.js process on [Pi Durable](https://docs.earendil.com/pi/latest/durable), driven from Discord
and working through GitHub.

Each project agent owns an external repository, picks its own next piece of work, implements it
in a Git worktree, and lands it as a pull request — issue to merge, without being asked again.
The supervisor watches the portfolio, decides what a project cannot decide alone, and tells a
human what they need to know.

- Design and contract: [docs/SPEC.md](docs/SPEC.md)
- Requirements: Node.js 22.19+, `gh` authenticated, a Discord bot token

## Install

```bash
git clone <this repo> rand-swarm
cd rand-swarm
npm install

cp config.example.yaml config.yaml
$EDITOR config.yaml          # projects, channels, the shared GitHub Project

cp .env.example .env         # or export these yourself
$EDITOR .env                 # DISCORD_BOT_TOKEN and OPENKODO_API_KEY
```

`config.yaml` and `.env` are git-ignored. The swarm is self-contained about credentials: the
providers and models come from `models.json` in this repository, and each provider's key comes
from the environment variable that file names (`OPENKODO_API_KEY` for `openkodo`). It **never**
reads the machine's Pi agent directory — no `~/.pi/agent/models.json`, no `auth.json`. The one
credential it borrows from the machine is the `gh` CLI's own login.

## Language

Agents always speak to people in Korean, on Discord and everywhere else. What they leave in a
project's repository — commits, code, issues, pull requests — follows that project's own
conventions. This repository is written in English; the prompts under `prompts/` are in Korean
because they are what the agents read.

## Run

```bash
./swarm.sh start      # background, logs to data/swarm.log
./swarm.sh status
./swarm.sh agents     # the current agents: supervisor, projects, active subagents
./swarm.sh logs 200
./swarm.sh restart
./swarm.sh stop
```

Only one process may hold the database: `start` refuses a second copy, and `src/lock.ts` enforces
the same rule when the entry point is run directly. A restart resumes whatever was in flight.

For a server, let systemd own the process (it runs `swarm.sh run`, which stays in the
foreground — no pid file, no detaching):

```bash
sudo cp deploy/rand-swarm.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rand-swarm
```

The unit assumes `/opt/rand-swarm` and user `rand`; adjust both to where you cloned it.

## Talk to it

- **Discord.** Write in the supervisor channel to instruct the supervisor; write in a
  project's channel to instruct that project directly. Only user ids listed in
  `discord.allowedUserIds` are obeyed. A message steers the agent — it joins the work in
  flight at the next tool round rather than waiting behind it — and the agent's answer is
  posted back to that channel. Agents also post fixed notices for merges, resolved issues,
  exhausted backlogs, security fixes, breaking changes, and API failures.
- **The supervisor** registers new projects when you ask, relays decisions between projects,
  and keeps every project moving. Add a project from the supervisor channel:

  > Register /home/me/src/thing as owner/thing on the main branch and keep it green.

  The directory must already exist; the swarm never clones anything.

## What an agent does

A project agent is a **scheduler**: it reads the repository (`read` only — it has no `write`,
`edit`, or `bash`), triages the issues, and delegates every piece of implementation to a
subagent. The subagent is the one that edits code.

1. Reads the open issues and pull requests (GitHub) and the repository (`read`).
2. Picks the most valuable next changes and briefs subagents with `delegate` — several at once,
   through `Promise.all` in one code-mode script, so they work in parallel.
3. Each subagent works in its own worktree and branch, tests, pushes, and opens a pull request.
4. The project agent checks the result and the PR state, moves the board's Status (`project_status`),
   merges once the checks pass (when the project allows merging), closes the issue with what
   landed, and tells the supervisor.
5. When no issues remain, it has a subagent analyse the repository and files what is worth doing.

Branch protection and CI are never bypassed; security problems are fixed and then reported; a
breaking change is announced before it lands. A project may delegate one level down to a
subagent, and no further.

Merging is a per-project permission in `config.yaml`: `merge: true` (the default) lets the
project's agent merge its own pull requests, `merge: false` leaves the merge to a human — the
agent opens and reviews the pull request, and `github`'s `pr_merge` refuses to run.

## Develop

```bash
npm run typecheck      # tsc --noEmit
npm test               # unit tests: config, Discord client, lock, classification
npm run probe          # end-to-end against the real model (needs a scratch config)
npm run probe:shape    # what each kind of conversation is offered
npm run probe:parallel # two projects working at once
npm run probe:restart  # SIGKILL, restart, second copy refused
npm run probe:discord  # a Discord message steers a busy run and its answer is posted back
npm run probe:delegates # Promise.all delegates run as concurrent subagent conversations
```

The probes take a scratch `config.yaml` as an argument and write to a throwaway `dataDir`:

```bash
mkdir -p /tmp/sw && cat > /tmp/sw/config.yaml <<'YAML'
dataDir: /tmp/sw/data
agents:
  defaults: { provider: openkodo, model: deepseek-v4.1-flash-1214 }
  supervisor: { thinkingLevel: low }
  project: { thinkingLevel: low }
  subagent: { thinkingLevel: low }
discord: { enabled: false }
runtime: { sweepIntervalMs: 0 }
projects: []
YAML
node test/probe.mts /tmp/sw/config.yaml
```

## Layout

```text
src/main.ts       entry point: config, lock, signals
src/agents.ts     Harness wiring, project bootstrap, idle sweep, API-failure notices
src/codemode.ts   the one tool the model is offered
src/config.ts     config.yaml loading and validation
src/discord.ts    gateway + REST client
src/list-agents.ts `swarm.sh agents`
src/lock.ts       one writer per database
src/models.ts     models.json providers and their keys from .env
src/provision.ts  how project and subagent conversations are configured
src/state.ts      the project registry document
src/tools.ts      the swarm tool namespace
prompts/          supervisor, project, subagent instructions (Korean)
```

KiSS: no build step, no framework, no dashboard.
