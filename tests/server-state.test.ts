import { execFileSync } from "node:child_process";
import fs, { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeFileIfMissing } from "../src/core/infra/fs.ts";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { createServer } from "../src/server/app.ts";

it("reads each run bucket once per full refresh and reports only active autonomy runs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "server-state-"));
  try {
    await ensureHarnessRepository(root);
    execFileSync("git", ["init", "-q", "app"], { cwd: root });
    const project = await onboardProject(root, { repoPath: path.join(root, "app"), name: "app" });
    const seed = (taskId: string, status: "running" | "completed", projectId?: string) =>
      createRun(root, {
        taskId, taskTitle: taskId, status, ...(projectId ? { projectId } : {}), agent: "grok",
        startedAt: "2026-01-01T00:00:00Z", artifacts: []
      });
    const history = await seed("autonomy:worktree-cleanup-sweep", "completed");
    const other = await seed("worktree-cleanup-sweep", "running");
    const active = await seed("autonomy:merge-status-sweep", "running", project.id);
    const completed = await seed("other", "completed", project.id);
    const app = createServer({ root, testMode: true });
    const reads = vi.spyOn(fs, "readFile");
    syncBuiltinESMExports();
    for (let refresh = 0; refresh < 2; refresh++) {
      reads.mockClear();
      const { body } = await request(app).get("/api/state").expect(200);
      expect(body.runs).toEqual([other, history, completed, active]);
      expect(body.autonomyJobs).toContainEqual(expect.objectContaining({
        id: "merge-status-sweep", scope: "harness", isRunning: true, activeRunId: active.id
      }));
      const idle = body.autonomyJobs.find((job: { id: string }) => job.id === "worktree-cleanup-sweep");
      expect(idle).toMatchObject({ scope: "harness", isRunning: false });
      expect(idle).not.toHaveProperty("activeRunId");
      const buckets = reads.mock.calls.map(([file]) => String(file)).filter(file => path.basename(file) === "runs.json");
      expect(buckets.sort()).toEqual([
        path.join(root, "data/state/runs.json"),
        path.join(projectDir(root, project.id), "runs.json")
      ].sort());
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

describe("writeFileIfMissing", () => {
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "state-init-"));
    await ensureHarnessRepository(root);
    file = path.join(root, "sample.json");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  it("propagates a failed metadata check without creating the file", async () => {
    const error = Object.assign(new Error("unavailable"), { code: "EIO" });
    vi.spyOn(fs, "stat").mockRejectedValueOnce(error);
    syncBuiltinESMExports();
    await expect(writeFileIfMissing(root, file, "[]")).rejects.toBe(error);
    await expect(fs.readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves the winner when a second creator observed a missing file", async () => {
    vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
      await fs.writeFile(file, "winner");
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    syncBuiltinESMExports();
    await writeFileIfMissing(root, file, "loser");
    expect(await fs.readFile(file, "utf8")).toBe("winner");
  });

  it("keeps a partial write invisible and permits a retry", async () => {
    const write = fs.writeFile;
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async target => {
      await write(target, "[");
      throw new Error("interrupted");
    });
    syncBuiltinESMExports();
    await expect(writeFileIfMissing(root, file, "[]")).rejects.toThrow("interrupted");
    await expect(fs.readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFileIfMissing(root, file, "[]");
    expect(await fs.readFile(file, "utf8")).toBe("[]");
  });
});
