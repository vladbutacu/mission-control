import { unlink, writeFile } from "node:fs/promises";
import { ensureProjectGeneration, generationPath, readProjectGeneration } from "../bootstrap/project-generation.ts";
import { join } from "node:path";
import { readJsonFile } from "../infra/fs.ts";
import type { ProjectRecord } from "../projects/registry.ts";
import { inspectFile, projectFiles, readEnrollment, recoverProjectEdit, saveIdentity } from "../../memory/project-identity.ts";
import { bindRestoredNotes, withProjectNotes } from "../../memory/project-store.ts";

function projects(root: string) {
  return readJsonFile<ProjectRecord[]>(root, join(root, "data/state/projects.json"), []);
}

// Older restorers reject this path, so they cannot recreate a writable legacy root.
export const archivedGeneration = "data/project-generation.json";

export function installationPath(path: string) {
  return path === archivedGeneration ? generationPath : path;
}

async function activeGeneration(root: string) {
  const generation = await readProjectGeneration(root);
  if (generation?.state !== "active") throw Error("An active project memory generation is required.");
  return generation;
}

function projectDatabases(paths: readonly string[], marker: string) {
  if (paths.some(path => path !== marker && /^(?:data\/memory|data\/state\/projects\/[^/]+\/memory)\//.test(path))) {
    throw Error("Resolve legacy notes before backing up or restoring project memory.");
  }
  if (!paths.includes(marker)) throw Error("Missing project memory generation in backup.");
  return paths.filter(path => /^data\/state\/projects\/[^/]+\/notes\.db$/.test(path));
}

export async function verifyProjectInventory(root: string, paths: readonly string[]) {
  const pending = new Set(projectDatabases(paths, generationPath));
  await activeGeneration(root);
  for (const project of await projects(root)) {
    const files = projectFiles(root, project.id);
    await recoverProjectEdit(root, project);
    if (await inspectFile(files.pending)) throw Error("Finish project memory recovery before creating a backup.");
    const enrollment = await readEnrollment(root, project);
    const store = enrollment?.store;
    if (!store) continue;
    if (!pending.delete("data/state/projects/" + project.id + "/notes.db")) {
      throw Error("The project note store is missing from this backup.");
    }
    const committed = await withProjectNotes(store, notes => notes.version);
    if (committed !== enrollment?.version) throw Error("Project enrollment does not match the committed notes.");
  }
  if (pending.size) throw Error("Cannot back up project notes without their current enrollment.");
}

export async function prepareProjectRestore(source: string | undefined, stage: string, target: string, paths: readonly string[]) {
  const stores = new Set(projectDatabases(paths, archivedGeneration));
  const archived = await activeGeneration(stage);
  if (source) {
    const current = await activeGeneration(source);
    if (archived.id !== current.id || archived.approval !== current.approval) {
      throw Error("Project memory generation changed since this backup.");
    }
  }
  const restored = await projects(stage);
  if (!restored.length && !stores.size) return;
  if (!source) throw Error("Project notes require the original local enrollment to restore.");
  const enrolled = await projects(source);
  for (const frozen of restored) {
    const project = enrolled.find(item => item.id === frozen.id);
    if (!project || frozen.createdAt !== project.createdAt || frozen.status !== project.status ||
      frozen.repoPath !== project.repoPath || frozen.repositoryUrl !== project.repositoryUrl) {
      throw Error("Project enrollment changed since this backup.");
    }
    const files = projectFiles(source, project.id);
    const enrolledNote = await readEnrollment(source, project);
    const store = enrolledNote?.store;
    const path = "data/state/projects/" + project.id + "/notes.db";
    if (await inspectFile(files.pending) || (!!store !== stores.delete(path))) {
      throw Error("Project note enrollment changed since this backup.");
    }
    if (!store) continue;
    const version = await bindRestoredNotes(join(stage, path), store, join(target, path), enrolledNote?.version);
    await saveIdentity(projectFiles(stage, project.id).identity, project, store, version);
  }
  if (stores.size) throw Error("Project enrollment missing for restored notes.");
}

// Opt-in salvage never reuses a grant or makes an old note database enrollable.
export async function restoreWithoutNotes(stage: string, paths: readonly string[] | undefined) {
  if (paths) {
    const stores = projectDatabases(paths, archivedGeneration);
    await activeGeneration(stage);
    for (const path of stores) await unlink(join(stage, path));
    await unlink(join(stage, generationPath));
  }
  const restored = await projects(stage);
  if (!Array.isArray(restored)) throw Error("Invalid project registry.");
  if (restored.length) {
    for (const project of restored) project.status = "paused";
    await writeFile(join(stage, "data/state/projects.json"), JSON.stringify(restored));
  }
  await ensureProjectGeneration(stage, false);
}
