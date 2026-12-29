import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { listProposals } from "../src/core/proposals/proposals.ts";
import { listProjectJobs, runProjectJob } from "../src/core/projects/scoped-autonomy.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mc-learning-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("keeps analysis manual and creates one pending proposal for repeated project failures", async () => {
  const repo = path.join(root, "repo");
  await mkdir(repo);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const project = await onboardProject(root, { repoPath: repo, name: "Learning" });
  const task = await createTask(root, { title: "Delivery", description: "Work", source: "manual", projectId: project.id });
  const second = await createTask(root, { title: "Second delivery", description: "Work", source: "manual", projectId: project.id });
  await updateTask(root, task.id, t => ({ ...t, resolution: "completed", completedAt: "2026-01-01T10:02:00Z" }));
  await mkdir(path.join(root, "skills", "test-learning"), { recursive: true });
  await writeFile(path.join(root, "skills", "test-learning", "SKILL.md"), "# Test learning\n");
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const run = await createRun(root, { taskId: i ? second.id : task.id, taskTitle: "Delivery", projectId: project.id,
      agent: "codex", status: "blocked", startedAt: "2026-01-01T10:00:00Z", artifacts: [],
      blockedReason: "mechanical checks failed: private", modelPoolId: "model",
      metrics: { workflow: "code-feature", billing: "metered", retry: false, complexity: "medium", class: "frontier" },
      effort: "high", preparedSkill: { name: "test-learning", source: "harness", bodySha256: "abc" } });
    ids.push(run.id);
  }
  for (const title of ["Passing A", "Passing B"]) {
    const control = await createTask(root, { title, description: "Work", source: "manual", projectId: project.id });
    await createRun(root, { taskId: control.id, taskTitle: title, projectId: project.id,
      agent: "codex", status: "completed", startedAt: "2026-01-01T10:00:00Z", artifacts: [], modelPoolId: "model",
      metrics: { workflow: "code-feature", billing: "metered", retry: false, complexity: "medium", class: "frontier" },
      effort: "high", preparedSkill: { name: "test-learning", source: "harness", bodySha256: "abc" } });
  }
  const job = (await listProjectJobs(root, project.id)).find(j => j.id === "execution-learning");
  expect(job?.runMode).toBe("manual");
  expect((await runProjectJob(root, project.id, "execution-learning")).proposalsCreated).toBe(1);
  expect((await runProjectJob(root, project.id, "execution-learning")).proposalsCreated).toBe(0);
  const proposals = await listProposals(root);
  expect(proposals).toHaveLength(1);
  expect(proposals[0]?.status).toBe("pending");
  for (const id of ids) expect(proposals[0]?.rationale).toContain(id);
  expect(proposals[0]?.rationale).not.toContain("private");
});
