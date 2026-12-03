import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, HarnessTask, WorkflowSummary } from "../src/ui/app/types.ts";
import type { RoutingDecisionView } from "../src/core/runs/routing-decision.ts";

// UI-only tests: no harness state, so no HARNESS_ROOT and no temp repository.

const workflow: WorkflowSummary = {
  id: "code-feature",
  name: "Plan, review, implement",
  initial: "plan",
  stepIds: ["plan", "plan_review", "implement", "merge"],
  steps: {
    plan: { kind: "agent_turn", agent: "author", approval: "none" },
    plan_review: { kind: "review", agent: "author", approval: "none" },
    implement: { kind: "review", agent: "author", approval: "none" },
    merge: { kind: "create_merge_request", agent: "author", approval: "none" }
  },
  defaults: { author: "grok", reviewer: "grok", effort: "medium" }
};

const policy = {
  mode: "plan_and_final" as const,
  source: "intake" as const,
  mandatory: false,
  revision: 1,
  reason: "Touches authentication.",
  openDecision: "Which session stays valid?",
  uncertainty: "The limit is a guess.",
  gateStepId: "plan_review",
  implementationStepId: "implement",
  planningStepId: "plan"
};

const PLAN = "1. Reuse the helper\n2. Add a queue limit\n3. Cover the empty state\n4. Add tests";

