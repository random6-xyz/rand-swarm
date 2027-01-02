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
$EDITOR .env                 # DISCORD_BOT_TOKEN, OPENKODO_API_KEY, OPENCODE_API_KEY, ROUTERPLUS_API_KEY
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
./swarm.sh monitor    # live view, refreshed every second (fits half a 14" screen; q quits, p pauses, r refreshes)
./swarm.sh web        # the same frame over HTTP for a browser on another device (SWARM_MONITOR_HOST, read-only)
./swarm.sh logs 200
./swarm.sh restart
./swarm.sh stop
```

Only one process may hold the database: `start` refuses a second copy, and `src/lock.ts` enforces
the same rule when the entry point is run directly. A restart resumes whatever was in flight.

To watch the swarm from another device on your Tailscale tailnet, run the read-only web view on
the swarm host (it has no authentication, so bind the machine's Tailscale address — `tailscale ip -4`
— and never `0.0.0.0`):

```bash
SWARM_MONITOR_HOST=100.64.0.1 ./swarm.sh web     # http://100.64.0.1:8787/ ; plain text at /raw
```

Open that address in a browser on a phone (or on any tailnet machine). A terminal on another
tailnet machine can skip the web view and run the TUI over SSH:
`ssh -t 100.64.0.1 'cd /opt/rand-swarm && ./swarm.sh monitor'`.
`deploy/rand-swarm-monitor.service` runs the web view under systemd, separate from the swarm.

### Resource limits

`start` (and `restart`) puts the whole swarm in a cgroup v2 scope with `systemd-run --user
--scope` under `swarm.slice`, so the limits cover everything the swarm spawns — `node`, the
subagents' `bash`, `git`, `npm test`, and Playwright's Chromium. The defaults are about 90%
of this 15.5 GiB / 12-core host (14G RAM, 10G swap, 10.8 cores):

| property | default | environment override |
|---|---|---|
| `MemoryHigh` | `13G` | `SWARM_MEMORY_HIGH` |
| `MemoryMax` | `14G` | `SWARM_MEMORY_MAX` |
| `MemorySwapMax` | `10G` | `SWARM_MEMORY_SWAP_MAX` |
| `CPUQuota` | `1080%` | `SWARM_CPU_QUOTA` |
| `TasksMax` | `2048` | `SWARM_TASKS_MAX` |
| slice | `swarm.slice` | `SWARM_CGROUP_SLICE` |

Set a variable to the empty string to drop that property. `./swarm.sh status` prints the
cgroup path and the effective limits. The user manager must be running (an ssh login has one);
without it `start` says so and starts without limits. `run` — what `deploy/rand-swarm.service`
uses — is not wrapped: the unit itself carries the same limits.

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
   through `Promise.all` in one code-mode script. `delegate` returns at once: the project ends its
   turn and goes idle while the subagents run in the background.
3. Each subagent works in its own worktree and branch, tests, pushes, and opens a pull request.
   When it finishes, its answer arrives back in the project conversation as a follow-up message.
4. The project agent checks the result and the PR state, moves the board's Status (`project_status`),
   merges once the checks pass (when the project allows merging), closes the issue with what
   landed, and tells the supervisor. Board Status is enforced by the tools: `delegate({ issue })`
   adds the issue to the board and sets `In Progress` before the subagent starts (failing the
   `delegate` if `board.enforce` is true and the board update fails), while `pr_create` sets
   `In Review` and `pr_merge`/`issue_close` set `Done` for linked issues (`Closes #N` in the PR
   body, or an explicit `issue`).
5. When no issues remain, it has a subagent analyse the repository and files what is worth doing.

Branch protection and CI are never bypassed; security problems are fixed and then reported; a
breaking change is announced before it lands. A project may delegate one level down to a
subagent, and no further.

Merging is a per-project permission in `config.yaml`: `merge: true` (the default) lets the
project's agent merge its own pull requests, `merge: false` leaves the merge to a human — the
agent opens and reviews the pull request, and `github`'s `pr_merge` refuses to run.

