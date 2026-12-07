import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { resumeTask } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot, persistPublishBeforeReview } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

describe("reviewer independence", () => {
  let root: string;
  beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
  afterEach(async () => { await rmRoot(root); });

  it.each(["fresh", "reused", "streamed reuse", "different agent"])("reviews in a separate session: %s", async scenario => {
    const task = await createTask(root, {
      title: "Review implementation", description: "Check changes", source: "manual",
      workflowId: "code-feature", links: [], agent: "codex"
    });
    await persistPublishBeforeReview(root, task.id);
    const reviewer = scenario === "different agent" ? "claude" : "codex";
    await updateTask(root, task.id, current => ({
      ...current, workflowRun: { ...current.workflowRun!, currentStepId: "review" },
      stageAgentOverrides: { implement: "codex", review: reviewer },
      stageModelPoolOverrides: { implement: "codex-default", review: reviewer + "-default" },
      turnCount: 2, blockedReason: "Reviewer independence requires a different agent",
      agentSessionAgent: "codex", agentSessionModelPool: "codex-default",
      agentSessionConversation: false, agentSessionId: "author-session"
    }));
    const runner = new DeterministicAgentRunner(reviewer);
    const review = vi.spyOn(runner, "runTurn").mockImplementation(async request => {
      request.onSessionId?.(scenario === "streamed reuse" ? "author-session" : "review-session");
      return {
        exitCode: 0, command: "review", rawLog: "",
        sessionId: scenario === "reused" ? "author-session" : "review-session",
        reply: JSON.stringify({ decision: "approve", summary: "Verified.", comments: [] })
      };
    });
    await resumeTask(root, task.id, { reviewerRunner: runner, installedToolIds: new Set([reviewer]), wait: true });
    const updated = (await getTask(root, task.id))!;
    expect(review, updated.blockedReason).toHaveBeenCalledOnce();
    const request = review.mock.calls[0]![0];
    expect(request.sessionId).toBeUndefined();
    expect(request.task.agentSessionId).toBeUndefined();
    expect(request.live).toBeFalsy();
    expect(updated.agentSessionId).toBe("author-session");
    if (scenario === "reused" || scenario === "streamed reuse") {
      expect(updated.blockedReason).toMatch(/session/i);
      expect(updated.workflowRun?.currentStepId).toBe("review");
      expect(updated.reviewState).not.toBe("approved");
    } else {
      expect(updated.workflowRun?.currentStepId, updated.blockedReason).toBe("handoff");
      expect(updated.reviewState).toBe("approved");
    }
  });
});
