/**
 * `swarm.sh monitor`: a live, one-second view of the swarm that fits in half a laptop screen.
 *
 * It reads the database the running swarm writes (the same read path as `swarm.sh agents`), so
 * it never competes for the writer lock. The frame is redrawn in place; `q` quits, `p` pauses
 * the refresh, `r` refreshes now. Without a TTY it prints one frame and exits.
 */
import { existsSync } from "node:fs";
import { loadConfig, totalModelConcurrency, type SwarmConfig } from "./config.ts";
import { quotaDatabasePath, readQuotaStates, type ProviderQuotaState } from "./quota.ts";
import {
	AgentReader,
	countAgents,
	formatAge,
	formatAgentTable,
	formatTokens,
	rowFailureLabel,
	processStartMs,
	readSwarmPid,
	truncate,
	type AgentReport,
	type UsageTotals,
} from "./list-agents.ts";

export interface MonitorState {
	report: AgentReport;
	pid?: number;
	/** Epoch ms the swarm process started, when known. */
	startedAt?: number;
	now: number;
	width: number;
	height: number;
	maxConcurrent: number;
	paused: boolean;
	color: boolean;
	usage?: UsageTotals;
	/** Persisted provider quota snapshots, when quota probing is configured. */
	providers?: ProviderQuotaState[];
	error?: string;
}

const RESET = "\x1b[0m";

function paint(text: string, code: string, enabled: boolean): string {
	return enabled ? `\x1b[${code}m${text}${RESET}` : text;
}

