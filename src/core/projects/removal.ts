import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { inspectFile, projectFiles } from "../../memory/project-identity.ts";
import { safeRootPath, withFileLock, writeJsonFile } from "../infra/fs.ts";

function removalPath(root: string) {
  return safeRootPath(root, "data/project-removal.json");
}

async function clearProject(root: string, id: string) {
  const files = projectFiles(root, id);
  await rm(dirname(files.database), { recursive: true, force: true });
  await rm(files.pending, { force: true });
  await rm(files.identity, { force: true });
}

async function recoverLocked(root: string, marker: string) {
  if (!await inspectFile(marker)) return;
  const id: unknown = JSON.parse(await readFile(marker, "utf8"));
  const projects: unknown = JSON.parse(await readFile(safeRootPath(root, "data/state/projects.json"), "utf8"));
  if (typeof id !== "string" || !Array.isArray(projects) || projects.some(row => typeof row?.id !== "string")) {
    throw Error("Invalid project removal record or registry.");
  }
  // The registry rename commits removal. An earlier interruption leaves the enrollment intact.
  if (!projects.some(row => row.id === id)) await clearProject(root, id);
  await rm(marker, { force: true });
}

export async function recoverProjectRemoval(root: string) {
  const marker = removalPath(root);
  if (await inspectFile(marker)) await withFileLock(root, marker, () => recoverLocked(root, marker));
}

export async function commitProjectRemoval(root: string, id: string, unregister: () => Promise<void>) {
  const marker = removalPath(root);
  await withFileLock(root, marker, async () => {
    await recoverLocked(root, marker);
    await writeJsonFile(root, marker, id);
    await unregister();
    await clearProject(root, id);
    await rm(marker, { force: true });
  });
}
