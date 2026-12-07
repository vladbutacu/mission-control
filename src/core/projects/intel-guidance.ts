import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GuidanceType = "instructions" | "contribution" | "rule" | "skill";
export interface ProjectGuidanceSource {
  path: string;
  type: GuidanceType;
  scope: "repository" | "directory" | "path-pattern" | "skill";
  content?: string;
  patterns?: string[];
  skillDescription?: string;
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

function patternsFrom(content: string): { declared: boolean; patterns: string[]; invalid: boolean } {
  const frontmatterMatch = content.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (!frontmatterMatch) {
    const startsFrontmatter = content.startsWith("---");
    return { declared: startsFrontmatter, patterns: [], invalid: startsFrontmatter };
  }
  const frontmatter = frontmatterMatch[1]!;
  const document = parseDocument(frontmatter);
  if (document.errors.length) return { declared: true, patterns: [], invalid: true };
  const value = document.toJS() as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { declared: true, patterns: [], invalid: true };
  }
  const metadata = value as Record<string, unknown>;
  const key = Object.hasOwn(metadata, "paths") ? "paths" : Object.hasOwn(metadata, "applyTo") ? "applyTo" : undefined;
  if (!key) return { declared: false, patterns: [], invalid: false };
  const raw = metadata[key];
  const patterns = typeof raw === "string" ? splitPatternList(raw) : Array.isArray(raw) ? raw : [];
  const valid = patterns.length > 0 && patterns.every((item) => typeof item === "string" && item.trim().length > 0);
  return { declared: true, patterns: valid ? patterns.map((item) => (item as string).trim()) : [], invalid: !valid };
}

