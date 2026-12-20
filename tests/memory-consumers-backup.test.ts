import { switchToLegacyLayout } from "./helpers/memory-legacy.ts";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStateBackup, restoreStateBackup } from "../src/core/backup/archive.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { captureMemoryPage, deleteMemoryPage, getMemoryPage } from "../src/memory/store.ts";
import { runBackupCommand } from "../src/server/backup-cli.ts";
import { currentProjectStore } from "../src/memory/project-access.ts";

let base: string, root: string, projectId: string, archive: string, target: string;
const note = { slug: "release/decision", title: "Keep one branch", type: "decision", content: "Typed notes remain portable." };
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "mc-eng-save-"));
  root = join(base, "origin");
  archive = join(base, "backup.mcbk");
  target = join(base, "target");
  await ensureHarnessRepository(root);
  execFileSync("git", ["init", "-q", "orchard"], { cwd: root });
  projectId = (await onboardProject(root, { repoPath: join(root, "orchard") })).id;
});
afterEach(() => rm(base, { recursive: true, force: true }));

it("restores approved project notes without private records, ephemeral handles or active keys", async () => {
  const saved = await captureMemoryPage(root, projectId, note);
  const old = await currentProjectStore(root, projectId);
  await mkdir(join(root, "data/state/sam-handoffs"), { recursive: true });
  for (const path of ["sam-feedback.json", "sam-local-draft.json", "sam-handoffs/a.json", "sam-automation.json"]) {
    await writeFile(join(root, "data/state", path), JSON.stringify({ text: "PRIVATE-REHEARSAL-NOTE" }));
  }
  const manifest = await createStateBackup(root, archive);
  const bytes = await readFile(archive);
  expect(manifest.files.map(f => f.path)).toContain("data/state/projects/" + projectId + "/notes.db");
  expect(bytes.includes("PRIVATE-REHEARSAL-NOTE")).toBe(false);
  expect(bytes.includes(note.content)).toBe(false);
  expect(bytes.includes(old!.key.toString("hex"))).toBe(false);
  expect(bytes.includes(old!.key)).toBe(false);
  await runBackupCommand(["restore", archive, target], root);
  expect(await getMemoryPage(target, projectId, note.slug)).toEqual(saved);
  expect((await currentProjectStore(target, projectId))?.path).not.toEqual(old?.path);
});

