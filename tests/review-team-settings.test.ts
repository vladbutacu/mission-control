import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { reviewTeamPreview, saveReviewTeam } from "../src/core/review/team-settings.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

vi.mock("../src/core/agents/runtime/installed.ts", () => ({
  resolveInstalledToolIds: async () => new Set(["claude"]),
}));

let root: string;
beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
afterEach(async () => { await rmRoot(root); });

async function ticket(workflowId = "code-feature") {
  return createTask(root, { source: "manual", title: "Test", description: "Test", workflowId });
}

it("keeps single review by default and pins the reviewed team exactly once under contention", async () => {
  const task = await ticket();
  const preview = await reviewTeamPreview(root, task);
  expect(preview.config.roles.map(role => role.id)).toEqual(["correctness", "test-coverage"]);
  expect(preview.config.roles[0]).toMatchObject({ model: { toolId: "claude" }, skills: ["code-review"] });
  expect((await getTask(root, task.id))?.reviewTeamConfig).toBeUndefined();
  const attempts = await Promise.allSettled([1, 2].map(() => saveReviewTeam(root, task, preview.ref)));
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect((await getTask(root, task.id))?.reviewTeamConfig).toEqual(preview.config);
});

it("refuses a stale preview, another workflow or a ticket that changed while previewing", async () => {
  const task = await ticket();
  const { ref } = await reviewTeamPreview(root, task);
  await expect(saveReviewTeam(root, task, "fabricated")).rejects.toThrow();
  await expect(reviewTeamPreview(root, await ticket("write-document"))).rejects.toThrow();
  await updateTask(root, task.id, current => ({ ...current, updatedAt: "changed" }));
  await expect(saveReviewTeam(root, task, ref)).rejects.toThrow();
  expect((await getTask(root, task.id))?.reviewTeamConfig).toBeUndefined();
});
