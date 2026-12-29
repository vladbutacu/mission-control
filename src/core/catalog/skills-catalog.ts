import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { defaultSkillNames, readDefaultSkill } from "./default-skills.ts";
import { isLegacyDefault, saveLocalSkill } from "./legacy-skills.ts";
import { readRuntimeAssetsManifest } from "../bootstrap/runtime-assets/manifest.ts";
import type { RuntimeAssetsManifest } from "../bootstrap/runtime-assets/types.ts";
import { parseDocument } from "yaml";
import { agentKitInstallation, agentKitNames, isAgentKitSkill, readAgentKitSkill } from "./agentkit.ts";
import type { SkillRevision } from "../types.ts";
import { containedPath } from "../paths/contained.ts";
import { resolveSkillCategory, type SkillCategoryId } from "./skill-categories.ts";

const SKILL_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

function assertValidSkillName(name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error("Invalid skill name.");
  }
}

/** SKILL.md path for a validated skill name, contained under `<root>/skills`. */
function skillFilePath(root: string, name: string): string {
  assertValidSkillName(name);
  const file = containedPath(path.join(root, "skills"), path.join(name, "SKILL.md"));
  if (!file) {
    throw new Error("Invalid skill name.");
  }
  return file;
}

export interface SkillSummary {
  name: string;
  description: string;
  source: SkillRevision["source"];
  sourceId?: string;
  version?: string;
}

export interface SkillSummaryWithCategory extends SkillSummary {
  category: SkillCategoryId;
}

async function skillNames(root: string) {
  const plugin = await agentKitInstallation(root);
  const local = (await readdir(path.join(root, "skills")).catch(() => [] as string[])).filter(id => SKILL_NAME_PATTERN.test(id)).sort();
  return [...new Set([...defaultSkillNames, ...(plugin ? await agentKitNames(plugin) : []), ...local])];
}

export async function listSkillsWithCategories(root: string): Promise<SkillSummaryWithCategory[]> {
  const catalog = await catalogSkills(root);
  const rows = catalog.map(resolved => {
    const { name } = resolved;
    try {
      const header = resolved.content.match(FRONTMATTER_PATTERN)?.[1];
      const doc = parseDocument(header ?? "");
      const field = (key: string) => {
        const value = doc.errors.length ? undefined : doc.get(key);
        if (typeof value === "string") return value.trim();
        return header?.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim();
      };
      const description = field("description") ?? resolved.content.match(/^# (.+)$/m)?.[1] ?? "";
      const category = resolveSkillCategory(name.replace(/^agentkit:/, ""), field("category")).id;
      return {
        name, description, category, source: resolved.source,
        ...(resolved.source !== "harness" && resolved.version ? { version: resolved.version } : {}),
        ...(resolved.source === "agentkit" ? { sourceId: resolved.sourceId } : {})
      };
    } catch { return null; }
  });
  return rows.filter(row => row !== null);
}

export async function listSkills(root: string): Promise<SkillSummary[]> {
  return (await listSkillsWithCategories(root)).map(({ category: _category, ...skill }) => skill);
}

async function resolveSkill(root: string, name: string, manifest?: RuntimeAssetsManifest) {
  if (isAgentKitSkill(name)) return readAgentKitSkill(root, name);
  const target = skillFilePath(root, name);
  const content = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (content !== null) {
    if (defaultSkillNames.includes(name) && isLegacyDefault(manifest ?? await readRuntimeAssetsManifest(root), name, content)) {
      return readDefaultSkill(root, name);
    }
    return { name, content, source: "harness" as const };
  }
  return readDefaultSkill(root, name);
}

export function readSkill(root: string, name: string) {
  return resolveSkill(root, name);
}

async function catalogSkills(root: string) {
  const [names, manifest] = await Promise.all([skillNames(root), readRuntimeAssetsManifest(root)]);
  const rows = await Promise.all(names.map(name => resolveSkill(root, name, manifest).catch(() => null)));
  return rows.filter(row => row !== null);
}

export function skillRevision(skill: Awaited<ReturnType<typeof readSkill>>): SkillRevision {
  return {
    name: skill.source === "agentkit" ? skill.sourceId : skill.name,
    source: skill.source,
    ...(skill.source !== "harness" && skill.version ? { version: skill.version } : {}),
    bodySha256: createHash("sha256").update(skill.content).digest("hex")
  };
}

export function skillView(skill: Awaited<ReturnType<typeof readSkill>>) {
  const { name, content, source } = skill;
  const revision = skillRevision(skill);
  return { ...revision, name, content, source, ...(skill.source === "agentkit" ? { sourceId: skill.sourceId } : {}) };
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function extractFrontmatter(content: string): string {
  return content.match(FRONTMATTER_PATTERN)?.[0] ?? "";
}

/**
 * Persist an operator edit to a skill's SKILL.md.
 *
 * If the incoming content already carries its own `---` frontmatter block it is
 * written verbatim (the operator is editing frontmatter intentionally).
 * Otherwise the existing frontmatter is preserved and only the body is replaced,
 * so name/description/category survive a body-only edit and the skill stays
 * loadable and categorizable.
 */
export async function writeSkill(
  root: string,
  name: string,
  content: string
): Promise<{ name: string; content: string }> {
  if (isAgentKitSkill(name)) throw new Error("Packaged skills are read-only. Add a local skill to customize one.");
  const file = skillFilePath(root, name);
  return saveLocalSkill(root, name, file, false, existing =>
    FRONTMATTER_PATTERN.test(content) ? content : extractFrontmatter(existing) + content
  );
}

/** One-line frontmatter value: no newlines, no frontmatter fence. */
function frontmatterValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/---/g, "-").trim();
}

