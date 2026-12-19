import { isUtf8 } from "node:buffer";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { containedPath } from "../core/paths/contained.ts";
import { isProposalTicket } from "../core/proposals/ticket.ts";
import { isRunId } from "../core/tasks/run-id.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import type { HarnessTask, HarnessRun } from "../core/types.ts";
import { label, requireValid } from "./engine.ts";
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
  requireValid(resolved === path && (await stat(path)).nlink === 1);
  const rows = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(await readFile(path)));
  requireValid(Array.isArray(rows));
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

export async function collectEvidence(root: string, project: string, mode: "import" | "live" = "import") {
  requireValid(label(project) && !/[\\/\0]/.test(project) && project !== "." && project !== "..");
  const documents: Evidence[] = [];
  const base = await realpath(root);
  const state = join(base, "data/state");
  const tasks = await records<HarnessTask>(join(state, "tasks.json"));
  for (const task of tasks) {
    if (task.projectId !== project) continue;
    requireValid(label(task.id) && label(task.title));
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
  for (const run of runs) {
    if (mode === "live" && (run.projectId !== project || !isRunId(run.id))) continue;
    requireValid(run.projectId === project && isRunId(run.id) && label(run.taskTitle));
    const content = [run.taskTitle, run.agent, run.status, run.blockedReason, run.command].filter(Boolean).join("\n");
    const tags = [run.status, run.agent].filter(label);
    documents.push({
      id: "run:" + run.id, sourceType: "run", title: run.taskTitle, content, tags,
      updatedAt: run.completedAt ?? run.startedAt ?? ""
    });
    requireValid(run.artifacts === undefined || Array.isArray(run.artifacts));
    for (const artifact of new Set(run.artifacts ?? [])) {
      const doc = await artifactDocument(base, run, artifact, tags);
      if (doc) documents.push(doc);
    }
  }
  requireValid(new Set(documents.map((doc) => doc.id)).size === documents.length);
  return documents;
}

export async function refreshProjectEvidence(root: string, project: string, notes: ProjectNotes) {
  const documents = await collectEvidence(root, project, "live");
  notes.setMetadata("project-evidence", JSON.stringify(documents));
  return documents;
}
