/**
 * Model access, using rand-swarm's own credentials only.
 *
 * The swarm never reads the machine's Pi agent directory — no `~/.pi/agent/models.json`, no
 * `auth.json`, no environment variable pointing at either. Providers and their models come
 * from `models.json` in this repository, and the API key comes from an environment variable
 * that file names (`$OPENKODO_API_KEY`, set in `.env`). The only credential the swarm borrows
 * from the machine is the `gh` CLI's own login, which the `gh` command reads for itself.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { AgentConfig, SwarmConfig } from "./config.ts";

/** What `ModelRuntime.create` resolves to — pi-ai's `Models`, without importing it directly. */
type Models = Awaited<ReturnType<typeof ModelRuntime.create>>;

export interface ModelBundle {
	models: Models;
	/** Resolve a deployment agent config to a durable model reference, failing early. */
	ref(agent: AgentConfig): { provider: string; modelId: string };
}

/**
 * No stored credentials: the swarm has no auth.json. API keys come from the environment through
 * `apiKey` in models.json, so this store is empty and refuses writes.
 */
const NO_CREDENTIALS: CredentialStore = {
	async read() {
		return undefined;
	},
	async list() {
		return [];
	},
	async modify(_providerId, _fn) {
		throw new Error("rand-swarm keeps no credential store; set the API key in .env");
	},
	async delete() {
		throw new Error("rand-swarm keeps no credential store; set the API key in .env");
	},
};

/** Environment variables a models.json `apiKey` value refers to, e.g. `$OPENKODO_API_KEY`. */
function referencedEnvVars(value: unknown): string[] {
	if (typeof value !== "string") return [];
	const names: string[] = [];
	for (const match of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) names.push(match[1]!);
	return names;
}

/** Fail at boot, with the variable's name, when a provider's API key is not in the environment. */
function checkKeys(modelsPath: string, providers: readonly string[]): void {
	const file = JSON.parse(readFileSync(modelsPath, "utf8")) as {
		providers?: Record<string, { apiKey?: unknown }>;
	};
	const problems: string[] = [];
	for (const provider of new Set(providers)) {
		const apiKey = file.providers?.[provider]?.apiKey;
		if (apiKey === undefined) {
			problems.push(`provider "${provider}" has no apiKey in ${modelsPath}`);
			continue;
		}
		// A literal key in models.json is configured; a $VAR reference needs the variable set.
		const absent = referencedEnvVars(apiKey).filter((name) => !process.env[name]);
		if (absent.length > 0) {
			problems.push(`provider "${provider}" needs ${absent.join(", ")} in the environment (put it in .env)`);
		}
	}
	if (problems.length > 0) throw new Error(`model credentials are not configured: ${problems.join("; ")}`);
}

export async function createModels(config: SwarmConfig): Promise<ModelBundle> {
	checkKeys(config.modelsPath, [config.agents.supervisor.provider, config.agents.project.provider, config.agents.subagent.provider]);

	const models = await ModelRuntime.create({
		modelsPath: config.modelsPath,
		credentials: NO_CREDENTIALS,
		modelsStorePath: join(config.dataDir, "models-store.json"),
		allowModelNetwork: false,
	});

	return {
		models,
		ref(agent) {
			// Fail here, at boot, rather than inside a run with an opaque provider error later.
			const model = models.getModel(agent.provider, agent.model);
			if (!model) {
				const available = models
					.getModels(agent.provider)
					.map((candidate) => candidate.id)
					.slice(0, 12)
					.join(", ");
				throw new Error(
					`model "${agent.provider}/${agent.model}" is not in ${config.modelsPath}` +
						(available ? ` (available: ${available})` : ""),
				);
			}
			return { provider: agent.provider, modelId: agent.model };
		},
	};
}