/** Render one monitor frame as plain lines no wider than `state.width`. */
export function renderMonitor(state: MonitorState): string[] {
	// Projects disabled in config.yaml are hidden (their old conversation rows included).
	const report: AgentReport = {
		...state.report,
		rows: state.report.rows.filter((row) => row.project?.enabled !== false),
	};
	const { now, width, color } = state;
	const counts = countAgents(report);
	const dim = (text: string): string => paint(text, "2", color);

	const lines: string[] = [];

	// Line 1: process state, uptime, clock.
	const running = state.pid !== undefined;
	const uptime = running && state.startedAt !== undefined ? formatAge(now - state.startedAt) : "-";
	const clock = new Date(now).toTimeString().slice(0, 8);
	const line1 = truncate(
		`rand-swarm ${running ? "●" : "○"} ${running ? "running" : "stopped"}  up ${uptime}  pid ${state.pid ?? "-"}  ${clock}`,
		width,
	);
	lines.push(
		color
			? line1
					.replace(running ? "●" : "○", paint(running ? "●" : "○", running ? "32" : "31", true))
					.replace(running ? "running" : "stopped", paint(running ? "running" : "stopped", running ? "32" : "31", true))
			: line1,
	);

	// Line 2: how many agents, of every kind.
	lines.push(
		truncate(
			`agents ${counts.active} active (${counts.busy} busy) · ${counts.supervisor} sup · ${counts.projects} proj · ` +
				`${counts.subagents} sub · ${counts.finished} done · ${counts.queued} queued`,
			width,
		),
	);

	// Line 3: sweep, API concurrency, spend.
	const meta: string[] = [];
	if (report.lastSweep) {
		const swept = Date.parse(report.lastSweep);
		meta.push(`sweep ${Number.isFinite(swept) ? `${formatAge(now - swept)} ago` : "-"}`);
	} else {
		meta.push("sweep -");
	}
	meta.push(`api ${report.generating ?? 0}/${state.maxConcurrent}`);
	if (state.usage) meta.push(`total $${state.usage.cost.toFixed(2)}`, `${formatTokens(state.usage.tokens)} tok`);
	const failures = report.rows.filter((row) => row.failure);
	if (failures.length > 0) meta.push(`fail ${failures.length}`);
	const line3 = truncate(meta.join(" · "), width);
	lines.push(
		color && failures.length > 0 && line3.includes(`fail ${failures.length}`)
			? line3.replace(`fail ${failures.length}`, paint(`fail ${failures.length}`, "31", true))
			: line3,
	);

	// Enabled providers' remaining quota by window, e.g.
	// `quota routerplus monthly 80% · opencode-go 5h 60% weekly 40% monthly 75%`.
	// Each window at 2% or less left (98%+ used) is painted red when color is available.
	if (state.providers && state.providers.length > 0) {
		const tokens: { text: string; danger: boolean }[] = [{ text: "quota ", danger: false }];
		state.providers.forEach((provider, index) => {
			if (index > 0) tokens.push({ text: " · ", danger: false });
			tokens.push({ text: provider.provider, danger: false });
			if (provider.windows.length === 0) {
				tokens.push({ text: " -", danger: false });
				return;
			}
			for (const window of provider.windows) {
				tokens.push({
					text: ` ${windowLabel(window.id)} ${Math.round(window.remainingPercent)}%`,
					danger: window.remainingPercent <= 2,
				});
			}
		});
		let used = 0;
		let line = "";
		for (const token of tokens) {
			if (used >= width) break;
			const text = token.text.slice(0, width - used);
			if (text.length === 0) break;
			line += color && token.danger ? paint(text, "31", true) : text;
			used += text.length;
		}
		lines.push(line);
	}

	lines.push(dim("─".repeat(width)));

	// The table: header plus one line per row.
	const table = formatAgentTable(report, { width, now, projectDetail: false });
	const header = table[0]!;
	const rowLines = table.slice(1);

	const failureLines = failures.slice(0, 3).map((row) => {
		const text = truncate(`! ${rowFailureLabel(row)}: last failure: ${row.failure}`, width);
		return paint(text, "31", color);
	});
	// Fixed chrome: header lines + optional quota line + separators + table header + failures + footer.
	const fixed = 3 + (state.providers && state.providers.length > 0 ? 1 : 0) + 1 + 1 + 1 + failureLines.length + 1 + 1;
	const rowBudget = Math.max(0, state.height - fixed);
	let shown = rowLines;
	if (rowLines.length > rowBudget) {
		const keep = Math.max(0, rowBudget - 1);
		shown = rowBudget > 0 ? [...rowLines.slice(0, keep), dim(`… +${rowLines.length - keep} more agent(s)`)] : [];
	}

	lines.push(dim(header));
	for (let index = 0; index < shown.length; index += 1) {
		const row = report.rows[index];
		const line = shown[index]!;
		if (!row) {
			lines.push(line);
			continue;
		}
		if (row.failure) {
			lines.push(paint(line, "31", color));
		} else if (row.busy) {
			lines.push(line.replace(/(\s)(busy)(\s)/, (_match, before: string, word: string, after: string) =>
				`${before}${paint(word, "32", color)}${after}`,
			));
		} else {
			lines.push(dim(line));
		}
	}

	if (failureLines.length > 0) lines.push(...failureLines);
	lines.push(dim("─".repeat(width)));
	const footer = state.paused
		? "paused · p resume  r refresh  q quit"
		: state.error
			? `q quit  p pause  r refresh · every 1s · error: ${state.error}`
			: "q quit  p pause  r refresh · every 1s";
	lines.push(truncate(footer, width));
	return lines.slice(0, state.height);
}

/** Short label that tells which quota window a percentage belongs to. */
function windowLabel(id: string): string {
	switch (id) {
		case "rolling":
		case "window_5h":
			return "5h";
		case "weekly":
		case "window_7d":
			return "7d";
		case "monthly":
		case "pass":
			return "monthly";
		case "pass-first-day":
			return "24h";
		case "key-limit":
			return "key";
		case "key-monthly-cap":
			return "key-monthly";
		case "org-monthly-cap":
			return "org-monthly";
		default:
			return id;
	}
}

/** Quota snapshots for the providers enabled in config.yaml, ready for the monitor frame. */
export function providerQuotaForMonitor(config: SwarmConfig): ProviderQuotaState[] {
	const states = new Map(readQuotaStates(quotaDatabasePath(config.dataDir)).map((state) => [state.provider, state]));
	const result: ProviderQuotaState[] = [];
	for (const [provider, entry] of Object.entries(config.providers)) {
		if (!entry.enabled) continue;
		if (!entry.quota || entry.quota.kind === "off") continue;
		result.push(states.get(provider) ?? { provider, windows: [], checkedAt: 0 });
	}
	return result.sort((a, b) => a.provider.localeCompare(b.provider));
}

