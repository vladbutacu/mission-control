import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeRootPath } from "../core/infra/fs.ts";
import type { ProjectRecord } from "../core/projects/registry.ts";
import { integer, label, requireValid } from "./engine.ts";
import { withProjectNotes, type ProjectStore } from "./project-store.ts";

export function projectFiles(root: string, projectId: string) {
  requireValid(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(projectId));
  const folder = safeRootPath(realpathSync(root), "data/state/projects/" + projectId);
  const identity = safeRootPath(root, "data/project-access/" + projectId + ".json");
  return { identity, pending: identity + ".next", database: join(folder, "notes.db"),
    source: join(folder, "memory", "pages") };
}

export function newProjectStore(root: string, project: ProjectRecord): ProjectStore {
  return {
    key: randomBytes(32), path: projectFiles(root, project.id).database, deletionGeneration: 0, create: false,
    scope: { domain: "project", store: randomUUID(), project: project.id, generation: 1 },
  };
}

export async function inspectFile(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

export async function readEnrollment(root: string, project: ProjectRecord, pending = false) {
  const files = projectFiles(root, project.id);
  const file = pending ? files.pending : files.identity;
  const stat = await inspectFile(file);
  if (!stat) return;
  requireValid(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0);
  const data = JSON.parse(await readFile(file, "utf8"));
  const { scope, deletionGeneration, key, version } = data;
  requireValid(version === undefined || (typeof version === "string" && /^[a-f0-9]{64}$/.test(version)));
  requireValid(data.createdAt === project.createdAt && label(data.createdAt) && scope?.domain === "project" &&
    scope.project === project.id && label(scope.store) && integer(scope.generation) &&
    integer(deletionGeneration) && typeof key === "string" && /^[a-f0-9]{64}$/.test(key));
  const store: ProjectStore = { path: files.database, key: Buffer.from(key, "hex"), scope, deletionGeneration, create: false };
  return { store, version: version as string | undefined };
}

export async function readIdentity(root: string, project: ProjectRecord, pending = false) {
  return (await readEnrollment(root, project, pending))?.store;
}

// Caller holds the enrollment lock or an exclusive backup lease. Deletions have a separate fence.
export async function recoverProjectEdit(root: string, project: ProjectRecord) {
  const next = await readEnrollment(root, project, true);
  if (!next) return;
  const previous = await readEnrollment(root, project);
  if (!previous || !isDeepStrictEqual(previous.store, next.store)) return;
  const committed = await withProjectNotes(previous.store, notes => notes.version);
  const files = projectFiles(root, project.id);
  if (committed === next.version) await rename(files.pending, files.identity);
  else if (committed === previous.version) await unlink(files.pending);
  else throw Error("Project edit does not match the committed notes.");
}

export async function saveIdentity(file: string, project: ProjectRecord, store: ProjectStore, version?: string) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  const data = { createdAt: project.createdAt, scope: store.scope, version, deletionGeneration: store.deletionGeneration,
    key: store.key.toString("hex") };
  await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await rename(temp, file);
}
