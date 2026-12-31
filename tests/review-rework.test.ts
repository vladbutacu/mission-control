import { getTask, createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { listAllRuns } from "../src/core/tasks/runs.ts";
import { processNextApprovedTask, resumeTask, runTaskTurn } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

describe("review rework", () => {
  let root: string;

  beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
  afterEach(async () => { await rmRoot(root); });

  it("delivers findings in one batch and pauses without verified revision progress", async () => {
    const task = await createTask(root, {
      title: "Review the fixture", description: "Deliver both cases.", source: "manual", workflowId: "code-feature", links: []
    });
    const approvedAt = new Date().toISOString();
    await updateTask(root, task.id, (current) => ({
      ...current,
      approvedAt,
      workflowRun: {
        workflowId: "code-feature",
        currentStepId: "review",
        completedSteps: ["plan", "plan_gate", "implement", "create_merge_request", "resolve_conflicts"],
        stepApprovals: { implement: { stepId: "implement", status: "approved", approvedAt } }
      }
    }));

    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(Array(3).fill("Fixed both cases."));
    const author = vi.spyOn(runner, "runTurn");
    const reviewerRunner = new DeterministicAgentRunner("claude");
    const reviewer = vi.spyOn(reviewerRunner, "runTurn");
    reviewerRunner.setReplies(Array(3).fill(JSON.stringify({
      decision: "request_changes", summary: "Both cases need work.",
      comments: ["Cover an empty input.", "Preserve the caller's default."]
    })));
    const options = { runner, reviewerRunner, wait: true, installedToolIds: new Set(["codex", "claude"] as const) };

    for (let index = 0; index < 2; index += 1) {
      if (index) {
        // Model another revision arriving at Review without needing a live forge.
        await updateTask(root, task.id, ({ blockedReason: _block, completedAt: _end, ...current }) => ({
          ...current, workflowRun: { ...current.workflowRun!, currentStepId: "review" }
        }));
      }
      await runTaskTurn(root, task.id, options);
    }

    expect(author).toHaveBeenCalledTimes(1);
    expect(author.mock.calls[0]?.[0].prompt).toContain("Cover an empty input.");
    expect(author.mock.calls[0]?.[0].prompt).toContain("Preserve the caller's default.");
    expect(reviewer.mock.calls[0]?.[0].prompt).not.toContain("## Findings from the previous review");
    expect(reviewer.mock.calls[1]?.[0].prompt).toContain("## Findings from the previous review");
    expect(reviewer.mock.calls[1]?.[0].prompt).toContain("Cover an empty input.");
    expect(reviewer.mock.calls[1]?.[0].prompt).toContain("Preserve the caller's default.");
    const paused = await getTask(root, task.id);
    expect(paused?.workflowRun?.currentStepId).toBe("review");
    expect(paused?.blockedReason).toMatch(/rework stopped making progress/i);
    expect(paused?.reviewRemediation?.pauseReason).toBe("unverified");
    expect(paused?.reviewRemediation?.findings).toContain("Preserve the caller's default.");
    const reviews = (await listAllRuns(root)).filter(run => run.taskId === task.id && run.stepId === "review");
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toMatchObject({
      effort: "high", preparedSkill: { source: "agentkit", name: "agentkit:engineering/references/code-review.md" }
    });

    expect(await processNextApprovedTask(root, options)).toBeNull();
    await resumeTask(root, task.id, options);
    expect(author).toHaveBeenCalledTimes(2);
    expect(author.mock.calls[1]?.[0].prompt).toContain("Cover an empty input.");
    expect((await getTask(root, task.id))?.workflowRun?.currentStepId).toBe("implement");
  }, 35_000);
});