function splitPatternList(value: string): string[] {
  const patterns: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "{") depth += 1;
    else if (value[index] === "}") depth = Math.max(0, depth - 1);
    else if (value[index] === "," && depth === 0) {
      patterns.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  patterns.push(value.slice(start).trim());
  return patterns;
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
    if (/^CONTRIBUTING(?:\.[^/]+)?$/i.test(base)) {
      const repositoryGuide = !file.includes("/") || /^\.github\/CONTRIBUTING(?:\.[^/]+)?$/i.test(file) || /^docs\/CONTRIBUTING(?:\.[^/]+)?$/i.test(file);
      candidates.set(file, { type: "contribution", scope: repositoryGuide ? "repository" : "directory" });
    }
  }
  const result: ProjectGuidanceSource[] = [];
  for (const [file, metadata] of candidates) {
    try {
      const content = await readFile(path.join(root, file), "utf8");
      const parsed = metadata.scope === "path-pattern" ? patternsFrom(content) : { declared: false, patterns: [], invalid: false };
      const description = metadata.type === "skill" ? skillDescription(content) : undefined;
      const patterns = parsed.patterns;
      const isClaudeRule = file.startsWith(".claude/rules/");
      const scope = metadata.scope === "path-pattern" && !parsed.declared && !parsed.invalid && isClaudeRule
        ? "repository"
        : metadata.scope;
      const malformed = metadata.scope === "path-pattern" && (parsed.invalid || (patterns.length === 0 && !isClaudeRule));
      result.push({
        path: file,
        type: metadata.type,
        scope,
        content,
        ...(description !== undefined ? { skillDescription: description } : {}),
        ...(patterns.length ? { patterns } : {}),
        ...(malformed ? { diagnostic: `Invalid ${file.startsWith(".claude/rules/") ? "paths" : "applyTo"} path metadata; this source is not selected for tasks.` } : {})
      });
    } catch (error) {
      result.push({
        path: file,
        ...metadata,
        diagnostic: metadata.type === "skill"
          ? `Invalid skill metadata: ${String(error)}`
          : `Unable to read guidance file: ${String(error)}`
      });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read recognized guidance from a committed revision, independent of worktree edits. */
export async function discoverProjectGuidanceAtRevision(root: string, revision: string): Promise<ProjectGuidanceSource[]> {
  const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", revision], { cwd: root });
  const files = stdout.split(/\r?\n/).filter(Boolean);
  const { mkdtemp, rm, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const snapshot = await mkdtemp(path.join(tmpdir(), "mission-control-review-guidance-"));
  const diagnostics: ProjectGuidanceSource[] = [];
  try {
    for (const file of files) {
      const base = path.posix.basename(file);
      const recognized = ROOT_FILES.some(([rootFile]) => rootFile === file) ||
        ["AGENTS.md", "CLAUDE.md", "GEMINI.md"].includes(base) ||
        (file.startsWith(".github/instructions/") && base.endsWith(".instructions.md")) ||
        (file.startsWith(".claude/rules/") && base.endsWith(".md")) ||
        ((file.startsWith(".claude/skills/") || file.startsWith(".agents/skills/")) && base === "SKILL.md") ||
        /^CONTRIBUTING(?:\.[^/]+)?$/i.test(base);
      if (!recognized) continue;
      try {
        const { stdout: content } = await execFileAsync("git", ["show", `${revision}:${file}`], { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 });
        const target = path.join(snapshot, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      } catch (error) {
        const metadata = ROOT_FILES.find(([rootFile]) => rootFile === file);
        const type: GuidanceType = metadata?.[1] ?? (file.startsWith(".claude/rules/") ? "rule" :
          file.startsWith(".agents/skills/") || file.startsWith(".claude/skills/") ? "skill" :
          /^CONTRIBUTING(?:\.[^/]+)?$/i.test(base) ? "contribution" : "instructions");
        diagnostics.push({ path: file, type, scope: "repository", diagnostic: `Unable to read guidance file from ${revision}: ${String(error)}` });
      }
    }
    return [...await discoverProjectGuidance(snapshot), ...diagnostics].sort((a, b) => a.path.localeCompare(b.path));
  } finally {
    await rm(snapshot, { recursive: true, force: true });
  }
}

function globToRegExp(pattern: string): RegExp {
  const compile = (glob: string): string => {
    let source = "";
    for (let index = 0; index < glob.length; index += 1) {
      const character = glob[index]!;
      if (character === "{") {
        let depth = 1;
        let end = index + 1;
        for (; end < glob.length && depth > 0; end += 1) {
          if (glob[end] === "{") depth += 1;
          else if (glob[end] === "}") depth -= 1;
        }
        if (depth === 0) {
          const alternatives = splitPatternList(glob.slice(index + 1, end - 1));
          if (alternatives.length > 1) {
            source += `(?:${alternatives.map(compile).join("|")})`;
            index = end - 1;
            continue;
          }
        }
      }
      if (character === "*" && glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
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
    return source;
  };
  return new RegExp(`^${compile(pattern)}$`);
}

function includesSkillIdentifier(taskText: string, skillName: string): boolean {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`).test(taskText);
}

function skillDescription(content: string): string {
  const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/)?.[1];
  if (!frontmatter) return "";
  const document = parseDocument(frontmatter);
  if (document.errors.length) throw document.errors[0];
  const value = document.toJS() as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const description = (value as Record<string, unknown>)["description"];
  if (description !== undefined && typeof description !== "string") throw new Error("description must be a string");
  return typeof description === "string" ? description.toLowerCase() : "";
}

function descriptionMatchesTask(description: string, taskText: string): boolean {
  const ignored = new Set(["about", "after", "also", "and", "before", "for", "from", "into", "that", "the", "this", "when", "with", "you"]);
  const terms = new Set(description.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g)?.filter((term) => term.length > 2 && !ignored.has(term)) ?? []);
  const matches = [...terms].filter((term) => includesSkillIdentifier(taskText, term));
  return matches.length >= Math.min(2, terms.size) && matches.length > 0;
}

/** Return repository instructions plus instructions/rules whose declared pattern matches a work path. */
export function selectProjectGuidance(sources: ProjectGuidanceSource[], workPaths: string[], taskContext = ""): ProjectGuidanceSource[] {
  const normalized = workPaths.map((value) => value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""));
  const concretePaths = normalized.filter((target) => target !== ".");
  const taskText = taskContext.toLowerCase();
  return sources.filter((source) => {
    if (source.type === "skill") {
      if (source.diagnostic) return false;
      const skillName = path.posix.basename(path.posix.dirname(source.path)).toLowerCase();
      return includesSkillIdentifier(taskText, skillName) || descriptionMatchesTask(source.skillDescription ?? "", taskText);
    }
    if (source.scope === "repository") return true;
    if (source.scope === "directory") {
      const sourceDirectory = path.posix.dirname(source.path);
      return concretePaths.some((target) => target.startsWith(`${sourceDirectory}/`));
    }
    if (source.scope === "path-pattern") return !source.diagnostic && concretePaths.length > 0 && (source.patterns ?? []).some((pattern) => {
      const matcher = globToRegExp(pattern);
      return concretePaths.some((target) => matcher.test(target));
    });
    return false;
  });
}
