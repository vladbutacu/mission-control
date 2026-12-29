import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { requestFinalArtifactChanges, acknowledgeFinalArtifact } from "../src/core/tasks/final-artifacts.ts";
import { attentionSections } from "../src/ui/features/home/selectors.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mc-artifact-review-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => rm(root, { recursive: true, force: true }));

async function completed() {
  const task = await createTask(root, { title: "Report", description: "Research", workflowId: "data-analysis", source: "manual" });
  return updateTask(root, task.id, current => ({
    ...current, resolution: "completed", completedAt: "2026-01-01T00:00:00Z",
    ...(current.workflowRun ? { workflowRun: { ...current.workflowRun, currentStepId: "analyze" } } : {}),
    artifactHandoff: { version: 1, runId: "run-1", stepId: "analyze", file: "summary.md",
      status: "pending", createdAt: "2026-01-01T00:00:00Z" }
  }));
}

it("reopens exactly the reviewed deliverable once and rejects stale decisions", async () => {
  const task = await completed();
  const results = await Promise.allSettled([
    requestFinalArtifactChanges(root, task.id, 1, "Add the source dates"),
    requestFinalArtifactChanges(root, task.id, 1, "Add the source dates")
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const reopened = results.find(result => result.status === "fulfilled");
  if (reopened?.status !== "fulfilled") throw Error("No successful revision request");
  expect(reopened.value.resolution).toBeUndefined();
  expect(reopened.value.workflowRun?.currentStepId).toBe("analyze");
  expect(reopened.value.artifactHistory).toEqual([expect.objectContaining({ version: 1, runId: "run-1" })]);
  expect(reopened.value.messages.at(-1)).toMatchObject({ author: "operator", body: "Add the source dates" });
  expect(reopened.value.messages.at(-1)?.artifactVersion).toBe(1);
  await expect(acknowledgeFinalArtifact(root, task.id, 1)).rejects.toThrow("changed");
  expect(attentionSections([reopened.value as unknown as HarnessTask]).map(s => s.id)).not.toContain("artifact_review");
});

it("allows only one competing revision or acknowledgment and acknowledges the revised handoff", async () => {
  const task = await completed();
  const decisions = await Promise.allSettled([
    requestFinalArtifactChanges(root, task.id, 1, "Add dates"),
    acknowledgeFinalArtifact(root, task.id, 1)
  ]);
  expect(decisions.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const reopened = await (await import("../src/core/tasks/tasks.ts")).getTask(root, task.id);
  if (decisions[0]?.status === "fulfilled") {
    expect(reopened?.resolution).toBeUndefined();
    expect(reopened?.messages.at(-1)?.artifactVersion).toBe(1);
    const revised = await updateTask(root, task.id, current => ({
      ...current,
      resolution: "completed",
      completedAt: "2026-01-02T00:00:00Z",
      artifactHandoff: { version: 2, runId: "run-2", stepId: "analyze", file: "summary.md", status: "pending", createdAt: "2026-01-02T00:00:00Z" }
    }));
    expect(revised.artifactHistory?.map(item => item.version)).toContain(1);
    await expect(acknowledgeFinalArtifact(root, task.id, 2)).resolves.toMatchObject({ artifactHandoff: { version: 2, status: "acknowledged" } });
  } else {
    expect(reopened?.artifactHandoff?.status).toBe("acknowledged");
    await expect(requestFinalArtifactChanges(root, task.id, 1, "Add dates")).rejects.toThrow();
  }
});

it("requires feedback and prevents decisions on an older version", async () => {
  const task = await completed();
  await expect(requestFinalArtifactChanges(root, task.id, 1, " ")).rejects.toThrow();
  await expect(requestFinalArtifactChanges(root, task.id, 2, "Fix it")).rejects.toThrow("changed");
  await updateTask(root, task.id, current => ({
    ...current, artifactHandoff: { ...current.artifactHandoff!, version: 2, runId: "run-2" }
  }));
  await expect(acknowledgeFinalArtifact(root, task.id, 1)).rejects.toThrow("changed");
  await expect(requestFinalArtifactChanges(root, task.id, 1, "Fix it")).rejects.toThrow("changed");
});
