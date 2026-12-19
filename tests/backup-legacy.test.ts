import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { runBackupCommand } from "../src/server/backup-cli.ts";
import { runMemoryCommand } from "../src/server/memory-cli.ts";
import { switchToLegacyLayout, writeLegacyPage } from "./helpers/memory-legacy.ts";

let base: string, root: string, id: string, archive: string, target: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "legacy-backup-"));
  root = join(base, "origin");
  archive = join(base, "snapshot.mcbk");
  target = join(base, "restored");
  await ensureHarnessRepository(root);
  execFileSync("git", ["init", "-q", join(base, "repo")]);
  id = (await onboardProject(root, { repoPath: join(base, "repo") })).id;
  await switchToLegacyLayout(root);
  await writeLegacyPage(root, id, { slug: "first", title: "Original", type: "note", content: "Keep me" });
});
afterEach(() => rm(base, { recursive: true, force: true }));

it("backs up an untouched legacy layout and restores it directly to upgrade preview", async () => {
  const page = "data/state/projects/" + id + "/memory/pages/first.md";
  const original = await readFile(join(root, page));
  expect(await runBackupCommand(["create", archive], root)).toContain("plaintext");
  expect(await runBackupCommand(["restore", archive, target], root)).toContain("memory upgrade");
  expect(await readFile(join(target, page))).toEqual(original);
  expect(await runMemoryCommand(["upgrade"], target)).toContain("1 project and 1 note");
  expect(await readFile(join(root, page))).toEqual(original);
});

it("refuses a legacy directory mixed with an encrypted database or a pending switch", async () => {
  for (const path of ["data/state/projects/" + id + "/notes.db", "data/project-switch.json"]) {
    await writeFile(join(root, path), "{}");
    await expect(runBackupCommand(["create", archive], root)).rejects.toThrow();
    await rm(join(root, path));
  }
});

// Version 0.23 had no layout field. It included generated prompts and project indexes.
async function previousArchive() {
  const entries = [
    ["data/state/tasks.json", "[]"], ["data/state/runs.json", "[]"],
    ["data/state/projects.json", await readFile(join(root, "data/state/projects.json"), "utf8")],
    ["data/state/projects/" + id + "/memory/pages/first.md", await readFile(join(root, "data/state/projects", id, "memory/pages/first.md"), "utf8")],
    ["data/state/memory-index/derived.json", "{}"], ["data/runs/run/prompt.md", "derived"]
  ] as const;
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const manifest = {
    format: "mission-control-state-backup", version: 1, createdAt: new Date().toISOString(),
    files: entries.map(([path, value]) => ({ path, size: Buffer.byteLength(value), sha256: digest(value) })),
    exclusions: [
      "Connector credentials: data/state/connector-tokens.json", "Live server identity and transient locks",
      "MCP audit arguments and results", "Rebuildable operational history search index",
      "Referenced worktrees and temporary workspaces", "External repositories, provider credentials, and machine keychains",
      "Credential-bearing agent settings are redacted; reconfigure custom provider environment values"
    ]
  };
  const header = Buffer.from(JSON.stringify({ manifest, sha256: digest(JSON.stringify(manifest)) }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([Buffer.from("MCBK0001"), size, header, ...entries.map(([, value]) => Buffer.from(value))]);
}

it.each([false, true])("recovers a 0.23 archive with omission set to %s", async omit => {
  await writeFile(archive, await previousArchive());
  await runBackupCommand(["restore", archive, target, ...(omit ? ["--without-project-notes"] : [])], root);
  for (const path of ["data/runs/run/prompt.md", "data/state/memory-index/derived.json"]) {
    await expect(readFile(join(target, path))).rejects.toMatchObject({ code: "ENOENT" });
  }
  if (!omit) {
    expect(await runMemoryCommand(["upgrade"], target)).toContain("1 project and 1 note");
    return;
  }
  await ensureHarnessRepository(target);
  expect(JSON.parse(await readFile(join(target, "data/state/projects.json"), "utf8"))[0].status).toBe("paused");
  await expect(readFile(join(target, "data/state/projects", id, "memory/pages/first.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("verifies even discarded payloads before publishing a legacy restore", async () => {
  const bytes = await previousArchive();
  bytes[bytes.length - 1] = 0;
  await writeFile(archive, bytes);
  await expect(runBackupCommand(["restore", archive, target, "--without-project-notes"], root)).rejects.toThrow(/checksum/);
  await mkdir(target);
});
