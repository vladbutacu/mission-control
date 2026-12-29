import { realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { onboardProject, readStoredProjects } from "../../src/core/projects/registry.ts";

export async function boundList(root: string, list = "list-1") {
  const repoPath = join(await realpath(root), "sync-checkout");
  let project = (await readStoredProjects(root)).find(p => p.repoPath === repoPath);
  if (!project) {
    execFileSync("git", ["init", "-q", repoPath]);
    project = await onboardProject(root, { repoPath });
  }
  return { subscribedListIds: [list], listProjectBindings: { [list]: project.id } };
}
