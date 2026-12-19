import { mkdir, mkdtemp, symlink, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStateBackup, restoreStateBackup } from "../src/core/backup/archive.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

import { original, previousInstallation } from "./helpers/memory-cutover.ts";
import { getMemoryPage, listMemoryPages, captureMemoryPage, deleteMemoryPage } from "../src/memory/store.ts";
import { readProjectGeneration } from "../src/core/bootstrap/project-generation.ts";
import { writeLegacyPage } from "./helpers/memory-legacy.ts";
import { runMemoryCommand } from "../src/server/memory-cli.ts";

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "project-switch-"));
  root = join(base, "origin");
});
afterEach(() => rm(base, { recursive: true, force: true }));

it("refuses the previous writer on a new installation after restart", async () => {
  await ensureHarnessRepository(root);
  await ensureHarnessRepository(root);
  // Every save in the previous release first creates this directory recursively.
  await expect(mkdir(join(root, "data/memory/pages"), { recursive: true })).rejects.toMatchObject({ code: "EEXIST" });
});

it("keeps the original installation usable through preview and refuses to start a second writer", async () => {
  const { page, bytes, config, external } = await previousInstallation(root);
  const before = await preview();
  expect(await preview()).toEqual(before);
  await expect(ensureHarnessRepository(root)).rejects.toThrow("mission-control memory upgrade");
  await expect(getMemoryPage(root, "alpha", original.slug)).rejects.toThrow("memory upgrade");
  await expect(mkdir(join(root, "data/memory/pages"), { recursive: true })).resolves.toBeUndefined();
  expect(await readFile(external, "utf8")).toEqual(config);
  expect(await readFile(page)).toEqual(bytes);
});

async function preview() {
  const result = await runMemoryCommand(["upgrade"], root);
  expect(result).toMatch(/2 projects.*2 notes/);
  const approval = result.match(/--confirm ([a-f0-9]{64})\b/)?.[1];
  expect(approval).toBeDefined();
  return approval!;
}

function confirm(approval: string) {
  return runMemoryCommand(["upgrade", "--confirm", approval], root);
}

it("switches two projects once, retaining exact originals, later writes and erasures", async () => {
  const { page, bytes, config, external } = await previousInstallation(root);
  const approval = await preview();
  await confirm(approval);
  const marker = await readProjectGeneration(root);
  expect(marker).toMatchObject({ state: "active", approval });
  await expect(readFile(page)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(root, "data/project-history", marker!.id, "alpha/memory/pages/orchard/soil.md"))).toEqual(bytes);
  expect(await readFile(external, "utf8")).toEqual(config);
  expect(await getMemoryPage(root, "alpha", original.slug)).toMatchObject(original);
  expect(await getMemoryPage(root, "beta", original.slug)).toMatchObject({ content: "Private to the second project" });
  await captureMemoryPage(root, "alpha", { ...original, slug: "after" });
  await deleteMemoryPage(root, "alpha", original.slug);
  await confirm(approval);
  expect((await listMemoryPages(root, "alpha")).map(item => item.slug)).toEqual(["after"]);
  expect((await listMemoryPages(root, "beta")).map(item => item.slug)).toEqual([original.slug]);
  await expect(mkdir(join(root, "data/memory/pages"), { recursive: true })).rejects.toMatchObject({ code: "EEXIST" });
});

it("requires a fresh preview if the previous writer changes the source", async () => {
  await previousInstallation(root);
  const approval = await preview();
  await writeLegacyPage(root, "alpha", { ...original, content: "Changed after review" });
  await expect(confirm(approval)).rejects.toThrow("preview changed");
  expect(await readProjectGeneration(root)).toBeUndefined();
  const next = await preview();
  expect(approval).not.toEqual(next);
  await confirm(next);
  expect((await getMemoryPage(root, "alpha", original.slug)).content).toEqual("Changed after review");
});

it("does not claim an orphaned store or leave it out of the preview silently", async () => {
  const { bytes, page } = await previousInstallation(root);
  const orphan = join(root, "data/state/projects/unknown");
  await mkdir(orphan);
  await writeFile(join(orphan, "notes.db"), "unassigned");
  await expect(runMemoryCommand(["upgrade"], root)).rejects.toThrow("existing project store");
  expect(await readFile(page)).toEqual(bytes);
  expect(await readFile(join(orphan, "notes.db"), "utf8")).toEqual("unassigned");
});

it("shows a count for unresolved sources and leaves unassigned pages alone", async () => {
  await previousInstallation(root);
  const unassigned = join(root, "data/memory/pages/unassigned.md");
  await writeFile(unassigned, "Someone else's note");
  await expect(runMemoryCommand(["upgrade"], root)).rejects.toThrow("Resolve 1");
  expect(await readFile(unassigned, "utf8")).toEqual("Someone else's note");
});

it("backs up an upgraded project without archived originals and refuses stale restoration", async () => {
  await previousInstallation(root);
  await confirm(await preview());
  const archive = join(base, "upgrade.mcbk");
  const target = join(base, "restored");
  const { files } = await createStateBackup(root, archive);
  expect(files.some(item => item.path.includes("project-history") || item.path.includes("project-access"))).toBe(false);
  await restoreStateBackup(archive, target, root);
  expect(await getMemoryPage(target, "alpha", original.slug)).toMatchObject(original);
  await expect(mkdir(join(target, "data/memory/pages"), { recursive: true })).rejects.toMatchObject({ code: "EEXIST" });
  await deleteMemoryPage(root, "alpha", original.slug);
  await expect(restoreStateBackup(archive, join(base, "stale"), root)).rejects.toThrow();
  expect(await listMemoryPages(root, "alpha")).toEqual([]);
});

it("rejects automation or malformed options without activating anything", async () => {
  await previousInstallation(root);
  const digest = await preview();
  for (const tail of [["--yes"], ["--confirm"], ["--confirm", digest, "--cancel"], ["--confirm", "other"]]) {
    await expect(runMemoryCommand(["upgrade", ...tail], root)).rejects.toThrow("Usage");
  }
  expect(await preview()).toEqual(digest);
});

it("upgrades through retained worktree dependencies and preserves modification dates until edited", async () => {
  await previousInstallation(root);
  const bin = join(root, "data/state/worktrees/example/node_modules/.bin");
  await mkdir(bin, { recursive: true });
  await symlink("../vite/bin/vite.js", join(bin, "vite"));
  const link = join(root, "data/state/projects/alpha/memory/pages/outside");
  await symlink(bin, link);
  await expect(runMemoryCommand(["upgrade"], root)).rejects.toThrow(/link/);
  await rm(link);
  await confirm(await preview());
  await ensureHarnessRepository(root);
  const imported = await getMemoryPage(root, "alpha", original.slug);
  expect(imported.updatedAt).toBe("2026-03-10T09:00:00.000Z");
  expect((await listMemoryPages(root, "alpha"))[0]?.updatedAt).toBe(imported.updatedAt);
  const edited = await captureMemoryPage(root, "alpha", {
    ...original, content: "Updated body", id: imported.id, expectedRevision: imported.revision,
  });
  expect(edited.updatedAt).not.toBe(imported.updatedAt);
});