function task(overrides: Partial<HarnessTask> = {}): HarnessTask {
  const now = new Date().toISOString();
  return {
    id: "task-1",
    title: "Add a queue limit",
    description: "",
    agent: "grok",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: now,
    updatedAt: now,
    approvedAt: now,
    workflowRun: { workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan", "plan_review"], stepApprovals: {} },
    ...overrides
  };
}

function withPlan(base: HarnessTask, status: "pending" | "approved", currentStepId: string): HarnessTask {
  const now = new Date().toISOString();
  return {
    ...base,
    workflowRun: {
      ...base.workflowRun!,
      currentStepId,
      reviewPolicy: policy,
      planDecision: { version: 2, policyRevision: 1, status, createdAt: now, reason: "Review.", openDecision: policy.openDecision },
      planDecisionHistory: [
        { version: 1, policyRevision: 1, status: "changes_requested", createdAt: now, reason: "Review.", openDecision: null, feedback: "Cover the empty state." }
      ],
      planArtifacts: [
        { version: 1, content: "old", runId: "r0", stepId: "plan", createdAt: now, references: [] },
        { version: 2, content: PLAN, runId: "r1", stepId: "plan", createdAt: now, references: [] }
      ]
    }
  };
}

const quotaRouting: RoutingDecisionView = {
  blocked: { reason: "Grok's usage limit is reached.", alternatives: [{ toolId: "codex", modelPoolId: "gpt-5" }] }
};

describe("ticket workspace", () => {
  let setData: (inflight: string[]) => void;

  beforeEach(async () => {
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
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
        settings: { defaultAgent: "grok", activityThresholds: { staleMs: 600_000, longRunMs: 6_000_000 }, theme: "dark", projectsRoot: "/tmp" },
        agents: [{ id: "grok", displayName: "Grok", supportsEffort: true }, { id: "codex", displayName: "Codex", supportsEffort: true }],
        activityThresholds: { staleMs: 600_000, longRunMs: 6_000_000 },
        inflightTaskIds: inflight
      } as unknown as AppState;
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function signal(t: HarnessTask, routing?: RoutingDecisionView) {
    const { ticketSignal } = await import("../src/ui/features/tasks/detail/signal-state.ts");
    return ticketSignal(t, routing ?? null);
  }

  async function render(t: HarnessTask, stepId: string | null = null): Promise<string> {
    const { h } = await import("preact");
    const { renderToString } = await import("preact-render-to-string");
    const { WorkflowPane } = await import("../src/ui/features/tasks/detail/workflow/index.tsx");
    return renderToString(h(WorkflowPane, {
      task: t,
      selectedStepId: stepId,
      onSelectStep: () => {},
      activeTab: "conversation",
      onTabChange: () => {},
      usage: { status: "loading", report: null },
      onRefreshUsage: () => {}
    }));
  }

  describe("one signal says whether the operator must act", () => {
    it("starting: running tone, no action needed, Stop only", async () => {
      setData(["task-1"]);
      const s = await signal(task());
      expect(s).toMatchObject({ tone: "run", word: "Starting", headline: "Nothing needed from you" });
      expect(s.action?.action).toBe("stop");
      expect(s.actionIsPrimary).toBe(false);
    });

    it("running: once the agent reports, the word is Running and still nothing is asked", async () => {
      setData(["task-1"]);
      const s = await signal(task({ currentActivity: "editing files" }));
      expect(s).toMatchObject({ tone: "run", word: "Running", headline: "Nothing needed from you" });
    });

    it("waiting for review: the decision is the only primary, and the revised wording is earned", async () => {
      setData([]);
      const s = await signal(withPlan(task(), "pending", "plan_review"));
      expect(s).toMatchObject({ tone: "need", word: "Needs you", mode: "plan", headline: "Approve the revised plan" });
    });

    it("an approved plan with no open decision asks nothing", async () => {
      setData(["task-1"]);
      const s = await signal(withPlan(task({ currentActivity: "x" }), "approved", "implement"));
      expect(s.tone).toBe("run");
      expect(s.mode).not.toBe("plan");
    });

    it("quota: a blocked route asks for a model, ahead of any failure text", async () => {
      setData([]);
      const s = await signal(task({ blockedReason: "usage limit reached" }), quotaRouting);
      expect(s).toMatchObject({ tone: "need", mode: "quota", headline: "Grok cannot run this step" });
    });

    it("quota from the provider error: the step failed and Retry is offered", async () => {
      setData([]);
      const s = await signal(task({ blockedReason: "error: usage limit reached" }));
      expect(s.mode).toBe("failed");
      expect(s.headline).toContain("exhausted usage");
    });

    it("finished: nothing needed, Requeue is outlined", async () => {
      setData([]);
      const s = await signal(task({ resolution: "completed" }));
      expect(s).toMatchObject({ tone: "ok", word: "Finished", actionIsPrimary: false });
      expect(s.action?.action).toBe("requeue");
    });
  });

  describe("screen order and content", () => {
    it("puts the signal before the steps, and the steps before the conversation", async () => {
      setData(["task-1"]);
      const html = await render(task());
      const sig = html.indexOf('aria-label="Ticket status"');
      expect(sig).toBeGreaterThan(-1);
      expect(sig).toBeLessThan(html.indexOf('aria-label="Steps"'));
      expect(html.indexOf('aria-label="Steps"')).toBeLessThan(html.indexOf('aria-label="Conversation"'));
      expect(html).toContain('aria-current="step"');
    });

    it("at the plan gate the band holds Approve plan and the composer points to it", async () => {
      setData([]);
      const html = await render(withPlan(task(), "pending", "plan_review"));
      expect(html).toContain("Approve plan");
      expect(html).toContain("Request changes…");
      expect(html).toContain("Plan for your decision");
      expect(html).toContain("Open question:");
      expect(html).toContain("To reply, use Request changes in the header.");
      expect(html).not.toContain("Send to agent");
      expect(html).not.toMatch(/version \d/);
    });

    it("an approved plan reads as history: three bullets, no decision text", async () => {
      setData([]);
      const html = await render(withPlan(task(), "approved", "implement"));
      expect(html).toContain("Approved plan");
      expect(html).toContain("<li>Reuse the helper</li>");
      expect(html).toContain("<li>Cover the empty state</li>");
      expect(html).not.toContain("<li>Add tests</li>");
      expect(html).not.toContain("Open question:");
      expect(html).toContain("Show full plan");
    });

    it("without a plan the rail has no plan section", async () => {
      setData([]);
      const html = await render(task());
      expect(html).not.toContain("tk-plan");
    });

    it("keeps a long unbroken message in the thread and the composer after it", async () => {
      setData(["task-1"]);
      const long = "x".repeat(4000);
      const html = await render(task({
        messages: [{ id: "m1", author: "agent", body: long, createdAt: new Date().toISOString(), stepId: "implement" }]
      }));
      expect(html).toContain(long);
      expect(html.indexOf(long)).toBeLessThan(html.indexOf("Send to agent"));
    });

    it("offers a plan change as a mode, not a checkbox, only on a steerable step with a policy", async () => {
      setData(["task-1"]);
      const steerable = withPlan(task({
        activeSteeringAttempt: { runId: "run-1", stepId: "implement", phase: "open", followups: 0 }
      }), "approved", "implement");
      const html = await render(steerable);
      expect(html).toContain("Propose a plan change");
      expect(html).not.toContain('type="checkbox"');
      expect(await render(task())).not.toContain("Propose a plan change");
    });

    it("shows agent, model and effort once, in the row that opens the dialog", async () => {
      setData(["task-1"]);
      const html = await render(task());
      expect(html).toContain('aria-label="Change agent and model for Implement"');
      expect(html.split("<dialog")[0]!.match(/>Grok</g)?.length).toBe(1);
      expect(html).toContain("a change applies from its next turn");
    });

    it("a finished step opens the dialog read-only", async () => {
      setData([]);
      const html = await render(task({ resolution: "completed" }), "plan");
      expect(html).toContain('aria-label="Show agent and model used for Plan"');
      expect(html).not.toContain(">Save<");
      expect(html).not.toContain("Send to agent");
    });
  });

  describe("unsaved edits in the Agent and model dialog", () => {
    it("closes a clean dialog at once and asks before discarding a dirty one", async () => {
      const { requestDialogClose } = await import("../src/ui/features/tasks/detail/workflow/panel/agent-dialog-guard.ts");
      const dlg = { open: true, close: vi.fn() };
      const ask = vi.fn(async () => false);
      expect(await requestDialogClose(dlg, () => false, ask)).toBe(true);
      expect(ask).not.toHaveBeenCalled();
      dlg.close.mockClear();
      expect(await requestDialogClose(dlg, () => true, ask)).toBe(false);
      expect(dlg.close).not.toHaveBeenCalled();
      expect(await requestDialogClose(dlg, () => true, async () => true)).toBe(true);
      expect(dlg.close).toHaveBeenCalledOnce();
    });
  });

  it("the plan summary is the first three plan lines without list markers", async () => {
    const { planSummary } = await import("../src/ui/features/tasks/detail/workflow/panel/plan-review.tsx");
    expect(planSummary("- a\n\n2) b\n* c\n4. d\nReferences: x")).toEqual(["a", "b", "c"]);
  });

  it("keeps the file split under the 500-line rule", () => {
    for (const file of ["workflow/index.tsx", "signal.tsx", "signal-state.ts", "header.tsx", "workflow/panel/agent-dialog.tsx", "workflow/panel/step-chat.tsx"]) {
      const lines = readFileSync(path.join(process.cwd(), "src/ui/features/tasks/detail", file), "utf8").split("\n").length;
      expect(lines, file).toBeLessThan(400);
    }
  });

  describe("breakpoints (task-detail.css)", () => {
    const css = readFileSync(path.join(process.cwd(), "src/ui/styles/task-detail.css"), "utf8");
    // Every block for one media query, joined, so rules can live near their component.
    const block = (query: string): string => {
      const parts: string[] = [];
      let start = css.indexOf(`@media (${query})`);
      expect(start, query).toBeGreaterThan(-1);
      while (start > -1) {
        let depth = 0;
        for (let i = css.indexOf("{", start); i < css.length; i++) {
          if (css[i] === "{") depth++;
          if (css[i] === "}" && --depth === 0) {
            parts.push(css.slice(start, i));
            break;
          }
        }
        start = css.indexOf(`@media (${query})`, start + 1);
      }
      return parts.join("\n");
    };

    it("stacks through 1080px with content-sized rows and the plan before the conversation", () => {
      const narrow = block("max-width: 1080px");
      expect(narrow).toMatch(/\.tk-ws \{\s*flex: none/);
      expect(narrow).toMatch(/"steps" "plan" "fa" "tabs" "main" "agent" "facts"/);
      expect(narrow).toMatch(/\.tk-thread \{\s*overflow: visible/);
      expect(narrow).toMatch(/\.tk-cwrap \{[^}]*position: sticky/);
    });

    it("splits into conversation and rail from 1081px, with bounded scroll regions", () => {
      const wide = block("min-width: 1081px");
      expect(wide).toMatch(/grid-template-columns: minmax\(0, 1fr\) var\(--tk-side\)/);
      expect(wide).toMatch(/\.tk-rail \{[^}]*overflow: auto/);
      expect(css).toMatch(/\.tk-thread \{[^}]*overflow: auto/);
      expect(css).toMatch(/\.tk-thread-in \{[^}]*max-width: 740px/);
    });

    it("adds the Live log column and drops the Activity tab from 1800px", () => {
      const xl = block("min-width: 1800px");
      expect(xl).toMatch(/"tabs rail act"/);
      expect(xl).toMatch(/\.tk-tab-act \{\s*display: none/);
      expect(css).toMatch(/max-width: 840px/);
    });

    it("hides the plan bullets behind Show full plan on phones", () => {
      expect(css).toMatch(/@media \(max-width: 700px\) \{\s*\/\*[^*]*\*\/\s*\.tk-plan-list \{\s*display: none/);
    });
  });
});