async function main(): Promise<void> {
	const config = loadConfig(process.argv[2]);
	if (!existsSync(config.database)) {
		console.error(`rand-swarm: no database at ${config.database}`);
		process.exit(1);
	}

	const tty = process.stdout.isTTY === true && process.stdin.isTTY === true;
	const color = tty && !process.env.NO_COLOR;
	const terminalWidth = (): number => process.stdout.columns || 80;
	const terminalHeight = (): number => process.stdout.rows || 40;
	const width = tty ? terminalWidth() : 80;
	const height = tty ? terminalHeight() : 1000;

	let report: AgentReport | undefined;
	let usage: UsageTotals | undefined;
	let usageAt = 0;
	let startedAt: number | undefined;
	let startedPid: number | undefined;
	let paused = false;
	let error: string | undefined;
	let refreshing = false;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	const reader = new AgentReader(config.database);

	const refresh = async (now = Date.now()): Promise<void> => {
		if (refreshing) return;
		refreshing = true;
		try {
			const wantUsage = usage === undefined || now - usageAt >= 10_000;
			const next = await reader.read({ usage: wantUsage });
			if (next.usage) {
				usage = next.usage;
				usageAt = now;
			}
			report = next;
			error = undefined;
		} catch (caught) {
			error = (caught as Error).message;
		} finally {
			refreshing = false;
		}
	};

	const draw = (): void => {
		if (!report) return;
		const now = Date.now();
		const pid = readSwarmPid(config.dataDir);
		if (pid !== startedPid) {
			startedPid = pid;
			startedAt = pid !== undefined ? processStartMs(pid) : undefined;
		}
		const lines = renderMonitor({
			report,
			pid,
			startedAt,
			now,
			width: tty ? terminalWidth() : width,
			height: tty ? terminalHeight() : height,
			maxConcurrent: totalModelConcurrency(config),
			paused,
			color,
			usage,
			providers: providerQuotaForMonitor(config),
			error,
		});
		// Home the cursor, paint every line with its own clear-to-EOL, clear the rest of the screen.
		process.stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\n")}\x1b[J`);
	};

	await refresh();
	if (!tty) {
		const pid = readSwarmPid(config.dataDir);
		process.stdout.write(`${renderMonitor({
			report: report!,
			pid,
			startedAt: pid !== undefined ? processStartMs(pid) : undefined,
			now: Date.now(),
			width,
			height,
			maxConcurrent: totalModelConcurrency(config),
			paused: false,
			color: false,
			usage,
			providers: providerQuotaForMonitor(config),
		}).join("\n")}\n`);
		await reader.close();
		return;
	}

	const cleanup = (): void => {
		if (stopped) return;
		stopped = true;
		if (timer !== undefined) clearInterval(timer);
		void reader.close();
		process.stdout.write("\x1b[?25h\x1b[?1049l");
		if (process.stdin.isTTY) {
			process.stdin.setRawMode(false);
			process.stdin.pause();
		}
	};

	process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
	process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (key: string) => {
		if (key === "q" || key === "\u0003") {
			cleanup();
			process.exit(0);
		}
		if (key === "p") {
			paused = !paused;
			draw();
		} else if (key === "r") {
			paused = false;
			void refresh().then(draw);
		}
	});
	process.stdout.on("resize", draw);
	process.on("SIGINT", () => {
		cleanup();
		process.exit(0);
	});
	process.on("SIGTERM", () => {
		cleanup();
		process.exit(0);
	});

	draw();
	timer = setInterval(() => {
		if (stopped || paused) return;
		void refresh().then(draw);
	}, 1000);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		process.stdout.write("\x1b[?25h\x1b[?1049l");
		console.error(`rand-swarm: ${(error as Error).message}`);
		process.exit(1);
	});
}
