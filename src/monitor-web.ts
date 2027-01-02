/**
 * `swarm.sh web`: the monitor frame over HTTP, for a browser on another device.
 *
 * The same read path as `swarm.sh monitor` (the database through the storage layer's read calls,
 * never a second writer) and the same frame, rendered without color and served as plain text
 * (`/raw`) or as a self-refreshing HTML page (`/`). There is no authentication: the listener is
 * bound to the address named by SWARM_MONITOR_HOST, which is meant to be a Tailscale address on
 * a private tailnet — never 0.0.0.0.
 */
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadConfig, totalModelConcurrency, type SwarmConfig } from "./config.ts";
import {
	AgentReader,
	processStartMs,
	readSwarmPid,
	truncate,
	type UsageTotals,
} from "./list-agents.ts";
import { providerQuotaForMonitor, renderMonitor } from "./monitor.ts";

const DEFAULT_WIDTH = 80;
const MIN_WIDTH = 40;
const MAX_WIDTH = 200;
const DEFAULT_PORT = 8787;
const DEFAULT_INTERVAL_MS = 2000;
const MIN_INTERVAL_MS = 500;
/** The frame is one screen of all rows; without a TTY the monitor uses the same tall frame. */
const FRAME_HEIGHT = 1000;

/** The frame width from the `w` query parameter: 80 when absent or unreadable, clamped to 40..200. */
export function clampWidth(raw: string | null | undefined): number {
	const value = Number(raw);
	if (raw === null || raw === undefined || raw.trim() === "" || !Number.isFinite(value)) return DEFAULT_WIDTH;
	return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
}

/** Escape the three characters that would let a frame line become markup. */
export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface MonitorPageOptions {
	/** Column width the frame was rendered at; the page keeps it with horizontal scrolling. */
	width: number;
	/** Whole seconds between reloads; the meta refresh only takes integers. */
	intervalSeconds: number;
}

/** The HTML page: a `<pre>` of the frame that reloads itself every `intervalSeconds`. */
export function renderMonitorPage(lines: readonly string[], options: MonitorPageOptions): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${options.intervalSeconds}">
<title>rand-swarm monitor</title>
<style>
body { margin: 0; background: #111; color: #ddd; font: 12px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
pre { margin: 0; padding: 12px; white-space: pre; overflow-x: auto; }
@media (max-width: 600px) { body { font-size: 10px; } }
</style>
</head>
<body data-cols="${options.width}">
<pre>${escapeHtml(lines.join("\n"))}</pre>
</body>
</html>
`;
}

/** Read a positive-integer environment variable, or fall back to `fallback`. */
function envInt(name: string, fallback: number, min: number, max: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${name} must be an integer between ${min} and ${max} (got ${JSON.stringify(raw)})`);
	}
	return value;
}

interface FrameCache {
	usage?: UsageTotals;
	usageAt: number;
	startedAt?: number;
	startedPid?: number;
}

/** One monitor frame at `width`, with the usage totals cached for ten seconds like `monitor`. */
async function buildFrame(
	config: SwarmConfig,
	reader: AgentReader,
	width: number,
	intervalSeconds: number,
	cache: FrameCache,
): Promise<string[]> {
	const now = Date.now();
	const wantUsage = cache.usage === undefined || now - cache.usageAt >= 10_000;
	let lines: string[];
	let error: string | undefined;
	try {
		const report = await reader.read({ usage: wantUsage });
		if (report.usage) {
			cache.usage = report.usage;
			cache.usageAt = now;
		}
		const pid = readSwarmPid(config.dataDir);
		if (pid !== cache.startedPid) {
			cache.startedPid = pid;
			cache.startedAt = pid !== undefined ? processStartMs(pid) : undefined;
		}
		lines = renderMonitor({
			report,
			pid,
			startedAt: cache.startedAt,
			now,
			width,
			height: FRAME_HEIGHT,
			maxConcurrent: totalModelConcurrency(config),
			paused: false,
			color: false,
			usage: cache.usage,
			providers: providerQuotaForMonitor(config),
		});
	} catch (caught) {
		// A failing read still gets a frame: the footer carries the error.
		error = (caught as Error).message;
		lines = renderMonitor({
			report: { database: config.database, rows: [], finishedSubagents: 0 },
			now,
			width,
			height: FRAME_HEIGHT,
			maxConcurrent: totalModelConcurrency(config),
			paused: false,
			color: false,
			error,
		});
	}
	// The monitor's footer is its keyboard help; over HTTP the keyboard does not exist.
	if (lines.length > 0) {
		lines[lines.length - 1] = truncate(
			`auto refresh every ${intervalSeconds}s · ${width} cols · /raw for plain text` +
				(error ? ` · error: ${error}` : ""),
			width,
		);
	}
	return lines;
}

