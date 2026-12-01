import {
  canShowStructuredSteeringChat,
  stepChatSubmission
} from "../src/ui/features/tasks/detail/workflow/panel/step-chat.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

const base = {
  id: "task-1",
  title: "Task",
  description: "",
  agent: "codex",
  source: "manual",
  links: [],
  targets: [],
  messages: [],
  createdAt: "2026-11-30T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z"
} as HarnessTask;

describe("step chat steering payload", () => {
  it("keeps the correction composer available on an active structured agent turn", () => {
    const task = {
      ...base,
      workflowRun: {
        workflowId: "bugfix",
        currentStepId: "fix",
        completedSteps: ["investigate", "plan_gate"],
        stepApprovals: {},
        executionPolicy: { version: 1, reviewPreference: "plan_and_final" }
      },
      activeSteeringAttempt: { runId: "run-1", stepId: "fix", phase: "open", followups: 0 }
    } as HarnessTask;

    expect(canShowStructuredSteeringChat(task, "fix")).toBe(true);
    expect(canShowStructuredSteeringChat(task, "investigate")).toBe(false);
    expect(canShowStructuredSteeringChat(base, "fix")).toBe(false);
  });

  it("targets the active structured attempt with a stable command id and plan-review flag", () => {
    const task = {
      ...base,
      activeSteeringAttempt: { runId: "run-1", stepId: "implement", phase: "open", followups: 0 }
    } as HarnessTask;

    expect(stepChatSubmission(task, "implement", "Keep the API stable", "00000000-0000-4000-8000-000000000001", true))
      .toEqual({
        runAfterPost: true,
        requestBody: {
          author: "operator",
          body: "Keep the API stable",
          stepId: "implement",
          targetRunId: "run-1",
          commandId: "00000000-0000-4000-8000-000000000001",
          requiresPlanReview: true
        }
      });
  });

  it("keeps ordinary discussion outside steering when no matching attempt is active", () => {
    expect(stepChatSubmission(base, "planning", "What is the plan?", "00000000-0000-4000-8000-000000000002"))
      .toEqual({ runAfterPost: false, requestBody: { author: "operator", body: "What is the plan?", stepId: "planning" } });
  });
});
