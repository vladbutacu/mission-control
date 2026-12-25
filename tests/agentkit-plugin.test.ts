import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { agentKitPluginRoot } from "../src/core/plugins/agentkit-state.ts";
import { createRun, updateRun } from "../src/core/tasks/runs.ts";
import { stageArchive } from "../src/core/plugins/agentkit-release.ts";
import { writeAgentKitFixture } from "./helpers/agentkit-release.ts";
import { AgentKitManager } from "../src/core/plugins/agentkit-manager.ts";
import { isNewerAgentKitVersion } from "../src/core/plugins/version.ts";

it("compares stable AgentKit versions numerically", () => {
  expect(isNewerAgentKitVersion("1.10.0", "1.9.9")).toBe(true);
  expect(isNewerAgentKitVersion("1.9.9", "1.10.0")).toBe(false);
  expect(isNewerAgentKitVersion("1.2.0", "1.2.0")).toBe(false);
  expect(isNewerAgentKitVersion("1.2.0-beta", "1.1.0")).toBe(false);
});

it("previews affected workflows, preserves a disconnected shared installation and removes only its managed copy", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-plugin-"));
  const root = path.join(box, "harness"),
    shared = path.join(box, "shared");
  async function plugin(dir: string, version: string) {
    await writeAgentKitFixture(dir);
    await mkdir(path.join(dir, ".codex-plugin"), { recursive: true });
    await mkdir(path.join(dir, "skills", "engineering"), { recursive: true });
    await writeFile(
      path.join(dir, ".codex-plugin/plugin.json"),
      JSON.stringify({ name: "agentkit", version, skills: "./skills" })
    );
    await writeFile(path.join(dir, "skills/engineering/SKILL.md"), "# Engineering\n");
    return dir;
  }
  try {
    await plugin(shared, "0.1.0");
    vi.stubEnv("HARNESS_AGENTKIT_ROOT", shared);
    await ensureHarnessRepository(root);
    const release = { version: "0.2.0", digest: "sha256:" + "a".repeat(64), size: 321 };
    const manager = new AgentKitManager(root, {
      latest: async () => release,
      published: async () => release,
      stage: async (_release, dir) => plugin(path.join(dir, "agentkit"), release.version)
    });
    const start = await manager.status();
    expect(start).toMatchObject({ mode: "shared", installedVersion: "0.1.0" });
    expect(start.affectedWorkflows.some((w) => w.id === "code-feature")).toBe(true);
    await expect(manager.apply({ action: "disconnect", fingerprint: "stale" })).rejects.toThrow(/changed/i);
    const file = path.join(root, "workflows/code-feature.yml");
    const definition = await readFile(file, "utf8");
    await writeFile(file, definition.replace("name: Code Feature", "name: Updated Code Feature"));
    await expect(manager.apply({ action: "disconnect", fingerprint: start.fingerprint })).rejects.toThrow(/changed/i);
    await writeFile(file, definition);
    const practice = path.join(shared, "skills/design/references/product-discovery.md");
    const savedPractice = await readFile(practice);
    await rm(practice);
    const partial = await manager.status();
    expect(partial.affectedWorkflows.map(w => w.id)).toContain("code-feature");
    expect(partial.unavailableWorkflows.map(w => w.id)).toContain("code-feature");
    await writeFile(practice, savedPractice);
    await writeFile(path.join(root, "data/state/projects.json"), JSON.stringify([{ id: "proj-fixture", name: "Fixture project", status: "active" }]));
    const active = await createRun(root, {
      taskId: "autonomy:project:proj-fixture:self-improvement",
      projectId: "proj-fixture",
      taskTitle: "Plugin fixture",
      agent: "codex",
      status: "running",
      startedAt: new Date().toISOString(),
      artifacts: []
    });
    await expect(manager.apply({ action: "disconnect", fingerprint: start.fingerprint })).rejects.toThrow(
      /run is active.*Plugin fixture.*Fixture project/i
    );
    await updateRun(root, active.id, { status: "completed" });
    const disconnected = await manager.apply({ action: "disconnect", fingerprint: start.fingerprint });
    expect(await agentKitPluginRoot(root)).toBeNull();
    expect(await readFile(path.join(shared, "skills/engineering/SKILL.md"), "utf8")).toContain("Engineering");
    const managed = await manager.apply({ action: "install", fingerprint: disconnected.fingerprint, ...release });
    const installed = await agentKitPluginRoot(root);
    expect(managed).toMatchObject({ mode: "managed", installedVersion: "0.2.0" });
    const removed = await manager.apply({ action: "uninstall", fingerprint: managed.fingerprint });
    expect(removed).toMatchObject({ mode: "disconnected", installedVersion: null, sharedVersion: "0.1.0" });
    await expect(readFile(path.join(installed!, ".codex-plugin/plugin.json"))).rejects.toThrow();
    expect((await manager.apply({ action: "connect", fingerprint: removed.fingerprint })).mode).toBe("shared");
  } finally {
    vi.unstubAllEnvs();
    await rm(box, { recursive: true, force: true });
  }
});

it("rejects a downloaded asset with a mismatched release digest before writing an archive", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-plugin-digest-"));
  try {
    const input = { version: "1.2.3", size: 3, digest: "sha256:" + "0".repeat(64) };
    await expect(stageArchive(input, box, async () => new Response("bad"))).rejects.toThrow(/checksum/i);
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});

it("can finish an approved removal after an interrupted cleanup", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-plugin-cleanup-"));
  try {
    await ensureHarnessRepository(box);
    const digest = "d".repeat(64);
    const dir = path.join(box, "data/plugins/agentkit", digest);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "marker"), "retired release");
    await writeFile(
      path.join(box, "data/state/agentkit-plugin.json"),
      JSON.stringify({ mode: "disconnected", pendingRemoval: digest })
    );
    const manager = new AgentKitManager(box);
    const state = await manager.status();
    expect(state.cleanupPending).toBe(true);
    const cleaned = await manager.apply({ action: "cleanup", fingerprint: state.fingerprint });
    expect(cleaned).toMatchObject({ mode: "disconnected", cleanupPending: false });
    await expect(readFile(path.join(dir, "marker"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});
