import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { safeRootPath, writeFileIfMissing } from "../infra/fs.ts";

export interface ProjectGeneration {
  format: 1;
  id: string;
  state: "active" | "switching";
  approval: string;
}

// Prior releases require a directory here on startup and before every capture.
// A regular file keeps those writers out even after the upgrade lease expires.
export const generationPath = "data/memory/pages";

export function generationFile(root: string) {
  return safeRootPath(root, generationPath);
}

const instruction = "Run mission-control memory upgrade to review the project notes transition.";

export function readProjectGeneration(root: string) {
  return readGenerationFile(generationFile(root));
}

export async function readGenerationFile(file: string): Promise<ProjectGeneration | undefined> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info || info.isDirectory()) return;
  if (!info.isFile() || info.size > 512) throw Error("Invalid project generation.");
  const marker = JSON.parse(await readFile(file, "utf8"));
  if (marker?.format !== 1 || typeof marker.id !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(marker.id) ||
      !["active", "switching"].includes(marker.state) || typeof marker.approval !== "string" ||
      !/^[a-f0-9]{64}$/.test(marker.approval) || Object.keys(marker).length !== 4) {
    throw Error("Invalid project generation.");
  }
  return marker;
}

export async function ensureProjectGeneration(root: string, seeded: boolean) {
  let current = await readProjectGeneration(root);
  if (!current && !seeded) {
    const file = generationFile(root);
    const fresh: ProjectGeneration = { format: 1, id: randomUUID(), state: "active", approval: "0".repeat(64) };
    await writeFileIfMissing(root, file, JSON.stringify(fresh));
    current = await readProjectGeneration(root);
  }
  if (current?.state !== "active") throw Error(instruction);
  return current.id;
}
