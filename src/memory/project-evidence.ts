import { isUtf8 } from "node:buffer";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { containedPath } from "../core/paths/contained.ts";
import { isProposalTicket } from "../core/proposals/ticket.ts";
import { isRunId } from "../core/tasks/run-id.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import type { HarnessTask, HarnessRun } from "../core/types.ts";
import { label, nonBlank, requireValid } from "./engine.ts";
import type { ProjectNotes } from "./project-store.ts";

export interface Evidence {
  id: string;
  sourceType: "task" | "proposal" | "run" | "run-artifact";
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
}

export function readProjectEvidence(notes: ProjectNotes): Evidence[] {
  return JSON.parse(notes.getMetadata("project-evidence") ?? "[]");
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

async function records<T>(path: string): Promise<T[]> {
  const resolved = await realpath(path).catch(missing);
  if (!resolved) return [];
  if (resolved !== path || (await stat(path)).nlink !== 1) throw Error(path + " must be an unlinked file.");
  const bytes = await readFile(path);
  let rows: unknown;
  try {
    rows = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  } catch {
    throw Error(path + " must contain a UTF-8 JSON array.");
  }
  if (!Array.isArray(rows)) throw Error(path + " must contain a JSON array.");
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw Error(path + " record " + (index + 1) + " must be an object.");
  }
  return rows;
}

const textExtensions = new Set([
  "", ".cjs", ".css", ".ts", ".json", ".jsx", ".md", ".mdx", ".py", ".sh", ".toml", ".tsx", ".txt", ".yaml", ".yml"
]);

async function artifactDocument(root: string, run: HarnessRun, artifact: string, tags: string[]): Promise<Evidence | undefined> {
  // Generated prompts include recalled notes that may since have been corrected or deleted.
  if (!label(artifact) || artifact.includes("\0") ||
      artifact.split("/").some(part => !part || part === "." || part === "..") ||
      basename(artifact).toLowerCase() === "prompt.md" || !textExtensions.has(extname(artifact).toLowerCase())) return;
  const dir = join(root, "data", "runs", run.id);
  const file = containedPath(dir, artifact);
  if (!file || await realpath(file).catch(missing) !== file) return;
  const info = await stat(file).catch(missing);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 512_000) return;
  const bytes = await readFile(file).catch(missing);
  if (!bytes || !isUtf8(bytes)) return;
  return {
    id: "run-artifact:" + run.id + ":" + artifact, sourceType: "run-artifact", title: artifact,
    content: bytes.toString("utf8"), tags, updatedAt: run.completedAt ?? info.mtime.toISOString()
  };
}

export async function evidenceReader(root: string) {
  const base = await realpath(root);
  const state = join(base, "data/state");
  const tasks = await records<HarnessTask>(join(state, "tasks.json"));
  return (project: string, mode: "import" | "live" = "import") => projectEvidence(base, tasks, project, mode);
}

export async function collectEvidence(root: string, project: string, mode: "import" | "live" = "import") {
  const read = await evidenceReader(root);
  return read(project, mode);
}

async function projectEvidence(base: string, tasks: HarnessTask[], project: string, mode: "import" | "live") {
  requireValid(label(project) && !/[\\/\0]/.test(project) && project !== "." && project !== "..");
  const documents: Evidence[] = [];
  const state = join(base, "data/state");
  for (const [index, task] of tasks.entries()) {
    if (task.projectId !== project) continue;
    if (!label(task.id) || !nonBlank(task.title)) {
      throw Error(`data/state/tasks.json record ${index + 1} has an invalid ${label(task.id) ? "title" : "id"}.`);
    }
    if (task.description != null && typeof task.description !== "string") {
      throw Error(`data/state/tasks.json record ${index + 1} has an invalid description.`);
    }
    if (task.messages != null && (!Array.isArray(task.messages) || task.messages.some(message => typeof message?.body !== "string"))) {
      throw Error(`data/state/tasks.json record ${index + 1} has invalid messages.`);
    }
    const sourceType = isProposalTicket(task) ? "proposal" : "task";
    const content = [
      task.title, task.description, task.source,
      ...(task.messages ?? []).map((message) => message.body)
    ];
    documents.push({
      id: sourceType + ":" + task.id, sourceType, title: task.title,
      content: content.filter(Boolean).join("\n"),
      tags: [task.resolution ?? deriveExecution(task), task.agent].filter(label),
      updatedAt: task.updatedAt ?? ""
    });
  }
  const runs = await records<HarnessRun>(join(state, "projects", project, "runs.json"));
  for (const [index, run] of runs.entries()) {
    if (mode === "live" && (run.projectId !== project || !isRunId(run.id))) continue;
    const location = `data/state/projects/${project}/runs.json record ${index + 1}`;
    if (run.projectId !== project || !isRunId(run.id)) throw Error(location + " has an invalid project or run ID.");
    if (!nonBlank(run.taskTitle)) throw Error(location + " has an invalid taskTitle.");
    const content = [run.taskTitle, run.agent, run.status, run.blockedReason, run.command].filter(Boolean).join("\n");
    const tags = [run.status, run.agent].filter(label);
    documents.push({
      id: "run:" + run.id, sourceType: "run", title: run.taskTitle, content, tags,
      updatedAt: run.completedAt ?? run.startedAt ?? ""
    });
    if (run.artifacts !== undefined && !Array.isArray(run.artifacts)) throw Error(location + " has invalid artifacts.");
    for (const artifact of new Set(run.artifacts ?? [])) {
      const doc = await artifactDocument(base, run, artifact, tags);
      if (doc) documents.push(doc);
    }
  }
  if (new Set(documents.map(doc => doc.id)).size !== documents.length) {
    throw Error(`Duplicate evidence ID in tasks.json or projects/${project}/runs.json.`);
  }
  return documents;
}

export async function refreshProjectEvidence(root: string, project: string, notes: ProjectNotes) {
  const documents = await collectEvidence(root, project, "live");
  notes.setMetadata("project-evidence", JSON.stringify(documents));
  return documents;
}