`enabled: true` (the default) per project lets it run; `enabled: false` makes the project do
nothing at all — no project agent is created, its channel is ignored, and the idle pulse skips
it. `recommendedParallelSubagents` (default 2) tells the project's scheduler how many subagents
to run at once. Each enabled provider's `maxConcurrent` caps how many model requests may be in
flight to it, and the whole swarm's concurrency is the sum of the enabled providers' caps
(default `runtime.maxConcurrentRequests` for providers that omit `maxConcurrent`), queueing the
rest instead of failing.

## Compaction

Pi Durable shrinks what the model sees when a conversation grows: it summarizes older entries and
keeps the recent ones verbatim. Its policy is absolute token counts, so rand-swarm lets you set
the thresholds as percentages of each model's `contextWindow` in `models.json`:

```yaml
compaction:
  profile: balanced           # cost | balanced | long, applied to every model in models.json
  models:                     # optional per-model overrides, field by field
    openkodo/deepseek-v4.1-flash-1214:
      compactAtPercent: 37.5  # the next request waits for a compaction above this share
      backgroundAtPercent: 31.25 # background compaction starts here; 0 disables it
      keepRecentPercent: 6.25 # recent context the summary keeps verbatim
```

The presets are the recommended thresholds for a 1Mi window (1,048,576 tokens), expressed as
percentages so they scale to whatever window a model declares:

| preset | force compact | reserveTokens | keepRecentTokens | backgroundTokens |
|---|---|---|---|---|
| `cost` (성능·비용 우선) | 256K (25%) | 786432 | 32768 (3.125%) | 32768 |
| `balanced` (균형, 추천) | 384K (37.5%) | 655360 | 65536 (6.25%) | 65536 |
| `long` (장기 작업 우선) | 512K (50%) | 524288 | 131072 (12.5%) | 65536 |

- `models` keys are the exact `"provider/modelId"`; a field it sets beats the profile, and the
  rest stays the profile's. Without a profile or an entry, a model keeps Pi Durable's defaults
  (blocking at `contextWindow - 16384`, background 32768 tokens below it, 20000 recent tokens).
- Percentages are above 0 and at most 100 (`backgroundAtPercent` and `keepRecentPercent` also
  accept 0); both must stay below `compactAtPercent`.
- A model missing from `models.json`, with no `contextWindow`, or whose thresholds leave no room
  above its kept tokens fails the boot.
- The resolved thresholds are logged at startup, e.g.
  `compaction openkodo/deepseek-v4.1-flash-1214: compact at 37.5% (375000 tokens), ...`

## Provider routing and quota

The swarm can spread model requests across several `provider/model/thinkingLevel` candidates and
fail over when one provider runs out of quota. Configure it in `config.yaml`:

```yaml
providers:
  opencode-go:
    maxConcurrent: 2          # per-provider request cap
    quota:
      kind: opencode-go
      url: https://opencode.ai/inference/go/v1/usage
  openkodo:
    maxConcurrent: 2
    quota:
      kind: openkodo
      url: https://api.openkodo.ai/api/plugin/usage
  routerplus:
    maxConcurrent: 3
    quota:
      kind: routerplus-pass
      url: https://api.routerplus.com/v1/usage/t3code
      windows: [pass]         # RouterPlus Pass monthly window

routing:
  candidates:
    - { provider: opencode-go, model: deepseek-v4.1-flash, thinkingLevel: high, weight: 1 }
    - { provider: openkodo, model: deepseek-v4.1-flash-1214, thinkingLevel: high, weight: 1 }
    - { provider: routerplus, model: deepseek/deepseek-v4.1-flash-1214, thinkingLevel: high, weight: 1 }
  quotaPollIntervalMs: 60000
  cacheTtlMs: 30000
```

- Routing applies to every agent (supervisor, project, subagent) at request time. The
  conversation's own `model`/`thinkingLevel` stays stored, but the router selects a candidate per
  request and rewrites the model and thinking level. Weights use smooth weighted round-robin
  among the candidates that are currently usable, so a 3:1 split produces `A A B A ...`.
