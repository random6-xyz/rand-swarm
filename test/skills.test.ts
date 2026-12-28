/**
 * Unit tests for skill discovery: frontmatter validation, the `.agents/skills` walk, and the
 * section each conversation is offered. No model calls, no network, no database.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { PromptInput } from "@earendil-works/pi-durable";
import { SWARM_ROOT, createSkillsExtension, parseSkill, renderSkills, scanSkills, skillRootFor } from "../src/skills.ts";

/** A scratch directory with a skill at `<dir>/.agents/skills/<rel>/SKILL.md`. */
function withSkill(root: string, rel: string, content: string): string {
	const dir = join(root, ".agents", "skills", rel);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(path, content);
	return path;
}

function skillMd(name: string, description: string, extra = ""): string {
	return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\nDo the thing.\n`;
}

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "rand-swarm-skills-"));
}

test("skills: frontmatter is validated against the Agent Skills rules", () => {
	const path = "/tmp/x/SKILL.md";
	const ok = parseSkill(skillMd("pdf-tools", "Extract text from PDFs."), path);
	assert.deepEqual(ok, { name: "pdf-tools", description: "Extract text from PDFs.", path });
	assert.equal(parseSkill("no frontmatter\n", path), undefined);
	assert.equal(parseSkill("---\nname: pdf-tools\n---\nbody\n", path), undefined, "a missing description is skipped");
	assert.equal(parseSkill("---\nname: PDF_Tools\ndescription: x\n---\n", path), undefined, "names are lowercase and hyphenated");
	assert.equal(parseSkill(skillMd("pdf-tools", "x", "disable-model-invocation: true\n"), path), undefined);
	assert.equal(parseSkill("---\nname: [unclosed\n---\n", path), undefined, "malformed yaml is skipped");
});

test("skills: scan walks nested directories, stops at SKILL.md, and reads untracked files", () => {
	const root = scratch();
	withSkill(root, "pdf-tools", skillMd("pdf-tools", "Extract text from PDFs."));
	withSkill(root, "nested/deep/review", skillMd("review", "Review a pull request."));
	// A directory that holds SKILL.md is a skill root: a SKILL.md below it is not another skill.
	withSkill(root, "pdf-tools/ignored", skillMd("ignored", "Should not be found."));
	// An untracked file (no git repository here at all) still counts.
	const found = scanSkills(root);
	assert.deepEqual(found.map((skill) => skill.name), ["pdf-tools", "review"]);
	assert.equal(found[0]!.path, join(root, ".agents", "skills", "pdf-tools", "SKILL.md"));
});

test("skills: missing description or disable-model-invocation is skipped, and name collisions keep the first", () => {
	const root = scratch();
	withSkill(root, "a", "---\nname: no-description\n---\nbody\n");
	withSkill(root, "b", skillMd("hidden", "Hidden.", "disable-model-invocation: true\n"));
	withSkill(root, "c", skillMd("dup", "First one."));
	withSkill(root, "d", skillMd("dup", "Second one."));
	const logs: string[] = [];
	const found = scanSkills(root, (message) => logs.push(message));
	assert.deepEqual(found.map((skill) => skill.name), ["dup"]);
	assert.equal(found[0]!.description, "First one.");
	assert.ok(logs.some((line) => /skipped/.test(line)), "skipped skills are logged");
});

test("skills: a directory without .agents/skills yields nothing", () => {
	assert.deepEqual(scanSkills(scratch()), []);
});

test("skills: the rendered section lists name, description, and absolute path", () => {
	const text = renderSkills([
		{ name: "pdf-tools", description: "Extract text from PDFs.", path: "/repo/.agents/skills/pdf-tools/SKILL.md" },
	]);
	assert.match(text, /tools\.read/);
	assert.match(text, /- pdf-tools: Extract text from PDFs\. — \/repo\/\.agents\/skills\/pdf-tools\/SKILL\.md/);
});

test("skills: the supervisor root is rand-swarm, every other conversation uses its cwd", () => {
	assert.equal(skillRootFor(ROOT_CONVERSATION_ID, "/somewhere/else"), SWARM_ROOT);
	assert.equal(skillRootFor(2, "/projects/thing"), "/projects/thing");
	assert.equal(skillRootFor(2, undefined), undefined);
});

test("skills: the extension renders the section from the conversation's own directory", async () => {
	const root = scratch();
	withSkill(root, "pdf-tools", skillMd("pdf-tools", "Extract text from PDFs."));
	const extension = createSkillsExtension();
	const render = extension.sections![0]!.render;
	const input = (conversationId: number, cwd: string | undefined) =>
		({ conversationId, env: cwd === undefined ? undefined : { cwd } }) as unknown as PromptInput;
	const text = await render(input(7, root), undefined as never);
	assert.ok(text !== undefined);
	assert.match(text, /pdf-tools: Extract text from PDFs\./);
	assert.match(text, /\.agents\/skills\/pdf-tools\/SKILL\.md/);
	assert.equal(await render(input(7, scratch()), undefined as never), undefined);
	// The supervisor never sees a project's skills.
	const supervisorText = await render(input(Number(ROOT_CONVERSATION_ID), root), undefined as never);
	assert.ok(supervisorText === undefined || !supervisorText.includes(root));
});
