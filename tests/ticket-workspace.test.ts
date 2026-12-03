import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, HarnessTask, WorkflowSummary } from "../src/ui/app/types.ts";

const workflow: WorkflowSummary = {
  id: "code-feature",
  name: "Code Feature",
  initial: "implement",
  stepIds: ["plan_gate", "implement", "check"],
  steps: {
    plan_gate: { kind: "review", agent: "author", approval: "none" },
    check: { kind: "review", agent: "author", approval: "none" },
    implement: { kind: "agent_turn", agent: "author", approval: "none" }
  },
  defaults: { author: "grok", reviewer: "grok", effort: "medium" }
};

function task(overrides: Partial<HarnessTask> = {}): HarnessTask {
  const now = "2026-12-01T12:00:00.000Z";
  return {
    id: "task-1",
    title: "Example",
    description: "",
    agent: "grok",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: now,
    updatedAt: now,
    approvedAt: now,
    workflowRun: { workflowId: "code-feature", currentStepId: "implement", completedSteps: [], stepApprovals: {} },
    ...overrides
  };
}

function withPlan(base: HarnessTask, status: "pending" | "approved", currentStepId: string): HarnessTask {
  return {
    ...base,
    workflowRun: {
      ...base.workflowRun!,
      currentStepId,
      reviewPolicy: {
        mode: "plan_and_final",
        source: "intake",
        mandatory: false,
        revision: 1,
        reason: "Touches authentication.",
        openDecision: "Which session stays valid?",
        uncertainty: null,
        gateStepId: "plan_gate",
        implementationStepId: "implement",
        planningStepId: "plan"
      },
      planDecision: {
        version: 1,
        policyRevision: 1,
        status,
        createdAt: "2026-12-01T12:00:00.000Z",
        reason: "Review before writing.",
        openDecision: "Which session stays valid?"
      },
      planArtifacts: [
        { version: 1, content: "The plan", runId: "r1", stepId: "plan", createdAt: "2026-12-01T12:00:00.000Z", references: [] }
      ]
    }
  };
}

