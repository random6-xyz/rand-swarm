/**
 * Model access. Pi Durable takes any pi-ai `Models`; the swarm reuses the Pi agent
 * directory's `models.json` and `auth.json`, so it speaks to exactly the providers the local
 * Pi installation already uses — OpenKodo / DeepSeek 4.1 by default.
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./config.ts";

/** What `ModelRuntime.create` resolves to — pi-ai's `Models`, without importing it directly. */
type Models = Awaited<ReturnType<typeof ModelRuntime.create>>;

export interface ModelBundle {
	models: Models;
	/** Resolve a deployment agent config to a durable model reference, failing early. */
	ref(agent: AgentConfig): { provider: string; modelId: string };
}

export async function createModels(agentDir: string): Promise<ModelBundle> {
	const models = await ModelRuntime.create({
		authPath: `${agentDir}/auth.json`,
		modelsPath: `${agentDir}/models.json`,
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
					`model "${agent.provider}/${agent.model}" is not in ${agentDir}/models.json` +
						(available ? ` (available: ${available})` : ""),
				);
			}
			return { provider: agent.provider, modelId: agent.model };
		},
	};
}
