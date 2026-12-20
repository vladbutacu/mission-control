import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAutonomyAgentTurn } from "../src/autonomy/agent-run.ts";
import { resolveProjectEnrollment } from "../src/connectors/project-enrollment.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { createStateBackup } from "../src/core/backup/archive.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, projectDir, removeProject } from "../src/core/projects/registry.ts";
import { collectEvidence } from "../src/memory/project-evidence.ts";
import { projectFiles } from "../src/memory/project-identity.ts";
import { captureMemoryPage, listMemoryPages } from "../src/memory/store.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";

vi.hoisted(() => vi.resetModules());
let interrupt: string | undefined;
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rm: async (...args: Parameters<typeof fs.rm>) => {
    if (args[0] === interrupt) throw Error("interrupted removal");
    await fs.rm(...args);
  } };
});

let base: string, root: string, repoPath: string, id: string;
const repositoryUrl = "https://github.com/org/demo";
beforeEach(async () => {
  stubEnabledAgentToolsAsInstalled();
  base = await realpath(await mkdtemp(join(tmpdir(), "project-reenrollment-")));
  root = join(base, "state");
  repoPath = join(base, "checkout");
  await ensureHarnessRepository(root);
  execFileSync("git", ["init", "-q", repoPath]);
  id = (await onboardProject(root, { repoPath, repositoryUrl })).id;
});
afterEach(async () => {
  interrupt = undefined;
  await rm(base, { recursive: true, force: true });
});

it("isolates grants, sessions and task evidence when a checkout is replaced", async () => {
  await saveConnection(root, { id: "one", providerId: "github", status: "connected", authMethod: "token",
    accountLabel: "Example", connectedAt: new Date().toISOString(), config: { projectIds: [id] } });
  const owner = (projectId: string) => resolveProjectEnrollment(root, "github",
    { host: "github.com", slug: "org/demo" }, { projectId });
  expect(await owner(id)).toMatchObject({ id: "one" });
  await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([{ id: "old", title: "Previous", projectId: id }]));
  expect(await collectEvidence(root, id)).toHaveLength(1);
  const runner = new DeterministicAgentRunner();
  const turns = vi.spyOn(runner, "runTurn");
  const turn = (projectId: string) => runAutonomyAgentTurn(root, {
    taskId: `autonomy:project:${projectId}:test`, taskTitle: "Review", projectId, repoPath,
    stateFileName: `${projectId}/review.json`, skipSummary: "Busy", completedSummary: () => "Done",
    blockedSummary: reason => reason, buildContext: async () => "", buildPrompt: () => "Review"
  }, { runner });
  await turn(id);
  await turn(id);
  expect(turns.mock.calls[1]![0].sessionId).toBeTruthy();
  await removeProject(root, id);
  await rm(repoPath, { recursive: true });
  execFileSync("git", ["init", "-q", repoPath]);
  const replacement = await onboardProject(root, { repoPath, repositoryUrl });
  await turn(replacement.id);
  expect.soft(turns.mock.calls[2]![0].sessionId).toBeUndefined();
  expect.soft(await owner(replacement.id)).toBeNull();
  expect.soft(await collectEvidence(root, replacement.id)).not.toContainEqual(expect.objectContaining({ title: "Previous" }));
  expect(replacement.id).not.toBe(id);
});

it.each(["folder", "identity", "folder without restart"])("recovers after interruption before removing the %s", async point => {
  await captureMemoryPage(root, id, { slug: "note", title: "Old", type: "decision", content: "First" });
  const files = projectFiles(root, id);
  interrupt = point.startsWith("folder") ? projectDir(root, id) : files.identity;
  await expect(removeProject(root, id)).rejects.toThrow("interrupted removal");
  interrupt = undefined;
  expect(existsSync(files.database)).toBe(point.startsWith("folder"));
  if (point !== "folder without restart") {
    await ensureHarnessRepository(root);
    expect(existsSync(files.identity)).toBe(false);
  }
  await createStateBackup(root, join(base, "archive"));
  expect(existsSync(files.identity)).toBe(false);
  expect(existsSync(files.database)).toBe(false);
  const fresh = await onboardProject(root, { repoPath });
  expect(await listMemoryPages(root, fresh.id)).toEqual([]);
});

it("preserves the current project when removal stopped before the registry commit", async () => {
  const page = await captureMemoryPage(root, id, { slug: "note", title: "Keep", type: "decision", content: "First" });
  const marker = join(root, "data/project-removal.json");
  await writeFile(marker, JSON.stringify(id));
  await ensureHarnessRepository(root);
  expect(existsSync(marker)).toBe(false);
  expect(await listMemoryPages(root, id)).toMatchObject([{ id: page.id }]);
});