- `providers.<id>.enabled: false` turns a provider off: it is excluded from routing candidates,
  skipped by quota polling, and its API key is not required at boot (default: `true`). Routing
  candidates of disabled providers are dropped with a boot log line; if every candidate is
  disabled the boot fails with a clear error. With routing off, an agent configured on a disabled
  provider fails at boot.
- `providers.<id>.maxConcurrent` caps how many requests may be in flight to that provider and the
  swarm-wide total is the sum of the enabled candidates' provider caps (so per-provider caps are
  the real limits, not an extra global bottleneck); without routing, `runtime.maxConcurrentRequests`
  caps the total and is also the default for a provider without `maxConcurrent`. Requests queue
  (FIFO) instead of failing.
- Quota probes read OpenCode Go's `rolling`/`weekly`/`monthly` windows, OpenKodo's
  `window_5h`/`window_7d`/`monthly` windows (`api.openkodo.ai/api/plugin/usage`), and RouterPlus
  Pass windows (`pass`, `pass-first-day`, ...), all with remaining = 100 − used percent. A provider whose remaining quota
  reaches `reservePercent` (default 0) is skipped until the latest reset time among its exhausted
  windows; the remaining candidates take its share. Snapshot state and reset times live in
  `data/quota.sqlite`, survive restarts, and appear on the monitor's `quota ...` line.
- A failed request is retried on the next candidate before any content is produced: rate-limit /
  quota errors cool the provider down for `quotaErrorCooldownMs`, transient errors for
  `errorCooldownMs`, and authentication failures block it until restart. If every candidate is
  unavailable the request fails so Pi Durable's retry/backoff and the 5-minute resume apply.
- `models.json` supplies each provider's key through its `apiKey` (`$OPENCODE_API_KEY` for
  `opencode-go`, `$OPENKODO_API_KEY`, `$ROUTERPLUS_API_KEY`); `providers.<id>.quota.apiKey` can
  override it for the probe.
- **OpenCode Go** is the `opencode-go` provider in `models.json`: its models are the Go text
  catalog (chat/completions, responses, anthropic-messages, and Gemini APIs under
  `https://opencode.ai/inference/go/...`), keyed by `OPENCODE_API_KEY`. The provider id makes
  Pi send the required `x-opencode-session` header per conversation.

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

## Skills

Each agent is offered the skills its own directory carries. Every `.agents/skills/<name>/SKILL.md`
with valid frontmatter (`name`, `description`) is listed — name, description, and absolute path — in
a `<skills>` prompt section; the model reads the `SKILL.md` with `read` when the task calls for it.

- The supervisor sees rand-swarm's own `.agents/skills`; a project agent and its subagents see the
  project checkout's `.agents/skills` (untracked and ignored files included — the scan reads the
  filesystem, never git).
- `disable-model-invocation: true` skills are skipped; there is no `/skill:` command in the swarm.
- A subagent tasked with adding a skill writes `.agents/skills/<name>/SKILL.md` and commits it with
  the change. Before making its worktree a subagent runs `git fetch origin` and
  `git pull --ff-only origin <base>` in the project checkout, so merged skills reach the next agent.

## Layout

```text
src/main.ts       entry point: config, lock, signals
src/agents.ts     Harness wiring, project bootstrap, idle sweep, API-failure notices
src/codemode.ts   the one tool the model is offered
src/compaction.ts per-model compaction percentages resolved against models.json
src/config.ts     config.yaml loading and validation
src/concurrency.ts the global API request semaphore
src/discord.ts    gateway + REST client
src/list-agents.ts `swarm.sh agents`: the agent list, activity, uptime and usage
src/monitor.ts    `swarm.sh monitor`: the live, one-second frame
src/lock.ts       one writer per database
src/models.ts     models.json providers and their keys from .env
src/provision.ts  how project and subagent conversations are configured
src/skills.ts     the `<skills>` section from each directory's .agents/skills
src/state.ts      the project registry document
src/tools.ts      the swarm tool namespace
prompts/          supervisor, project, subagent instructions (Korean)
```

KiSS: no build step, no framework, no dashboard.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for the full text.
