import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type GuidanceType = "instructions" | "contribution" | "rule" | "skill";
export interface ProjectGuidanceSource {
  path: string;
  type: GuidanceType;
  scope: "repository" | "directory" | "path-pattern" | "skill";
  content?: string;
  patterns?: string[];
  diagnostic?: string;
}

const ROOT_FILES: Array<[string, GuidanceType]> = [
  ["AGENTS.md", "instructions"], ["CLAUDE.md", "instructions"], ["GEMINI.md", "instructions"],
  [".github/copilot-instructions.md", "instructions"], ["CONTRIBUTING.md", "contribution"],
  ["CONTRIBUTING", "contribution"]
];

async function walk(root: string, dir: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(path.join(root, dir), { withFileTypes: true }); } catch { return []; }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const relative = path.posix.join(dir.replaceAll(path.sep, "/"), entry.name);
    if (entry.isDirectory()) found.push(...await walk(root, relative));
    else if (entry.isFile()) found.push(relative);
  }
  return found;
}

function patternsFrom(content: string): string[] {
  const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/)?.[1];
  if (!frontmatter) return [];
  const match = frontmatter.match(/^\s*(?:applyTo|paths):\s*(.+?)\s*$/m);
  if (!match) return [];
  const raw = match[1]!.trim();
  const value = raw.startsWith("[") && raw.endsWith("]")
    ? raw.slice(1, -1)
    : raw;
  return value.split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

/** Read recognized guidance only. Referenced files and commands are never followed or run. */
export async function discoverProjectGuidance(root: string): Promise<ProjectGuidanceSource[]> {
  const paths = await walk(root, "");
  const candidates = new Map<string, { type: GuidanceType; scope: ProjectGuidanceSource["scope"] }>();
  for (const [file, type] of ROOT_FILES) if (paths.includes(file)) candidates.set(file, { type, scope: "repository" });
  for (const file of paths) {
    const base = path.posix.basename(file);
    if (base === "AGENTS.md" || base === "CLAUDE.md" || base === "GEMINI.md") candidates.set(file, { type: "instructions", scope: file.includes("/") ? "directory" : "repository" });
    if (file.startsWith(".github/instructions/") && base.endsWith(".instructions.md")) candidates.set(file, { type: "instructions", scope: "path-pattern" });
    if (file.startsWith(".claude/rules/") && base.endsWith(".md")) candidates.set(file, { type: "rule", scope: "path-pattern" });
    if ((file.startsWith(".claude/skills/") || file.startsWith(".agents/skills/")) && base === "SKILL.md") candidates.set(file, { type: "skill", scope: "skill" });
    if (/^CONTRIBUTING(?:\.[^/]+)?$/i.test(base)) candidates.set(file, { type: "contribution", scope: file.includes("/") ? "directory" : "repository" });
  }
  const result: ProjectGuidanceSource[] = [];
  for (const [file, metadata] of candidates) {
    try {
      const content = await readFile(path.join(root, file), "utf8");
      const patterns = metadata.scope === "path-pattern" ? patternsFrom(content) : [];
      const isClaudeRule = file.startsWith(".claude/rules/");
      const scope = metadata.scope === "path-pattern" && patterns.length === 0 && isClaudeRule
        ? "repository"
        : metadata.scope;
      const malformed = metadata.scope === "path-pattern" && patterns.length === 0 && !isClaudeRule;
      result.push({
        path: file,
        type: metadata.type,
        scope,
        content,
        ...(patterns.length ? { patterns } : {}),
        ...(malformed ? { diagnostic: "No supported applyTo path pattern was found; this source is not selected for tasks." } : {})
      });
    } catch (error) {
      result.push({ path: file, ...metadata, diagnostic: `Unable to read guidance file: ${String(error)}` });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

/** Return repository instructions plus instructions/rules whose declared pattern matches a work path. */
export function selectProjectGuidance(sources: ProjectGuidanceSource[], workPaths: string[]): ProjectGuidanceSource[] {
  const normalized = workPaths.map((value) => value.replaceAll("\\", "/").replace(/^\.\//, ""));
  return sources.filter((source) => {
    if (source.type === "skill") return false;
    if (source.scope === "repository") return true;
    if (source.scope === "directory") return normalized.some((target) => target.startsWith(`${path.posix.dirname(source.path)}/`));
    if (source.scope === "path-pattern") return normalized.length > 0 && (source.patterns ?? []).some((pattern) => {
      const matcher = globToRegExp(pattern);
      return normalized.some((target) => matcher.test(target));
    });
    return false;
  });
}
