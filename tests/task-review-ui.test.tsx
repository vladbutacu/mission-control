import { h } from "preact";
import { renderToString } from "preact-render-to-string";

import { PlanReviewPanel } from "../src/ui/features/tasks/detail/workflow/panel/plan-review.tsx";
import { TicketSignalBand } from "../src/ui/features/tasks/detail/signal.tsx";
import { ticketSignal } from "../src/ui/features/tasks/detail/signal-state.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

function task(overrides: Partial<HarnessTask> = {}): HarnessTask {
  return {
    id: "task-1",
    title: "Task",
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    workflowRun: {
      workflowId: "code-feature",
      currentStepId: "plan_gate",
      completedSteps: ["plan"],
      stepApprovals: {},
      reviewPolicy: {
        mode: "plan_and_final",
        source: "intake",
        mandatory: false,
        revision: 1,
        reason: "The task changes shared authentication behavior.",
        openDecision: "Which session should remain valid?",
        uncertainty: null,
        gateStepId: "plan_gate",
        implementationStepId: "implement",
        planningStepId: "plan"
      },
      planDecision: {
        version: 2,
        policyRevision: 1,
        status: "pending",
        createdAt: "2026-11-30T00:00:00.000Z",
        reason: "Review the proposed implementation before writing.",
        openDecision: "Which session should remain valid?"
      },
      planArtifacts: [
        { version: 1, content: "Old plan", runId: "run-1", stepId: "plan", createdAt: "2026-11-29T00:00:00.000Z", references: [] },
        { version: 2, content: "Current plan", runId: "run-2", stepId: "plan", createdAt: "2026-11-30T00:00:00.000Z", references: [] }
      ]
    },
    ...overrides
  };
}

describe("versioned plan review UI", () => {
  it("shows the pending artifact version, recommendation, open decision, and versioned actions", () => {
    const html = renderToString(h(PlanReviewPanel, { task: task() }));

    expect(html).toContain("Plan for your decision");
    expect(html).not.toContain("version 2");
    expect(html).toContain("Current plan");
    expect(html).not.toContain("Old plan");
    expect(html).toContain("the task changes shared authentication behavior");
    expect(html).toContain("Which session should remain valid?");
    // The decision itself lives in the header signal, once.
    expect(html).not.toContain("Approve");
    expect(ticketSignal(task()).mode).toBe("plan");
  });

  it("does not offer approval when the current decision has no matching artifact", () => {
    const source = task();
    const changed = {
      ...source,
      workflowRun: {
        ...source.workflowRun!,
        planDecision: { ...source.workflowRun!.planDecision!, version: 3 }
      }
    };
    const html = renderToString(h(PlanReviewPanel, { task: changed }));

    expect(html).toContain("plan text is not available");
    expect(ticketSignal(changed).mode).not.toBe("plan");
  });
});

it("shows a planning question as input needed without failure or retry actions", () => {
  const source = task();
  const question = "Which registry should take priority?";
  const waiting = task({ workflowRun: { ...source.workflowRun!, currentStepId: "plan", planQuestion: question } });
  const html = renderToString(h(TicketSignalBand, { task: waiting, signal: ticketSignal(waiting), routing: null }));
  expect(html).toContain("Needs your input");
  expect(html).toContain(question);
  expect(html).not.toMatch(/Failed|Retry step|Approve plan/);
});

it("shows automatic revision instead of failure while the planner is queued", () => {
  const { planDecision: _decision, ...run } = task().workflowRun!;
  const queued = task({ workflowRun: {
    ...run, currentStepId: "plan", completedSteps: [],
    planReviews: [{ version: 2, runId: "review", verdict: "changes_requested", findings: "Check rollback." }]
  } });
  expect(ticketSignal(queued)).toMatchObject({ headline: "Revising the plan", tone: "run", action: null });
  expect(ticketSignal({ ...queued, blockedReason: "Provider unavailable" }).mode).toBe("failed");
});

it("stops asking for input once the operator has answered", () => {
  const { planDecision: _decision, ...run } = task().workflowRun!;
  const question = "Which registry?";
  const answered = task({
    messages: [
      { id: "q", author: "system", body: question, stepId: "plan", createdAt: "2026-11-30T00:01:00Z" },
      { id: "a", author: "operator", body: "Both", stepId: "plan", createdAt: "2026-11-30T00:02:00Z" }
    ],
    workflowRun: { ...run, currentStepId: "plan", completedSteps: [], planQuestion: question }
  });
  expect(ticketSignal(answered)).toMatchObject({ word: "Queued", action: null });
});
