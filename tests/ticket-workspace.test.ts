import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REVIEW_REWORK_PAUSED } from "../src/core/review/rework.ts";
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
      usage: { status: "loading", report: null },
      onRefreshUsage: () => {}
    }));
  }

  it("shows review feedback and keeps an approved plan valid unless approval is explicitly pending", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    ui.data!.workflows = [{ ...workflow, steps: { ...workflow.steps, implement: { kind: "agent_turn", agent: "author", approval: "required" } } }];
    const t = withPlan(task({ reviewRemediation: { authorStepId: "implement", reviewStepId: "review", findings: "Keep paths scoped." } }), "approved", "implement");
    expect(await render(t)).toContain("Keep paths scoped.");
    expect(await render(t, "plan")).not.toContain("Keep paths scoped.");
    expect((await signal(t)).action?.action).not.toBe("approve");
    t.workflowRun!.stepApprovals["implement"] = { stepId: "implement", status: "pending" };
    expect((await signal(t)).action?.action).toBe("approve");
    setData([t.id]);
    expect((await signal(t)).headline).toBe("Addressing review feedback");
  });

  it("keeps noisy host failures out of the headline and exposes diagnostics on demand", async () => {
    setData([]);
    const blockedReason = "Mechanical checks failed (1 of 6).\n### Tests\nExit code: 1\nCommand: npm test\n\n" +
      "hint: network timeout warning\n".repeat(180) + " FAIL  tests/example.test.ts > compares reviews";
    const t = task({ blockedReason });
    const s = await signal(t);
    expect(s.headline).toBe("Implement stopped: 1 of 6 host checks failed");
    expect(s.detail).toContain("npm test");
    const html = await render(t);
    expect(html).toContain("Check details");
    expect(html).toContain("tests/example.test.ts");
    expect(html).not.toContain("hint: network timeout warning");
  });

  it.each([
    ["unchanged", "The reviewed files have not changed."],
    ["cycle", "The files match an earlier review."],
    ["repeated", "The reviewer raised only previously reported issues."],
    ["unverified", "Mission Control could not verify progress since the last review."]
  ] as const)("shows review rework pause reason %s", async (pauseReason, detail) => {
    setData([]);
    const current = withPlan(task({
      blockedReason: REVIEW_REWORK_PAUSED,
      reviewRemediation: { authorStepId: "implement", reviewStepId: "plan_review", findings: "Fix the caller.", pauseReason }
    }), "approved", "plan_review");
    expect(await signal(current)).toMatchObject({ attn: "review", word: "Needs you", detail });
  });

  it.each([
    REVIEW_REWORK_PAUSED,
    "Review needs a decision after two automatic rework passes."
  ])("shows review rework as a decision with the outstanding findings for %s", async (blockedReason) => {
    setData([]);
    const current = withPlan(task({
      blockedReason,
      reviewRemediation: { authorStepId: "implement", reviewStepId: "plan_review", findings: "Preserve the caller’s default." }
    }), "approved", "plan_review");
    expect(await signal(current)).toMatchObject({ attn: "review", word: "Needs you" });
    const html = await render(current);
    expect(html).not.toContain("two automatic rework passes");
    expect(html).toContain("Continue implementation");
    expect(html).toContain("Revise plan");
    expect(html).toContain("Preserve the caller’s default.");
    expect(html).not.toContain("Retry step");
  });

  it("shows host processing as active work after a retry's agent turn ends", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    ui.data!.workflows = [{ ...workflow, steps: { ...workflow.steps, implement: { kind: "agent_turn", agent: "author", approval: "none", modifiesRepo: true } } }];
    const { runningTasks, attentionQueue } = await import("../src/ui/features/home/selectors.ts");
    const t = task({
      runId: "run-1", branch: "harness/task", repoPath: "/tmp/example",
      mergeRequest: { provider: "github", url: "https://example.com/pull/1", number: 1, state: "open" },
      activeSteeringAttempt: { runId: "run-1", stepId: "implement", phase: "settling", followups: 1 }
    });
    expect(runningTasks([t])).toEqual([t]);
    expect(attentionQueue([t]).total).toBe(0);
    const html = await render(t);
    expect(html).toContain("Mission Control is checking the submission");
    expect(html).toContain("Host verification in progress");
    expect(html).not.toContain("Retry 1 of 2");
    expect(html).not.toContain('data-detail-action="stop"');
    t.runId = "other";
    t.workflowRun!.currentStepId = "merge";
    expect(runningTasks([t])).toEqual([]);
    expect(await render(t, "implement")).not.toContain("Retry 1 of 2");
  });

  it("keeps an automatic planning retry out of Needs you and shows a real question", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    const { attentionQueue } = await import("../src/ui/features/home/selectors.ts");
    ui.data!.workflows = [{ ...workflow, steps: { ...workflow.steps, plan: { kind: "conversation", agent: "author", approval: "none" } } }];
    const t = task({
      messages: [{ id: "m1", author: "agent", body: "An invalid response", createdAt: "2026-01-01", stepId: "plan" }]
    });
    t.workflowRun = {
      ...t.workflowRun!, currentStepId: "plan", completedSteps: [],
      executionPolicy: { version: 1, reviewPreference: "auto" }
    };
    expect(attentionQueue([t]).total).toBe(0);
    t.workflowRun.planQuestion = "Which field should be supported?";
    expect(attentionQueue([t]).total).toBe(1);
  });

  it("uses the bundled Code Feature workflow's approval step name in the stepper", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    const { validateWorkflow } = await import("../src/core/workflows/validate.ts");
    const { orderedStepIds } = await import("../src/core/workflows/graph.ts");
    const { parse } = await import("yaml");
    const def = validateWorkflow(parse(readFileSync(new URL("../workflows/code-feature-v3.yml", import.meta.url), "utf8")));
    ui.data!.workflows = [{ ...def, stepIds: orderedStepIds(def) }];
    const t = withPlan(task(), "pending", "approve_plan");
    t.workflowRun!.workflowId = def.id;
    t.workflowRun!.reviewPolicy = { ...policy, ...def.planReview! };
    t.workflowRun!.planReviews = [{ version: 2, verdict: "approved", findings: "The plan covers the scope.", runId: "review" }];
    const html = await render(t);
    expect(html).toContain(">Plan review</span>");
    expect(html).toContain(">Approve plan</span>");
    expect(html).not.toContain(">Plan gate</span>");
  });

  it("pairs a localhost denial only with the same attempt's host checks", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    const t = task({ messages: [{ id: "m", author: "agent", body: "listen EPERM: operation not permitted 127.0.0.1", createdAt: "2026-12-07T13:20:15Z", stepId: "implement" }] });
    const run = { id: "a", stepId: "implement", agent: "codex", taskTitle: t.title, taskId: t.id, artifacts: [], status: "completed", startedAt: "2026-12-07T13:11:00Z" };
    ui.data!.runs = [run];
    expect(await render(t)).toContain("Agent sandbox blocked localhost");
    expect(await render(t)).toContain("No host result recorded");
    t.messages[0]!.body = "Sandbox restrictions blocked loopback and Keychain access. Tests failed with listen EPERM.";
    t.activeSteeringAttempt = { stepId: "implement", runId: "a", phase: "settling", followups: 0 };
    t.runId = "a";
    expect(await render(t)).toContain("Agent sandbox blocked localhost and Keychain access");
    expect((await signal(t)).headline).toBe("Mission Control is processing the result");
    expect(await render(t)).toContain("Host verification in progress");
    t.activeSteeringAttempt.phase = "finished";
    t.validatedAuthorRevision = { runId: "a", branch: "task", revision: "b4f3f2e291", checks: "Mechanical checks passed (Tests)." };
    expect(await render(t)).toContain("Host checks passed · b4f3f2e");
    t.validatedAuthorRevision.checks = "Mechanical checks failed (1 of 3).";
    expect(await render(t)).toContain("Host checks failed");
    t.validatedAuthorRevision.checks = "Mechanical checks passed (Lint). Skipped (tooling unavailable): Tests.";
    expect(await render(t)).toContain("Some host checks skipped");
    ui.data!.runs.push({ ...run, id: "b", startedAt: "2026-12-07T14:00:00Z" });
    t.messages.push({ ...t.messages[0]!, id: "later", createdAt: "2026-12-07T14:01:00Z", body: "Tests failed." });
    const history = await render(t);
    expect(history.indexOf("Some host checks skipped")).toBeGreaterThan(-1);
    expect(history.indexOf("Some host checks skipped")).toBeLessThan(history.indexOf("Tests failed."));
    expect(history.slice(history.indexOf("Tests failed."))).not.toContain("b4f3f2e");
  });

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
      expect(s).toMatchObject({ tone: "need", mode: "quota", headline: "No eligible agent can run this step" });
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

    it.each(["github", "gitlab"] as const)("shows %s links and an approved plan dialog trigger in Properties", async provider => {
      setData([]);
      const html = await render(withPlan(task({
        branch: "harness/feature", repoPath: "/projects/calculator",
        mergeRequest: { provider, number: 85, url: "https://example.com/requests/85", state: "open" }
      }), "approved", "implement"));
      const rail = html.slice(html.indexOf("<aside"), html.indexOf("Agent and model</h3>"));
      expect(rail).toContain("Properties");
      expect(rail).toContain("calculator");
      expect(rail).toContain("harness/feature");
      expect(rail).toContain("https://example.com/requests/85");
      expect(rail).toContain(provider === "github" ? "PR #85" : "MR #85");
      expect(rail).toContain("Open");
      expect(rail).toContain('aria-haspopup="dialog"');
      expect(rail).toContain("Approved plan");
      expect(rail).not.toContain("Reuse the helper");
      expect(rail).not.toContain("Show full plan");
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
      const { ui } = await import("../src/ui/app/state.ts");
      ui.data!.runs = [{
        id: "run-1", taskId: "task-1", taskTitle: "Example", agent: "grok", status: "running",
        startedAt: "2026-06-06T12:00:00.000Z", artifacts: [], stepId: "implement"
      }];
      const html = await render(task({ runId: "run-1" }));
      expect(html).toContain('aria-label="Change agent and model for Implement"');
      expect(html.split("<dialog")[0]!.match(/>Grok</g)?.length).toBe(1);
      expect(html).toContain("a change applies from its next turn");
    });

    it("a finished step opens the dialog read-only", async () => {
      setData([]);
      const html = await render(task({ resolution: "completed" }), "plan");
      expect(html).toContain('aria-label="Show agent and model used for Plan"');
      expect(html).toContain("This step is finished.");
      expect(html).not.toContain(">Save<");
      expect(html).not.toContain("Send to agent");
    });
  });

  it("builds the Agent and model dialog on the shared EditDialog, with dirty tracking", () => {
    const source = readFileSync(path.join(process.cwd(), "src/ui/features/tasks/detail/workflow/panel/agent-dialog.tsx"), "utf8");
    expect(source).toContain("<EditDialog");
    expect(source).toMatch(/dirty=\{dirty\}/);
    expect(source).not.toContain("<dialog");
  });

  it("opens the approved version in full with plan history", async () => {
    const { h } = await import("preact");
    const { renderToString } = await import("preact-render-to-string");
    const { PlanReviewPanel } = await import("../src/ui/features/tasks/detail/workflow/panel/plan-review.tsx");
    setData([]);
    const html = renderToString(h(PlanReviewPanel, { task: withPlan(task(), "approved", "implement"), inDialog: true }));
    expect(html).not.toContain("tk-plan-list");
    expect(html).toContain("tk-plan-md");
    expect(html).toContain("Show plan history");
    expect(html).toContain("Reuse the helper");
  });

  it("the header chip says Failed for a stopped step and keeps the board status otherwise", async () => {
    setData([]);
    const failed = await render(task({ blockedReason: "This implementation attempt did not produce a new revision on the expected branch." }));
    expect(failed).toMatch(/class="tk-pm is-failed" data-attn="blocked"[^>]*>.*?Failed<\/span>/s);
    expect(failed).not.toContain(">In progress<");
    setData(["task-1"]);
    const running = await render(task());
    expect(running).toMatch(/class="tk-pm is-(?!failed)/);
    expect(running).not.toContain("tk-pm is-failed");
  });

  it("names the recorded agent for a stopped step when a live route is unavailable", async () => {
    setData([]);
    const { ui } = await import("../src/ui/app/state.ts");
    ui.data!.runs = [{
      id: "run-1", taskId: "task-1", taskTitle: "Example", agent: "codex", status: "failed",
      startedAt: "2026-06-06T12:00:00.000Z", artifacts: [], stepId: "implement"
    }];
    const html = await render(task({ runId: "run-1", blockedReason: "This implementation attempt did not produce a new revision on the expected branch." }));
    expect(html).toMatch(/tk-rowbtn-k">Ran</);
    expect(html).toContain("<b>Codex</b>");
  });

  it("labels a retry that ended without a commit, in the state line and the chat", async () => {
    setData(["task-1"]);
    const retrying = task({
      runId: "run-1",
      currentActivity: "thinking",
      activeSteeringAttempt: {
        runId: "run-1", stepId: "implement", phase: "open", followups: 1,
        repairReason: "This implementation attempt did not produce a new revision on the expected branch."
      }
    });
    expect((await signal(retrying)).detail).toContain("Implement, retry 1 of 2:");
    const html = await render(retrying);
    expect(html).toContain("Retry 1 of 2 · no commit yet");
    expect(html.match(/Retry 1 of 2 · no commit yet/g)?.length).toBe(2);
    expect(await render(task())).not.toContain("Retry 1 of");
  });

  it("a stopped retry reads as no new commit, not as the raw error", async () => {
    setData([]);
    const s = await signal(task({
      blockedReason: "This implementation attempt did not produce a new revision on the expected branch."
    }));
    expect(s).toMatchObject({ mode: "failed", headline: "Implement stopped: no new commit" });
  });

  it("moves the request, facts, reviews and timeline out of the side column into Details", async () => {
    setData(["task-1"]);
    const html = await render(task({ description: "Add a queue limit.\n\n---\nIntake rationale: It changes one module." }));
    const at = html.lastIndexOf("<dialog");
    const screen = html.slice(0, at);
    const sheet = html.slice(at);
    expect(screen).toContain("Request and details");
    expect(screen).not.toContain("Reported usage");
    expect(screen).not.toContain("Timeline");
    expect(sheet).toContain("Why this workflow");
    expect(sheet).toContain("It changes one module.");
    expect(sheet).toContain("Reported usage");
  });

  it("orders the side column: plan, agent row, live run", async () => {
    setData(["task-1"]);
    const html = await render(withPlan(task({ runId: "run-1" }), "approved", "implement"));
    const plan = html.indexOf("Approved plan");
    const agent = html.indexOf("Agent and model</h3>");
    const live = html.indexOf("Live run</h3>");
    expect(plan).toBeGreaterThan(-1);
    expect(plan).toBeLessThan(agent);
    expect(agent).toBeLessThan(live);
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

    it("stacks through 1080px: plan, agent, live run, then the conversation with a pinned composer", () => {
      const narrow = block("max-width: 1080px");
      expect(narrow).toMatch(/\.tk-ws \{\s*flex: none/);
      expect(narrow).toMatch(/"steps" "plan" "fa" "agent" "live" "head" "main"/);
      expect(narrow).toMatch(/\.tk-thread \{\s*overflow: visible/);
      expect(narrow).toMatch(/\.tk-cwrap \{[^}]*position: sticky/);
    });

    it("splits 60/40 from 1081px, with bounded scroll regions", () => {
      const wide = block("min-width: 1081px");
      expect(wide).toMatch(/grid-template-columns: minmax\(0, 6fr\) minmax\(0, 4fr\)/);
      expect(wide).toMatch(/\.tk-rail \{[^}]*overflow: auto/);
      expect(css).toMatch(/\.tk-thread \{[^}]*overflow: auto/);
      expect(css).toMatch(/\.tk-live-feed \{[^}]*overflow: auto/);
    });

    it("gives the live run its own 42/34/24 column from 2200px", () => {
      const xl = block("min-width: 2200px");
      expect(xl).toMatch(/minmax\(0, 42fr\) minmax\(0, 34fr\) minmax\(0, 24fr\)/);
      expect(xl).toMatch(/"head ctx live" "main ctx live"/);
      expect(xl).toMatch(/\.tk-plan-md \{[^}]*max-height: none/);
    });

    it("caps the reading text at 680px, 760px from 1500px and 840px from 1800px", () => {
      expect(css).toMatch(/\.tk-thread-in \{[^}]*max-width: 680px/);
      expect(block("min-width: 1500px")).toMatch(/max-width: 760px/);
      expect(block("min-width: 1800px")).toMatch(/max-width: 840px/);
    });

    it("hides the plan bullets behind Show full plan on phones", () => {
      expect(css).toMatch(/@media \(max-width: 700px\) \{\s*\/\*[^*]*\*\/\s*\.tk-plan-sub,\s*\.tk-plan-list \{\s*display: none/);
    });
  });
});