it("refuses a stale backup after deletion and leaves the fresh destination unpublished", async () => {
  await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  await deleteMemoryPage(root, projectId, note.slug);
  await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow();
  await expect(readFile(join(target, "data/state/tasks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(restoreStateBackup(archive, target)).rejects.toThrow();
});

it("does not restore active access from before a project was paused", async () => {
  const { updateProject } = await import("../src/core/projects/registry.ts");
  await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  await updateProject(root, projectId, { status: "paused" });
  await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("enrollment changed");
  await expect(readFile(join(target, "data/state/projects.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses to publish a restore during a competing exclusive operation", async () => {
  const { acquireStateBackupLock } = await import("../src/core/backup/coordination.ts");
  await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  const release = await acquireStateBackupLock(root);
  try {
    await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("already in progress");
  } finally { await release(); }
  await runBackupCommand(["restore", archive, target], root);
  expect((await getMemoryPage(target, projectId, note.slug)).content).toEqual(note.content);
});

it.each(["data/memory/pages", "data/state/projects/unknown/memory/pages"])(
  "stops before putting unowned legacy notes in the engineering backup from %s", async folder => {
    if (folder === generationPath) await switchToLegacyLayout(root);
    await mkdir(join(root, folder), { recursive: true });
    const file = join(root, folder, "unsorted.md");
    await writeFile(file, "Unassigned note");
    await expect(createStateBackup(root, archive)).rejects.toThrow("legacy notes");
    await expect(readFile(archive)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(file, "utf8")).toEqual("Unassigned note");
  });

it("checks enrollment even for a project that had no notes at the time of backup", async () => {
  const { updateProject } = await import("../src/core/projects/registry.ts");
  await createStateBackup(root, archive);
  await updateProject(root, projectId, { status: "paused" });
  await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("enrollment changed");
  await expect(readFile(join(target, "data/state/projects.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects restores that could reuse the reviewed revision of an edited note", async () => {
  const first = await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  const updated = await captureMemoryPage(root, projectId,
    { ...note, id: first.id, expectedRevision: first.revision, content: "Corrected plan" });
  await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("changed");
  await expect(readFile(join(target, "data/state/projects.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await getMemoryPage(root, projectId, note.slug)).toEqual(updated);
});

it.each([true, false])("restores a missing database only from the latest saved notes, edited since backup %s", async changed => {
  const { rename } = await import("node:fs/promises");
  const first = await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  if (changed) await captureMemoryPage(root, projectId,
    { ...note, id: first.id, expectedRevision: first.revision, content: "Current, reviewed plan" });
  const original = (await currentProjectStore(root, projectId))!;
  await rename(original.path, original.path + ".offline");
  if (changed) {
    await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("changed");
    await expect(readFile(join(target, "data/state/projects.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await runBackupCommand(["restore", archive, target], root);
    expect(await getMemoryPage(target, projectId, note.slug)).toEqual(first);
  }
});

const generationPath = "data/memory/pages";
const generationEntry = "data/project-generation.json";

it("requires a generation before backing up even without project records", async () => {
  const empty = join(base, "empty");
  await ensureHarnessRepository(empty);
  await rm(join(empty, generationPath), { recursive: true, force: true });
  await expect(createStateBackup(empty, archive)).rejects.toThrow("generation");
  await expect(readFile(archive)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a project restore after loss of the original enrollment", async () => {
  await captureMemoryPage(root, projectId, note);
  await createStateBackup(root, archive);
  await rm(join(root, "data/project-access", projectId + ".json"));
  await expect(runBackupCommand(["restore", archive, target], root)).rejects.toThrow("enrollment changed");
  await expect(readFile(join(target, generationPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves the active generation in a standalone restore without projects", async () => {
  const empty = join(base, "empty");
  await ensureHarnessRepository(empty);
  const manifest = await createStateBackup(empty, archive);
  expect(manifest.files.map(item => item.path)).toContain(generationEntry);
  expect(manifest.files.map(item => item.path)).not.toContain(generationPath);
  await restoreStateBackup(archive, target);
  expect(await readFile(join(target, generationPath))).toEqual(await readFile(join(empty, generationPath)));
});

it.each(["id", "approval", "missing", "switching", "malformed"])(
  "checks the original generation before restoring an empty installation after a change to %s", async change => {
    const empty = join(base, "empty");
    await ensureHarnessRepository(empty);
    await createStateBackup(empty, archive);
    const file = join(empty, generationPath);
    const marker = JSON.parse(await readFile(file, "utf8"));
    if (change === "id") marker.id = randomUUID();
    if (change === "approval") marker.approval = createHash("sha256").update(randomUUID()).digest("hex");
    if (change === "switching") marker.state = "switching";
    if (change === "missing") await rm(file);
    else await writeFile(file, change === "malformed" ? "{" : JSON.stringify(marker));
    await expect(runBackupCommand(["restore", archive, target], empty)).rejects.toThrow();
    await expect(readFile(join(target, generationPath))).rejects.toMatchObject({ code: "ENOENT" });
    if (change === "switching" || change === "malformed") {
      await expect(createStateBackup(empty, archive + ".new")).rejects.toThrow();
    }
  });

it.each(["missing", "switching", "malformed"])("rejects a checksummed archive with a %s marker", async change => {
  const marker = JSON.parse(await readFile(join(root, generationPath), "utf8"));
  const payload = change === "missing" ? "" : change === "malformed" ? "{" : JSON.stringify({ ...marker, state: "switching" });
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const files = payload ? [{ path: generationEntry, sha256: sha256(payload), size: Buffer.byteLength(payload) }] : [];
  const manifest = { format: "mission-control-state-backup", version: 1, createdAt: new Date().toISOString(), files, exclusions: [] };
  const header = Buffer.from(JSON.stringify({ manifest, sha256: sha256(JSON.stringify(manifest)) }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  await writeFile(archive, Buffer.concat([Buffer.from("MCBK0001"), size, header, Buffer.from(payload)]));
  await expect(restoreStateBackup(archive, target)).rejects.toThrow(change === "malformed" ? SyntaxError : /generation/);
  await expect(readFile(join(target, generationPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("recovers unrelated state without enrollment while discarding notes and pausing projects", async () => {
  await captureMemoryPage(root, projectId, note);
  await writeFile(join(root, "kernel", "operator.md"), "Keep this policy");
  const notice = await runBackupCommand(["create", archive], root);
  await deleteMemoryPage(root, projectId, note.slug);
  await rm(root, { recursive: true });
  await runBackupCommand(["restore", archive, target, "--without-project-notes"], root);
  expect(notice).toContain("--without-project-notes");
  expect(await readFile(join(target, "kernel", "operator.md"), "utf8")).toBe("Keep this policy");
  expect(JSON.parse(await readFile(join(target, "data/state/projects.json"), "utf8")))
    .toContainEqual(expect.objectContaining({ id: projectId, status: "paused" }));
  await expect(readFile(join(target, "data/state/projects", projectId, "notes.db"))).rejects.toMatchObject({ code: "ENOENT" });
  await ensureHarnessRepository(target);
  await expect(getMemoryPage(target, projectId, note.slug)).rejects.toThrow("not found");
});

it.each([false, true])("restores unrelated notes after loss of a search-only database, interrupted creation %s", async interrupted => {
  const { searchMemoryIndex } = await import("../src/memory/index.ts");
  const { projectFiles, newProjectStore, saveIdentity } = await import("../src/memory/project-identity.ts");
  const saved = await captureMemoryPage(root, projectId, note);
  const repoPath = join(root, "second");
  execFileSync("git", ["init", "-q", repoPath]);
  const second = await onboardProject(root, { repoPath });
  const files = projectFiles(root, second.id);
  if (interrupted) await saveIdentity(files.pending, second, newProjectStore(root, second));
  await searchMemoryIndex(root, second.id, "anything");
  await createStateBackup(root, archive);
  await rm(files.database);
  await runBackupCommand(["restore", archive, target], root);
  expect(await getMemoryPage(target, projectId, note.slug)).toEqual(saved);
  expect(await searchMemoryIndex(target, second.id, "anything")).toEqual([]);
});

it("backs up the committed notes after an interrupted enrollment update", async () => {
  const identity = await import("../src/memory/project-identity.ts");
  const saved = await captureMemoryPage(root, projectId, note);
  const persist = identity.saveIdentity;
  const fault = vi.spyOn(identity, "saveIdentity").mockImplementationOnce(async (...args) => {
    await persist(...args);
    throw Error("power loss");
  });
  await expect(captureMemoryPage(root, projectId, {
    ...note, id: saved.id, expectedRevision: saved.revision, content: "Uncommitted"
  })).rejects.toThrow("power loss");
  fault.mockRestore();
  await ensureHarnessRepository(root);
  await createStateBackup(root, archive);
  await rm(identity.projectFiles(root, projectId).database);
  await runBackupCommand(["restore", archive, target], root);
  expect(await getMemoryPage(target, projectId, note.slug)).toEqual(saved);
});

it("publishes the committed enrollment after interruption before the final rename", async () => {
  const { projectFiles } = await import("../src/memory/project-identity.ts");
  const files = projectFiles(root, projectId);
  const first = await captureMemoryPage(root, projectId, note);
  const previous = await readFile(files.identity);
  const saved = await captureMemoryPage(root, projectId, {
    ...note, id: first.id, expectedRevision: first.revision, content: "Committed"
  });
  await writeFile(files.pending, await readFile(files.identity), { mode: 0o600 });
  await writeFile(files.identity, previous);
  await createStateBackup(root, archive);
  await rm(files.database);
  await runBackupCommand(["restore", archive, target], root);
  expect(await getMemoryPage(target, projectId, note.slug)).toEqual(saved);
});
