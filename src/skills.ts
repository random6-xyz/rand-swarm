/**
 * Skills: the Agent Skills directories a conversation's working directory carries.
 *
 * Every agent — the supervisor, a project's scheduler, and a subagent — is offered a `<skills>`
 * prompt section listing the skills found under `.agents/skills` of its own directory:
 * the rand-swarm repository for the supervisor, the project's checkout for a project agent and
 * its subagents (a task-owned conversation copies the project agent's `cwd`). Only the name,
 * description, and absolute path of each skill go into the prompt; the model reads the skill's
 * `SKILL.md` with `read` when the task calls for it, so detailed instructions stay out of
 * context until needed.
 *
 * The scan reads the filesystem directly, never git: a skill that is not tracked (or is ignored)
 * still counts. The section is rendered before every model request and Pi Durable patches only
 * what changed, so a skill added or merged later shows up on the next request at no prompt cost
 * while the list stays the same.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT_CONVERSATION_ID, defineExtension, section } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { parse as parseYaml } from "yaml";

/** The rand-swarm repository itself: the supervisor's root for skills. */
export const SWARM_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

/** Where skills live, relative to a working directory. */
export const SKILLS_DIR = join(".agents", "skills");

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Directories never searched for skills. */
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

export interface Skill {
	readonly name: string;
	readonly description: string;
	/** Absolute path of the skill's `SKILL.md`. */
	readonly path: string;
}

/** Parse a `SKILL.md` into a skill, or `undefined` when it is not one the model may use. */
export function parseSkill(content: string, path: string): Skill | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
	if (!match) return undefined;
	let data: unknown;
	try {
		data = parseYaml(match[1]!);
	} catch {
		return undefined;
	}
	if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
	const fields = data as Record<string, unknown>;
	if (fields["disable-model-invocation"] === true) return undefined;
	const name = fields.name;
	if (typeof name !== "string" || name.length > MAX_NAME_LENGTH || !NAME_PATTERN.test(name)) return undefined;
	const description = typeof fields.description === "string" ? fields.description.trim() : "";
	if (!description || description.length > MAX_DESCRIPTION_LENGTH) return undefined;
	return { name, description, path };
}

/**
 * Every skill under `<root>/.agents/skills`, sorted by name. A directory holding a `SKILL.md`
 * is a skill and is not searched further; directories without one are walked recursively.
 * Unreadable entries and invalid skills are skipped and logged. Name collisions keep the first.
 */
export function scanSkills(root: string, log?: (message: string) => void): Skill[] {
	const found: Skill[] = [];
	const seen = new Set<string>();

	const visit = (dir: string): void => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		const hasSkillFile = entries.some((entry) => entry.isFile() && entry.name === "SKILL.md");
		if (hasSkillFile) {
			const path = resolve(dir, "SKILL.md");
			let content: string;
			try {
				content = readFileSync(path, "utf8");
			} catch (error) {
				log?.(`skills: could not read ${path}: ${(error as Error).message}`);
				return;
			}
			const skill = parseSkill(content, path);
			if (!skill) {
				log?.(`skills: skipped ${path}: missing or invalid name/description, malformed frontmatter, or disable-model-invocation`);
				return;
			}
			if (seen.has(skill.name)) {
				log?.(`skills: skipped ${path}: name "${skill.name}" was already discovered`);
				return;
			}
			seen.add(skill.name);
			found.push(skill);
			return;
		}
		for (const entry of entries) {
			if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) visit(join(dir, entry.name));
		}
	};

	visit(join(root, SKILLS_DIR));
	return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** The `<skills>` section text: routing lines only, the instructions stay in each SKILL.md. */
export function renderSkills(skills: readonly Skill[]): string {
	const lines = [
		"이 작업 디렉터리의 .agents/skills 에서 찾은 스킬 목록이다. 작업이 해당하면 tools.read 로 각 SKILL.md 를 먼저 읽고 그 지시를 따른다. 스킬 안의 상대 경로는 SKILL.md 가 있는 디렉터리 기준이고, 도구 호출에는 아래 절대 경로를 쓴다.",
	];
	for (const skill of skills) lines.push(`- ${skill.name}: ${skill.description} — ${skill.path}`);
	return lines.join("\n");
}

/** Which directory a conversation's skills come from: the supervisor sees rand-swarm only. */
export function skillRootFor(conversationId: unknown, cwd: string | undefined): string | undefined {
	if (Number(conversationId) === Number(ROOT_CONVERSATION_ID)) return SWARM_ROOT;
	return cwd;
}

/** The extension that offers each conversation the `<skills>` section of its own directory. */
export function createSkillsExtension(options: { log?: (message: string) => void } = {}): Extension {
	return defineExtension({
		name: "swarm-skills",
		sections: [
			section("skills", (input) => {
				const root = skillRootFor(input.conversationId, input.env?.cwd);
				if (root === undefined) return undefined;
				const skills = scanSkills(root, options.log);
				return skills.length === 0 ? undefined : renderSkills(skills);
			}),
		],
	});
}