/** Create `<root>/skills/<name>/SKILL.md`. Throws "Skill exists." when the name is taken. */
export async function createSkill(
  root: string,
  input: { name: string; description: string; category?: SkillCategoryId; body: string }
): Promise<{ name: string; content: string }> {
  const file = skillFilePath(root, input.name);
  const lines = ["---", `name: ${input.name}`, `description: ${frontmatterValue(input.description)}`];
  if (input.category) lines.push(`category: ${input.category}`);
  const content = `${lines.join("\n")}\n---\n\n${input.body.replace(FRONTMATTER_PATTERN, "")}`;
  return saveLocalSkill(root, input.name, file, true, () => content);
}

/** Names of skills whose body (frontmatter excluded) contains `query`, case-insensitive. */
export async function searchSkillText(root: string, query: string): Promise<string[]> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return (await catalogSkills(root)).filter(skill =>
    skill.content.replace(FRONTMATTER_PATTERN, "").toLowerCase().includes(needle)
  ).map(skill => skill.name);
}

export async function listKernelSectionNames(root: string): Promise<string[]> {
  const dir = path.join(root, "kernel");
  const entries = await readdir(dir).catch(() => [] as string[]);
  return entries
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.replace(/\.md$/, ""))
    .sort();
}

export async function readKernelSection(
  root: string,
  section: string
): Promise<{ section: string; content: string }> {
  const safe = section.replace(/[^a-z0-9-]/gi, "");
  const content = await readFile(path.join(root, "kernel", `${safe}.md`), "utf8");
  return { section: safe, content };
}
/** Write an explicitly reviewed candidate only while the saved skill still matches the evaluated baseline. */
export async function writeSkillIfCurrent(root: string, name: string, expected: string, content: string): Promise<void> {
  if (isAgentKitSkill(name)) throw new Error("Packaged skills are read-only.");
  const file = skillFilePath(root, name);
  await saveLocalSkill(root, name, file, false, existing => {
    if (existing !== expected) throw new Error("The skill changed after evaluation.");
    return content;
  });
}
