import { createHash } from "node:crypto";
import type { ProjectRecord } from "./registry.ts";

export function projectBindingIdentity(project: ProjectRecord) {
  return createHash("sha256").update(JSON.stringify([
    project.id, project.repoPath, project.repositoryUrl ?? null, project.createdAt, project.bindingGeneration ?? null,
  ])).digest("hex");
}
