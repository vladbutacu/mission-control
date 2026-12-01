import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { acknowledgeFinalArtifact, artifactHandoffForRun } from "../src/core/tasks/final-artifacts.ts";
import type { HarnessRun } from "../src/core/types.ts";
import { attentionSections } from "../src/ui/features/home/selectors.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

describe("native final artifact handoff", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-final-artifact-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it("points only to a run with a persisted summary artifact and deduplicates the same run", async () => {
    const task = await createTask(root, { title: "Research summary", description: "desc", workflowId: "data-analysis", source: "manual" });
    const run: HarnessRun = {
      id: "run-1", taskId: task.id, taskTitle: "Research summary", agent: "codex", status: "completed",
      startedAt: "2026-11-30T11:58:00.000Z", artifacts: [], stepId: "analysis",
      stepArtifact: { file: "summary.md", completedAt: "2026-11-30T12:00:00.000Z" }
    };
    const pointer = artifactHandoffForRun(task, run, "analysis", "2026-11-30T12:00:00.000Z");
    if (!pointer) throw new Error("Expected a verified artifact pointer.");
    expect(pointer).toMatchObject({ version: 1, runId: "run-1", file: "summary.md", status: "pending" });
    expect(artifactHandoffForRun({ ...task, artifactHandoff: pointer }, run, "analysis", "2026-11-30T12:01:00.000Z"))
      .toEqual(pointer);
    const runWithoutArtifact = { ...run };
    delete runWithoutArtifact.stepArtifact;
    expect(artifactHandoffForRun(task, runWithoutArtifact, "analysis", "2026-11-30T12:00:00.000Z"))
      .toBeUndefined();
  });

  it("keeps a completed native deliverable in durable attention until its version is acknowledged", async () => {
    const task = await createTask(root, { title: "Research summary", description: "desc", workflowId: "data-analysis", source: "manual" });
    await updateTask(root, task.id, (current) => ({
      ...current,
      resolution: "completed",
      completedAt: "2026-11-30T12:00:00.000Z",
      artifactHandoff: { version: 2, runId: "run-2", stepId: "analysis", file: "summary.md", status: "pending", createdAt: "2026-11-30T11:59:00.000Z" }
    }));

    expect(attentionSections([await getTask(root, task.id) as unknown as HarnessTask]).map((section) => section.id)).toContain("artifact_review");
    const acknowledged = await acknowledgeFinalArtifact(root, task.id, 2);
    expect(acknowledged.artifactHandoff).toMatchObject({ version: 2, status: "acknowledged" });
    expect(attentionSections([acknowledged as unknown as HarnessTask]).map((section) => section.id)).not.toContain("artifact_review");
  });

  it("rejects stale artifact acknowledgements and hides reopened work", async () => {
    const task = await createTask(root, { title: "Research summary", description: "desc", workflowId: "data-analysis", source: "manual" });
    await updateTask(root, task.id, (current) => ({
      ...current,
      resolution: "completed",
      completedAt: "2026-11-30T12:00:00.000Z",
      artifactHandoff: { version: 3, runId: "run-3", stepId: "analysis", file: "summary.md", status: "pending", createdAt: "2026-11-30T11:59:00.000Z" }
    }));

    await expect(acknowledgeFinalArtifact(root, task.id, 2)).rejects.toThrow("changed");
    const reopened = await updateTask(root, task.id, (current) => {
      const { resolution: _resolution, completedAt: _completed, ...rest } = current;
      return { ...rest, workflowRun: { ...current.workflowRun!, currentStepId: "analysis" } };
    });
    expect(attentionSections([reopened as unknown as HarnessTask]).map((section) => section.id)).not.toContain("artifact_review");
  });
});
