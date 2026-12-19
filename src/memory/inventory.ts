import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

const required = [
  "define_project_job", "kernel_read", "list_hooks", "list_runs", "list_skills", "list_tasks",
  "propose_hook", "propose_rule", "propose_skill", "read_run", "read_skill", "read_task",
  "tech_debt_capture", "validate_project_job"
];

interface Entry {
  file: string;
  owner: string | null;
  action: "stage" | "quarantine" | "preserve" | "rebuild" | "review";
}

function classify(file: string, projects: Set<string>): Entry | undefined {
  const match = /^data\/state\/projects\/([^/]+)\/(memory|memory-index)\/(.+)$/.exec(file);
  if (/^data\/(state\/)?memory-index\//.test(file)) {
    return { file, owner: null, action: "rebuild" };
  }
  if (match || file.startsWith("data/memory/")) {
    const id = match?.[1];
    const owner = id && projects.has(id) ? id : null;
    if (match?.[2] === "memory-index") {
      return { file, owner, action: "rebuild" };
    }
    const authored = owner && match && /^pages\/.+\.md$/.test(match[3] ?? "");
    return { file, owner, action: authored ? "stage" : "quarantine" };
  }
  if (/^(kernel|skills|workflows|backups|data\/backups|data\/state\/(backups|runtime-asset-backups|mcp-audit)|config)\//.test(file)) {
    return { file, owner: "operator", action: "preserve" };
  }
  if (file === "data/state/agent-config.json" || /(^|\/)(prompt\.md|[^/]*mcp[^/]*\.json|agents\.json)$/.test(file)) {
    return { file, owner: "operator", action: "review" };
  }
}

function migrationPath(file: string) {
  return ["data", "data/state", "data/state/projects", "data/state/projects.json"].includes(file) ||
    /^data\/(?:state\/)?memory(?:-index)?(?:\/|$)/.test(file) ||
    /^data\/state\/projects\/[^/]+(?:$|\/memory(?:-index)?(?:\/|$))/.test(file);
}

// Use an offline copy. Registry helpers bootstrap missing defaults, which would alter the evidence.
export async function inventoryEngineeringMemory(root: string, tools: readonly { name: string }[], scope: "audit" | "migration" = "audit", project?: string) {
  for (const name of required) {
    if (tools.filter(tool => tool.name === name).length !== 1) throw new Error(`Expected one tool: ${name}`);
  }
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected an unlinked inventory directory");
  const files: string[] = [];
  async function walk(relative: string): Promise<void> {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name);
      if (scope === "migration" && !migrationPath(file)) continue;
      if (project && relative === "data/state/projects" && entry.name !== project) continue;
      if (entry.isSymbolicLink()) throw new Error(`Unexpected link: ${file}`);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
      else throw new Error(`Unsupported entry: ${file}`);
    }
  }
  await walk("");
  const registry = "data/state/projects.json";
  const projects = new Set<string>();
  if (files.includes(registry)) {
    const records = JSON.parse(await readFile(path.join(root, registry), "utf8"));
    if (!Array.isArray(records)) throw new Error("Invalid project registry");
    for (const record of records) {
      if (typeof record?.id !== "string" || !/^[\w-]+$/.test(record.id) || projects.has(record.id)) {
        throw new Error("Invalid or duplicate project");
      }
      projects.add(record.id);
    }
  }
  const entries = files.sort().flatMap(file => classify(file, projects) ?? []);
  return {
    entries,
    quarantined: entries.filter(item => item.action === "quarantine").length,
    nonMemoryTools: [...required]
  };
}