describe("ticket step workspace", () => {
  let setData: (inflight: string[]) => void;

  beforeEach(async () => {
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn()
    });
    vi.resetModules();
    const state = await import("../src/ui/app/state.ts");
    setData = (inflight) => {
      state.ui.data = {
        root: "/tmp/harness",
        connectors: { providers: [], connections: [] },
        tasks: [],
        runs: [],
        memoryPages: [],
        autonomyJobs: [],
        workflows: [workflow],
        settings: { defaultAgent: "grok", activityThresholds: { staleMs: 1, longRunMs: 2 }, theme: "dark", projectsRoot: "/tmp" },
        agents: [{ id: "grok", displayName: "Grok", supportsEffort: true }],
        activityThresholds: { staleMs: 1, longRunMs: 2 },
        inflightTaskIds: inflight
      } as unknown as AppState;
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function render(t: HarnessTask, stepId: string): Promise<string> {
    const { h } = await import("preact");
    const { renderToString } = await import("preact-render-to-string");
    const { WorkflowStepPanel } = await import("../src/ui/features/tasks/detail/workflow/panel/step.tsx");
    return renderToString(h(WorkflowStepPanel, { task: t, workflow, stepId }));
  }

  it("a starting session says no action is needed and the status precedes the conversation", async () => {
    setData(["task-1"]);
    const html = await render(task({ workflowRun: { workflowId: "code-feature", currentStepId: "check", completedSteps: [], stepApprovals: {} } }), "check");
    expect(html).toContain("Session starting");
    expect(html).toContain("No action needed yet");
    expect(html.indexOf("Step status")).toBeLessThan(html.indexOf("Step conversation"));
    expect(html).not.toContain("needs-action");
  });

  it("a running session with agent output reads as working, still no action needed", async () => {
    setData(["task-1"]);
    const html = await render(task({ currentActivity: "editing files" }), "implement");
    expect(html).toContain("Agent is working");
    expect(html).not.toContain("needs-action");
  });

  it("a step waiting for review flags the operator and puts the decision before the conversation", async () => {
    setData([]);
    const html = await render(withPlan(task(), "pending", "plan_gate"), "plan_gate");
    expect(html).toContain("Waiting for your review");
    expect(html).toContain("needs-action");
    expect(html).toContain("is-open-decision");
    expect(html.indexOf("Step status")).toBeLessThan(html.indexOf("Your decision"));
    expect(html.indexOf("Your decision")).toBeLessThan(html.indexOf("Step conversation"));
    expect(html).toContain("Approve plan version 1");
  });

  it("an approved plan is quiet history with no decision controls", async () => {
    setData([]);
    const html = await render(withPlan(task(), "approved", "implement"), "plan_gate");
    expect(html).toContain("is-history");
    expect(html).toContain("Raised at review");
    expect(html).not.toContain("Open decision:");
    expect(html).not.toContain("Approve plan version");
    expect(html).not.toContain("Request changes");
    expect(html).not.toContain("needs-action");
  });

  it("without a plan the step renders no plan card", async () => {
    setData([]);
    const html = await render(task(), "implement");
    expect(html).not.toContain("wf-plan-review-card");
  });

  it("keeps long unbroken messages inside the conversation column", async () => {
    setData(["task-1"]);
    const long = "x".repeat(4000);
    const html = await render(
      task({
        workflowRun: { workflowId: "code-feature", currentStepId: "check", completedSteps: [], stepApprovals: {} },
        messages: [{ id: "m1", author: "agent", body: long, createdAt: "2026-12-01T12:00:00.000Z", stepId: "check" }]
      }),
      "check"
    );
    expect(html).toContain(long);
    expect(html).toContain("Agent is working");
  });

  it("shows the send action inside the same workspace as the messages", async () => {
    setData(["task-1"]);
    const html = await render(task({ workflowRun: { workflowId: "code-feature", currentStepId: "check", completedSteps: [], stepApprovals: {} } }), "check");
    const workspace = html.slice(html.indexOf('class="wf-step-discuss"'), html.indexOf("</section>", html.indexOf("wf-step-composer")));
    expect(workspace).toContain("wf-step-chat");
    expect(workspace).toContain("Send to agent");
    expect(workspace).toContain("To grok");
    expect(workspace).not.toContain("Send plan change");
  });

  it("shows effort once: not in routing details", () => {
    const routing = readFileSync(
      path.join(process.cwd(), "src/ui/features/tasks/detail/workflow/panel/routing-panel.tsx"),
      "utf8"
    );
    expect(routing).not.toContain("effectiveEffort");
    expect(routing).toContain("Routing and quota");
  });

  it("lays out two columns only from 1100px and caps the prose measure", () => {
    const css = readFileSync(path.join(process.cwd(), "src/ui/styles/workflow-canvas.css"), "utf8");
    expect(css).toMatch(/\.wf-step-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/@media \(min-width: 1100px\)[\s\S]*minmax\(0, 88ch\)/);
  });

  it("keeps the conversation from shrinking to nothing in the scrolling main column, and shows focus on the hidden file input", () => {
    const css = readFileSync(path.join(process.cwd(), "src/ui/styles/workflow-canvas.css"), "utf8");
    expect(css).toMatch(/\.wf-step-main > \.wf-step-discuss\s*\{\s*flex:\s*0 0 auto/);
    const detail = readFileSync(path.join(process.cwd(), "src/ui/styles/task-detail.css"), "utf8");
    expect(detail).toContain(".attachment-input-pick:focus-within");
  });

  describe("canvas badge agrees with the step state", () => {
    // A daemon-driven gate step would normally say "Advancing automatically".
    const gateWorkflow: WorkflowSummary = {
      ...workflow,
      stepIds: ["plan_gate", "implement"],
      steps: {
        plan_gate: { kind: "create_merge_request", agent: "author", approval: "none", next: "implement" },
        implement: { kind: "agent_turn", agent: "author", approval: "none" }
      }
    };

    it("says a review is needed, never 'no action needed', while a decision is open", async () => {
      setData([]);
      const { canvasNote } = await import("../src/ui/features/tasks/detail/workflow/state.ts");
      const open = withPlan(task(), "pending", "plan_gate");
      expect(canvasNote(open, gateWorkflow)).toEqual({ text: "Waiting for your review", needsAction: true });
    });

    it("keeps the automatic note when no decision is open", async () => {
      setData([]);
      const { canvasNote } = await import("../src/ui/features/tasks/detail/workflow/state.ts");
      const plain = task({ workflowRun: { workflowId: "code-feature", currentStepId: "plan_gate", completedSteps: [], stepApprovals: {} } });
      expect(canvasNote(plain, gateWorkflow)?.needsAction).toBe(false);
      expect(canvasNote(withPlan(task(), "approved", "plan_gate"), gateWorkflow)?.needsAction).toBe(false);
    });

    it("renders the review badge on the canvas and not the automatic one", async () => {
      setData([]);
      const { h } = await import("preact");
      const { renderToString } = await import("preact-render-to-string");
      const { WorkflowCanvas } = await import("../src/ui/features/tasks/detail/workflow/canvas.tsx");
      const html = renderToString(
        h(WorkflowCanvas, { task: withPlan(task(), "pending", "plan_gate"), workflow: gateWorkflow, selectedStepId: "plan_gate", onSelectStep: () => {} })
      );
      expect(html).toContain("wf-auto-note needs-action");
      expect(html).toContain("Waiting for your review");
      expect(html).not.toContain("no action needed");
    });
  });
});
