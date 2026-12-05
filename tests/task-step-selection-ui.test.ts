import type { HarnessMessage, HarnessTask, WorkflowSummary } from "../src/ui/app/types.ts";
import { nodeVisualState } from "../src/ui/features/tasks/detail/workflow/state.ts";
import { resolveTaskStepId } from "../src/ui/features/tasks/detail/workflow/step-messages.ts";

const workflow: WorkflowSummary = {
  id: "code-feature",
  name: "Code feature",
  initial: "plan",
  stepIds: ["plan", "implement", "done"],
  steps: {
    plan: { kind: "conversation", agent: "codex", approval: "none" },
    implement: { kind: "agent_turn", agent: "codex", approval: "none" },
    done: { kind: "terminal", agent: "none", approval: "none" }
  },
  defaults: { author: "codex", reviewer: "codex" }
};

function task(overrides: Partial<HarnessTask> = {}): HarnessTask {
  return {
    id: "task-1",
    title: "Completed task",
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-12-05T12:00:00.000Z",
    updatedAt: "2026-12-05T12:00:00.000Z",
    workflowRun: {
      workflowId: workflow.id,
      currentStepId: "done",
      completedSteps: ["plan", "implement", "done"],
      stepApprovals: {}
    },
    ...overrides
  };
}

function message(id: string, author: HarnessMessage["author"], stepId: string): HarnessMessage {
  return { id, author, stepId, body: `${stepId} answer`, createdAt: "2026-12-05T12:00:00.000Z" };
}

describe("completed task default step", () => {
  it("shows a reached terminal step as done when the turn history ends at implementation", () => {
    const completed = task({ resolution: "completed", workflowRun: { ...task().workflowRun!, completedSteps: ["implement"] } });
    expect(nodeVisualState("done", completed, workflow)).toBe("done");
  });

  it("opens the latest step with authored conversation instead of the terminal step", () => {
    const completed = task({
      resolution: "completed",
      messages: [message("answer", "agent", "implement"), message("notice", "system", "done")]
    });

    expect(resolveTaskStepId(completed, workflow, null)).toBe("implement");
  });

  it("keeps the active current step as the default while a task is unfinished", () => {
    const active = task({
      workflowRun: { ...task().workflowRun!, currentStepId: "implement", completedSteps: ["plan"] },
      messages: [message("old-answer", "agent", "plan")]
    });

    expect(resolveTaskStepId(active, workflow, null)).toBe("implement");
  });

  it("keeps an explicit step selection for a completed task", () => {
    expect(resolveTaskStepId(task({ resolution: "completed" }), workflow, "plan")).toBe("plan");
  });

  it("falls back to the current step when no authored conversation exists", () => {
    expect(resolveTaskStepId(task({ resolution: "completed", messages: [message("notice", "system", "done")] }), workflow, null))
      .toBe("done");
  });
});
