import { mkdir, readdir, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withStateWriteLease } from "../core/backup/coordination.ts";
import { withFileLock } from "../core/infra/fs.ts";
import { getProject, type ProjectRecord } from "../core/projects/registry.ts";
import { collectEvidence, type Evidence } from "./project-evidence.ts";
import { inspectFile, newProjectStore, projectFiles, readIdentity, recoverProjectEdit, saveIdentity } from "./project-identity.ts";
import { withProjectNotes, type ProjectNotes, type ProjectStore } from "./project-store.ts";

async function activeProject(root: string, projectId: string) {
  const project = await getProject(root, projectId);
  if (!project || project.status !== "active") throw Error("Project memory unavailable.");
  return project;
}

// A running session checks enrollment while it already holds the database transaction.
export async function currentProjectStore(root: string, projectId: string): Promise<ProjectStore | undefined> {
  const project = await getProject(root, projectId);
  if (!project || project.status !== "active") return;
  const files = projectFiles(root, projectId);
  if (await inspectFile(files.pending)) return;
  const store = await readIdentity(root, project);
  if (store && (await inspectFile(store.path))?.isFile()) return store;
}

async function provision(root: string, project: ProjectRecord) {
  const files = projectFiles(root, project.id);
  await recoverProjectEdit(root, project);
  const current = await readIdentity(root, project);
  const pending = await readIdentity(root, project, true);
  const db = await inspectFile(files.database);
  if (current) {
    if (!db?.isFile()) throw Error("Project store missing. Restore the verified copy.");
    if (!pending) return current;
    // A deletion may have committed between writing the next fence and publishing it.
    if (!isDeepStrictEqual(pending, { ...current, deletionGeneration: current.deletionGeneration + 1 })) {
      throw Error("Mismatched project recovery record.");
    }
    try {
      await withProjectNotes(pending, () => undefined);
    } catch {
      await withProjectNotes(current, () => undefined);
      await unlink(files.pending);
      return current;
    }
  } else {
    if (!pending && db) throw Error("Project enrollment missing. Restore the verified copy.");
    const source = await inspectFile(files.source);
    if (source && (!source.isDirectory() || (await readdir(files.source)).length)) {
      throw Error("Project notes need a verified import before use.");
    }
    await mkdir(dirname(files.database), { recursive: true });
    const store = pending ?? newProjectStore(root, project);
    if (!pending) await saveIdentity(files.pending, project, store);
    const version = await withProjectNotes({ ...store, create: true }, notes => notes.version);
    await saveIdentity(files.pending, project, store, version);
    await rename(files.pending, files.identity);
    return store;
  }
  await rename(files.pending, files.identity);
  return pending;
}

export function withProjectAccess<T>(root: string, projectId: string,
  work: (store: ProjectStore, project: ProjectRecord) => Promise<T>) {
  const { identity } = projectFiles(root, projectId);
  return withStateWriteLease(root, "project notes", () => withFileLock(root, identity, async () => {
    const project = await activeProject(root, projectId);
    return work(await provision(root, project), project);
  }));
}

export function ensureProjectStore(root: string, projectId: string) {
  return withProjectAccess(root, projectId, async store => store);
}

export function withEngineeringNotes<T>(root: string, projectId: string,
  work: (notes: ProjectNotes, store: ProjectStore) => T | Promise<T>) {
  return withProjectAccess(root, projectId, (store, project) => transact(root, project, store, work));
}

export function withProjectEvidence<T>(root: string, projectId: string,
  work: (notes: ProjectNotes, evidence: Evidence[]) => T | Promise<T>) {
  return withProjectAccess(root, projectId, async (store, project) => {
    // Serialize refreshes under the enrollment lock without holding a SQLite writer during file reads.
    const evidence = await collectEvidence(root, projectId, "live");
    const serialized = JSON.stringify(evidence);
    return transact(root, project, store, notes => {
      notes.setMetadata("project-evidence", serialized);
      return work(notes, evidence);
    });
  });
}

async function transact<T>(root: string, project: ProjectRecord, store: ProjectStore,
  work: (notes: ProjectNotes, store: ProjectStore) => T | Promise<T>) {
  const projectId = project.id;
  const files = projectFiles(root, projectId);
  let changed = false;
  const value = await withProjectNotes(store, async notes => {
    const revision = notes.revision;
    const result = await work(notes, store);
    if (!isDeepStrictEqual(store, await currentProjectStore(root, projectId))) throw Error("Project enrollment changed.");
    changed = notes.revision !== revision;
    if (changed) await saveIdentity(files.pending, project, store, notes.version);
    return result;
  });
  if (changed) await rename(files.pending, files.identity);
  return value;
}
