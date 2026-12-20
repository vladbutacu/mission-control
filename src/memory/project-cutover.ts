import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireStateBackupLock, BACKUP_EXCLUSIVE_LOCK_PATH } from "../core/backup/coordination.ts";
import {
  generationFile, readGenerationFile, readProjectGeneration, type ProjectGeneration
} from "../core/bootstrap/project-generation.ts";
import { safeRootPath, writeJsonFile } from "../core/infra/fs.ts";
import { inspectFile } from "./project-identity.ts";
import { inspectUpgrade, publishUpgrade, stageUpgrade, stagingPath, verifyPreparedUpgrade } from "./project-staging.ts";

type Point = "drained" | "staged" | "switching" | "published" | "active";
type Checkpoint = (point: Point) => void | Promise<void>;

function pendingFile(root: string) {
  return safeRootPath(root, "data/project-switch.json");
}

async function installation(location: string) {
  if (!(await lstat(location)).isDirectory()) throw Error("Choose a local installation directory.");
  const root = await realpath(location);
  if (!(await inspectFile(safeRootPath(root, "data/state/tasks.json")))?.isFile()) {
    throw Error("No Mission Control installation found.");
  }
  return root;
}

export async function previewUpgrade(location: string) {
  const root = await installation(location);
  const marker = await readProjectGeneration(root);
  if (marker?.state === "active" && marker.approval !== "0".repeat(64) &&
      await inspectFile(join(root, BACKUP_EXCLUSIVE_LOCK_PATH))) {
    return { state: "locked" as const, approval: marker.approval };
  }
  if (marker) return marker;
  if (await inspectFile(pendingFile(root))) throw Error("Interrupted preparation. Run mission-control memory upgrade --cancel.");
  const { projects, notes, approval } = await inspectUpgrade(root);
  return { state: "preview" as const, projects: projects.length, notes, approval };
}

async function discardPreparation(root: string) {
  const file = pendingFile(root);
  const pending = await readGenerationFile(file);
  if (!pending) return;
  if (pending.state !== "switching" || await readProjectGeneration(root)) throw Error("Recovery must finish forward.");
  const stage = stagingPath(root, pending);
  const info = await inspectFile(stage);
  if (info) {
    if (!info.isDirectory() || await realpath(stage) !== stage) throw Error("Unexpected project staging directory.");
    const proof = await inspectFile(join(stage, "owner"));
    if (!proof) {
      // A failure before the link was made can leave only an empty directory.
      await rmdir(stage);
    } else {
      const expected = await lstat(file, { bigint: true });
      const owner = await lstat(join(stage, "owner"), { bigint: true });
      if (expected.dev !== owner.dev || expected.ino !== owner.ino) throw Error("Unrecognized project staging directory.");
      // Keep proof of ownership until cleanup has finished, including on retry.
      const entries = await readdir(stage);
      if (entries.some(name => !["owner", "import", "ready", "plan.json"].includes(name))) {
        throw Error("Unexpected content in the project staging directory.");
      }
      for (const name of entries) {
        if (name !== "owner") await rm(join(stage, name), { recursive: true });
      }
      await unlink(join(stage, "owner"));
      await rmdir(stage);
    }
  }
  await mkdir(generationFile(root), { recursive: true });
  await unlink(file);
}

async function prepare(root: string, approval: string, checkpoint: Checkpoint) {
  const preview = await inspectUpgrade(root);
  if (approval !== preview.approval) throw Error("The project notes preview changed. Review it again.");
  const marker: ProjectGeneration = { format: 1, id: randomUUID(), state: "switching", approval };
  const pending = pendingFile(root);
  const stage = stagingPath(root, marker);
  await writeJsonFile(root, pending, marker);
  try {
    await mkdir(stage, { mode: 0o700 });
    await link(pending, join(stage, "owner"));
    await writeFile(join(stage, "plan.json"), JSON.stringify(preview.plan), { flag: "wx", mode: 0o600 });
    await stageUpgrade(root, stage, preview);
    await checkpoint("staged");
    await verifyPreparedUpgrade(root, stage, preview);
    if ((await inspectUpgrade(root)).approval !== approval) throw Error("Project sources changed during preparation.");
    await rmdir(generationFile(root));
    await rename(pending, generationFile(root));
    return marker;
  } catch (error) {
    await discardPreparation(root);
    throw error;
  }
}

// The same lease drains both binaries. Before publication the old store remains
// authoritative. Afterwards both binaries wait for every project to reconcile.
export async function switchProjectMemory(location: string, decision: string, checkpoint: Checkpoint = () => {}) {
  const root = await installation(location);
  const release = await acquireStateBackupLock(root);
  try {
    await checkpoint("drained");
    const current = await readProjectGeneration(root);
    if (current && current.approval !== decision) throw Error("This generation can only recover forward.");
    if (current?.state === "active") return "active";
    if (!current) {
      await discardPreparation(root);
      if (decision === "cancel") return "cancelled";
    }
    const marker = current ?? await prepare(root, decision, checkpoint);
    await checkpoint("switching");
    await publishUpgrade(root, marker, async () => { await checkpoint("published"); });
    await writeJsonFile(root, generationFile(root), { ...marker, state: "active" });
    await checkpoint("active");
    return "active";
  } finally {
    await release();
  }
}