async function main(): Promise<void> {
	const config = loadConfig(process.argv[2]);
	if (!existsSync(config.database)) {
		throw new Error(`no database at ${config.database}`);
	}

	const host = process.env.SWARM_MONITOR_HOST?.trim();
	if (!host) {
		throw new Error(
			"SWARM_MONITOR_HOST is required, for example SWARM_MONITOR_HOST=100.64.0.1 ./swarm.sh web; " +
				"the page has no authentication, so bind a Tailscale address, never 0.0.0.0",
		);
	}
	if (host === "0.0.0.0" || host === "::") {
		console.error(
			"rand-swarm: warning: the monitor web view has no authentication; " +
				"anyone who can reach this port sees the swarm. Bind a Tailscale address instead.",
		);
	}
	const port = envInt("SWARM_MONITOR_PORT", DEFAULT_PORT, 1, 65535);
	const intervalMs = envInt("SWARM_MONITOR_INTERVAL_MS", DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, 3_600_000);
	const intervalSeconds = Math.max(1, Math.round(intervalMs / 1000));
	const cache: FrameCache = { usageAt: 0 };
	const reader = new AgentReader(config.database);

	const respond = (res: ServerResponse, status: number, headers: Record<string, string>, body: string, head: boolean): void => {
		res.writeHead(status, { "Cache-Control": "no-store", ...headers });
		if (head) res.end();
		else res.end(body);
	};

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method !== "GET" && req.method !== "HEAD") {
			respond(res, 405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }, "method not allowed\n", false);
			return;
		}
		if (url.pathname !== "/" && url.pathname !== "/raw") {
			respond(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "not found\n", req.method === "HEAD");
			return;
		}
		const width = clampWidth(url.searchParams.get("w"));
		const lines = await buildFrame(config, reader, width, intervalSeconds, cache);
		if (url.pathname === "/raw") {
			respond(
				res,
				200,
				{ "Content-Type": "text/plain; charset=utf-8" },
				`${lines.join("\n")}\n`,
				req.method === "HEAD",
			);
			return;
		}
		respond(
			res,
			200,
			{ "Content-Type": "text/html; charset=utf-8" },
			renderMonitorPage(lines, { width, intervalSeconds }),
			req.method === "HEAD",
		);
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			const message = `${(error as Error).message}\n`;
			if (res.headersSent) {
				res.end();
				return;
			}
			respond(res, 500, { "Content-Type": "text/plain; charset=utf-8" }, message, false);
		});
	});
	server.on("error", (error) => {
		console.error(`rand-swarm: monitor web view failed on ${host}:${port}: ${(error as Error).message}`);
		process.exit(1);
	});
	server.listen(port, host, () => {
		console.log(`rand-swarm: monitor web view on http://${host}:${port} (plain text at /raw)`);
	});

	const stop = (): void => {
		server.close(() => void reader.close().finally(() => process.exit(0)));
		// Do not wait for a slow reader to finish a request.
		setTimeout(() => process.exit(0), 2000).unref();
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`rand-swarm: ${(error as Error).message}`);
		process.exit(1);
	});
}
