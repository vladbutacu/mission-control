import path from "node:path";
import type { HarnessTask } from "../types.ts";
import type { ProjectRecord } from "./registry.ts";

type TaskScope = Pick<HarnessTask, "projectId" | "repoPath"> & { targets: { path: string }[] };

export function belongsToProject(task: TaskScope, project: Pick<ProjectRecord, "id" | "repoPath">) {
  if (task.projectId !== undefined) return task.projectId === project.id;
  function contains(candidate: string) {
    if (!path.isAbsolute(candidate) || !path.isAbsolute(project.repoPath)) return false;
    const relative = path.relative(project.repoPath, candidate);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  }
  return Boolean(task.repoPath && contains(task.repoPath)) || task.targets.some(target => contains(target.path));
}
