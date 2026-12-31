import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { TicketSignalBand } from "../src/ui/features/tasks/detail/signal.tsx";
import { ticketSignal } from "../src/ui/features/tasks/detail/signal-state.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";
import { ui } from "../src/ui/app/state.ts";

const base: HarnessTask = {
  id: "handoff", title: "Work", description: "", agent: "codex", source: "manual",
  links: [], targets: [], messages: [], createdAt: "2026-11-30T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z", resolution: "completed",
  mergeRequest: { provider: "github", number: 42, url: "https://github.com/example/repo/pull/42", state: "open" }
};

it.each([
  ["open", undefined, "Ready for your review", "Review PR"],
  ["open", "changes_requested", "Changes requested", "Address feedback"],
  ["merged", undefined, "Merged successfully", null],
  ["closed", undefined, "PR closed without merging", "Decide next steps"]
] as const)("shows %s / %s handoff", (state, review, headline, action) => {
  const task = { ...base, mergeRequest: { ...base.mergeRequest!, state },
    ...(review ? { forgeReview: { provider: "github" as const, number: 42, url: base.mergeRequest!.url,
      status: review, headRevision: "abc", draft: false, checkedAt: "2026-11-30T00:00:00Z",
      changesRequested: { reviewerIds: ["reviewer"], revision: "abc", revisionAttested: true, observedAt: base.createdAt } } } : {}) };
  const signal = ticketSignal(task);
  const html = renderToString(h(TicketSignalBand, { task, signal, routing: null }));
  expect(signal.headline).toBe(headline);
  expect(html).toContain(headline);
  if (action) {
    expect(html).toContain(action);
    expect(html).toContain(base.mergeRequest!.url);
  } else {
    expect(html).not.toMatch(/Review PR|Address feedback|Decide next steps/);
  }
  expect(html).not.toMatch(/Waiting for your reply|Needs attention/);
});

it("keeps a genuine planning question actionable even with a linked request", () => {
  const task = { ...base, resolution: undefined, workflowRun: {
    workflowId: "code-feature", currentStepId: "plan", completedSteps: [], stepApprovals: {},
    planQuestion: "Which registry?"
  } };
  expect(ticketSignal(task).headline).toBe("Which registry?");
});

it("shows the linked PR at an unresolved completed workflow handoff", () => {
  const { resolution: _resolution, ...source } = base;
  const task = { ...source, workflowRun: {
    workflowId: "frontend-ui-change", currentStepId: "handoff",
    completedSteps: ["implement_ui", "create_merge_request", "review", "handoff"], stepApprovals: {}
  }, messages: [{ id: "agent", author: "agent" as const, body: "PR ready.", stepId: "implement_ui", createdAt: base.createdAt }] };
  expect(ticketSignal(task)).toMatchObject({
    headline: "Ready for your review", handoffAction: { label: "Review PR", url: base.mergeRequest!.url }
  });
  const { state: _state, ...request } = base.mergeRequest!;
  expect(ticketSignal({ ...task, mergeRequest: request,
    workflowRun: { ...task.workflowRun, completedSteps: [] } })).toMatchObject({
    headline: "PR status unverified", handoffAction: { label: "View PR" }
  });
});

const review = {
  provider: "github" as const, number: 42, url: base.mergeRequest!.url, status: "ready" as const,
  headRevision: "abc", draft: false, checkedAt: base.createdAt
};

it.each([
  { ...review, draft: true },
  { ...review, status: "not_ready" as const },
  { ...review, status: "unknown" as const },
  { ...review, lastError: "Verification failed" },
  { ...review, status: "changes_requested_unverified" as const },
  { ...review, status: "changes_requested_stale" as const },
  { ...review, number: 41, status: "changes_requested" as const },
  { ...review, url: "https://github.com/example/other/pull/42", status: "changes_requested" as const },
  { ...review, status: "changes_requested" as const, changesRequested: {
    reviewerIds: ["reviewer"], revision: "old", revisionAttested: true, observedAt: base.createdAt
  } }
])("offers a neutral link for an unverified or mismatched review", record => {
  const signal = ticketSignal({ ...base, forgeReview: record });
  expect(signal.handoffAction?.label).toBe("View PR");
  expect(signal.headline).not.toMatch(/Ready for your review|Changes requested/);
});

it("offers no action for a merged ticket", () => {
  expect(ticketSignal({ ...base, mergeRequest: { ...base.mergeRequest!, state: "merged" } }).action).toBeNull();
});

it("preserves active implementation over an earlier linked PR", () => {
  const { resolution: _resolution, ...source } = base;
  const task: HarnessTask = { ...source, forgeReview: { ...review, status: "changes_requested",
    changesRequested: { reviewId: "r1", reviewerIds: ["reviewer"], revision: "abc",
      revisionAttested: true, observedAt: base.createdAt } },
    workflowRun: { workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan"], stepApprovals: {} },
    currentActivity: "Editing files" };
  const previous = ui.data;
  ui.data = { ...previous, inflightTaskIds: [task.id] } as typeof ui.data;
  try {
    expect(ticketSignal(task).attn).toBe("running");
  } finally { ui.data = previous; }
});

it("offers feedback when forge review routes work back to implementation", () => {
  const { resolution: _resolution, ...source } = base;
  const previous = ui.data;
  ui.data = { ...previous, workflows: [{
    id: "code-feature", name: "Code", initial: "implement", steps: {}, stepIds: [],
    defaults: { author: "codex", reviewer: "codex" },
    gitPipeline: { remediationStepId: "implement", postPushStepIds: [] }
  }] } as typeof ui.data;
  try {
    const task: HarnessTask = { ...source, forgeReview: { ...review, status: "changes_requested",
      changesRequested: { reviewerIds: ["reviewer"], revision: "abc", revisionAttested: true, observedAt: base.createdAt } },
      workflowRun: { workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan"], stepApprovals: {} } };
    expect(ticketSignal(task)).toMatchObject({ headline: "Changes requested", handoffAction: { label: "Address feedback" } });
    const { state: _state, ...linked } = base.mergeRequest!;
    expect(ticketSignal({ ...task, mergeRequest: linked }).headline).toBe("Changes requested");
    expect(ticketSignal({ ...task, blockedReason: "Provider unavailable" }).mode).toBe("failed");
  } finally { ui.data = previous; }
});

it("offers review when the linked request has no workflow", () => {
  const { resolution: _resolution, ...task } = base;
  expect(ticketSignal(task).handoffAction?.label).toBe("Review PR");
});
