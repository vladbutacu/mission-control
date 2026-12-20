import { lstat, readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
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

function classify(file: string, projects: ReadonlySet<string>): Entry | undefined {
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

const registryPath = "data/state/projects.json";

async function inspect(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function registryVersion(root: string) {
  const info = await inspect(path.join(root, registryPath));
  if (!info) return "missing";
  if (!info.isFile()) throw Error("Unexpected link or invalid project registry");
  // Identity catches atomic replacement. ctime also changes when a writer restores mtime.
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export async function checkRegistry(root: string, version: string) {
  if (await registryVersion(root) !== version) throw Error("Project source changed during import");
}

export interface RegistrySnapshot {
  readonly version: string;
  readonly hash: string;
  readonly owners: ReadonlySet<string>;
}

// Registry helpers bootstrap missing defaults, which would alter the evidence.
async function readRegistry(root: string): Promise<RegistrySnapshot> {
  const version = await registryVersion(root);
  const bytes = version === "missing" ? Buffer.from("[]") : await readFile(path.join(root, registryPath));
  await checkRegistry(root, version);
  const records = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  if (!Array.isArray(records)) throw new Error("Invalid project registry");
  const owners = new Set<string>();
  for (const record of records) {
    if (typeof record?.id !== "string" || !/^[\w-]+$/.test(record.id) || owners.has(record.id)) {
      throw new Error("Invalid or duplicate project");
    }
    owners.add(record.id);
  }
  return { version, owners, hash: createHash("sha256").update(bytes).digest("hex") };
}

export async function inventoryEngineeringMemory(root: string, tools: readonly { name: string }[]) {
  return (await inventory(root, tools, "audit")).report;
}

export async function inventory(root: string, tools: readonly { name: string }[], scope: "audit" | "migration",
  pinned?: { project: string; registry: RegistrySnapshot }) {
  for (const name of required) {
    if (tools.filter(tool => tool.name === name).length !== 1) throw new Error(`Expected one tool: ${name}`);
  }
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected an unlinked inventory directory");
  const files: string[] = [];
  async function walk(relative: string): Promise<void> {
    if (pinned && relative === "data/state/projects") {
      const file = path.posix.join(relative, pinned.project);
      const entry = await inspect(path.join(root, file));
      if (entry?.isDirectory()) await walk(file);
      else if (entry && !entry.isFile()) throw Error("Unexpected link or unsupported entry: " + file);
      return;
    }
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name);
      if (scope === "migration" && !migrationPath(file)) continue;
      if (entry.isSymbolicLink()) throw new Error(`Unexpected link: ${file}`);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
      else throw new Error(`Unsupported entry: ${file}`);
    }
  }
  if (pinned && !pinned.registry.owners.has(pinned.project)) throw Error("Unknown project destination");
  await walk("");
  const registry = pinned?.registry ?? await readRegistry(root);
  const entries = files.sort().flatMap(file => classify(file, registry.owners) ?? []);
  const report = {
    entries,
    quarantined: entries.filter(item => item.action === "quarantine").length,
    nonMemoryTools: [...required]
  };
  return { registry, report };
}
