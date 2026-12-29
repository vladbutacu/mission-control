import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { onboardProject } from "../src/core/projects/registry.ts";
import { approvePlanForImplementation, createTask, getTask } from "../src/core/tasks/tasks.ts";
import { currentStepNeedsApproval } from "../src/core/workflows/run.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { processNextApprovedTask } from "../src/daemon/processor.ts";
import { createServer } from "../src/server/app.ts";
import type { HarnessTask } from "../src/core/types.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { rmRoot } from "./helpers/rm-root.ts";
import { createWorkflowDaemonRoot, execFileAsync } from "./helpers/workflow-daemon-helpers.ts";

const recommendation = {
  mode: "final_only" as const,
  reason: "The affected path and regression are known.",
  openDecision: null,
  uncertainty: null
};

function plan(scope: "unchanged" | "changed" = "unchanged", content = "Fix null handling and add a regression.") {
  return JSON.stringify({
    outcome: "plan",
    content,
    references: ["src/payload.ts"],
    scope,
    ...(scope === "unchanged" ? { reviewRecommendation: recommendation } : {}),
    openDecision: scope === "changed" ? "May the fix change the public API?" : null
  });
}

describe("adaptive workflow review", () => {
  let root: string;
  let repoPath: string;
  let projectId: string;

  beforeEach(async () => {
    root = await createWorkflowDaemonRoot();
    const repo = await mkdtemp(path.join(tmpdir(), "harness-adaptive-repo-"));
    await execFileAsync("git", ["init"], { cwd: repo });
    const project = await onboardProject(root, { repoPath: repo });
    repoPath = project.repoPath;
    projectId = project.id;
  });

  afterEach(async () => {
    await Promise.all([rmRoot(root), rmRoot(repoPath)]);
  });

  function bugfix(extra: Partial<Parameters<typeof createTask>[1]> = {}) {
    return createTask(root, {
      title: "Handle missing payload",
      description: "An absent payload causes a crash. Keep the public API unchanged.",
      source: "manual",
      workflowId: "bugfix",
      projectId,
      repoPath,
      ...extra
    });
  }

  async function settlePlanning(task: HarnessTask, reply: string) {
    const runner = new DeterministicAgentRunner("codex");
    const run = vi.spyOn(runner, "runTurn");
    runner.setReplies([reply]);
    await processNextApprovedTask(root, { runner, wait: true });
    const settled = (await getTask(root, task.id))!;
    expect(run.mock.calls[0]?.[0].mode, settled.blockedReason).toBe("plan");
    return settled;
  }

  it("bypasses explicitly discretionary paired gates with a supported result", async () => {
    const task = await bugfix({ reviewRecommendation: recommendation });
    expect(task.workflowRun?.reviewPolicy).toMatchObject({ mode: "final_only", source: "intake", revision: 1 });
    const settled = await settlePlanning(task, plan());
    const run = settled.workflowRun!;
    expect(run.currentStepId).toBe("fix");
    expect(run.stepApprovals).toEqual({});
    expect(run.planArtifacts).toEqual([
      expect.objectContaining({ version: 1, content: "Fix null handling and add a regression.",
        runId: settled.runId, stepId: "investigate", references: ["src/payload.ts"] })
    ]);
    expect(currentStepNeedsApproval(await loadWorkflow(root, "bugfix"), run)).toBe(false);
  });

  it("preserves a plan with a contradictory optional recommendation and requires approval", async () => {
    const task = await bugfix({ reviewRecommendation: recommendation });
    const settled = await settlePlanning(task, JSON.stringify({
      ...JSON.parse(plan()),
      reviewRecommendation: { ...recommendation, uncertainty: "Confirm the registry accessor." }
    }));
    expect(settled.workflowRun).toMatchObject({
      currentStepId: "plan_gate",
      planRepairAttempts: 0,
      planArtifacts: [{ version: 1, content: "Fix null handling and add a regression." }],
      reviewPolicy: { mode: "plan_and_final", uncertainty: "Confirm the registry accessor." },
      planDecision: { version: 1, status: "pending" }
    });
    expect(await processNextApprovedTask(root, { runner: new DeterministicAgentRunner(), wait: true })).toBeNull();
  });

  it("escalates a changed scope and consumes a versioned approval once", async () => {
    const task = await bugfix({ reviewRecommendation: recommendation });
    const settled = await settlePlanning(task, plan("changed"));
    expect(settled.workflowRun?.currentStepId).toBe("plan_gate");
    expect(settled.workflowRun?.reviewPolicy).toMatchObject({
      mode: "plan_and_final", source: "investigation", revision: 2, openDecision: "May the fix change the public API?"
    });
    expect(settled.workflowRun?.planDecision).toMatchObject({ version: 1, status: "pending" });
    const app = createServer({ root, testMode: true });
    await request(app).post(`/api/tasks/${task.id}/approve`).send({
      expectedRunId: settled.runId ?? null, expectedStepId: "plan_gate"
    }).expect(409);
    await request(app).post(`/api/tasks/${task.id}/workflow-step`)
      .send({ stepId: "plan_gate", action: "skip" }).expect(409);
    await request(app).patch(`/api/tasks/${task.id}`)
      .send({ workflowRun: { currentStepId: "fix" } }).expect(200);
    expect((await getTask(root, task.id))?.workflowRun?.currentStepId).toBe("plan_gate");
    await request(app).post(`/api/tasks/${task.id}/approve-plan`).send({ version: 2 }).expect(409);
    const approvals = await Promise.allSettled([
      approvePlanForImplementation(root, task.id, 1),
      approvePlanForImplementation(root, task.id, 1)
    ]);
    expect(approvals.map((approval) => approval.status).sort()).toEqual(["fulfilled", "rejected"]);
    const run = (await getTask(root, task.id))!.workflowRun!;
    expect(run.currentStepId).toBe("fix");
    expect(run.planDecision).toMatchObject({ version: 1, status: "approved" });
    expect(currentStepNeedsApproval(await loadWorkflow(root, "bugfix"), run)).toBe(false);
  });

  it("preserves explicit review, rejects the superseded version and produces the next artifact", async () => {
    const task = await bugfix({ reviewPreference: "plan_and_final", reviewRecommendation: recommendation });
    expect(task.workflowRun?.reviewPolicy).toMatchObject({ mode: "plan_and_final", source: "operator" });
    await settlePlanning(task, plan());
    const app = createServer({ root, runner: new DeterministicAgentRunner("codex"), testMode: true });
    await request(app).post(`/api/tasks/${task.id}/request-plan-changes`)
      .send({ version: 1, feedback: "Cover the old payload format." }).expect(200);
    await settlePlanning(task, plan("unchanged", "Check the old payload format."));
    const run = (await getTask(root, task.id))!.workflowRun!;
    expect(run.planArtifacts?.map((artifact) => artifact.version)).toEqual([1, 2]);
    expect(run.planDecision).toMatchObject({ version: 2, status: "pending" });
    await request(app).post(`/api/tasks/${task.id}/approve-plan`).send({ version: 1 }).expect(409);
  });

  it("defaults direct creation to read-only investigation with review when scope is unverified", async () => {
    const task = await bugfix();
    expect(task.workflowRun?.reviewPolicy).toMatchObject({ mode: "investigate", source: "default" });
    const settled = await settlePlanning(task, "<proposed_plan>Compare the old and new payload contracts.</proposed_plan>");
    expect(settled.workflowRun?.currentStepId).toBe("plan_gate");
    expect(settled.workflowRun?.planDecision).toMatchObject({ version: 1, status: "pending" });
  });

  it("uses the investigation to resolve a direct request with no outstanding decision", async () => {
    const task = await bugfix();
    const settled = await settlePlanning(task, plan());
    expect(settled.workflowRun?.currentStepId).toBe("fix");
    expect(settled.workflowRun?.reviewPolicy).toMatchObject({
      mode: "final_only", source: "investigation", revision: 2
    });
  });

  it("keeps a structured blocking question at investigation and off the daemon queue", async () => {
    const task = await bugfix({ reviewRecommendation: { ...recommendation, mode: "investigate",
      openDecision: "Which billing contract applies?" } });
    const settled = await settlePlanning(task, JSON.stringify({
      outcome: "question", text: "Which billing contract applies?"
    }));
    expect(settled.workflowRun?.currentStepId).toBe("investigate");
    expect(settled.workflowRun?.planQuestion).toBe("Which billing contract applies?");
    expect(await processNextApprovedTask(root, { runner: new DeterministicAgentRunner(), wait: true })).toBeNull();
  });

  it("requires the Code Feature plan once even when intake recommends final review only", async () => {
    const task = await bugfix({ workflowId: "code-feature", reviewRecommendation: recommendation });
    expect(task.workflowRun?.reviewPolicy).toMatchObject({
      mode: "plan_and_final", source: "workflow", mandatory: true
    });
    const settled = await settlePlanning(task, plan());
    expect(settled.workflowRun?.currentStepId).toBe("plan_review");
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies(['{"decision":"approve","summary":"Plan checked.","comments":[]}']);
    await processNextApprovedTask(root, { reviewerRunner, wait: true });
    expect((await getTask(root, task.id))?.workflowRun?.planDecision?.status).toBe("pending");
    const approved = await approvePlanForImplementation(root, task.id, 1);
    const workflow = await loadWorkflow(root, approved.workflowRun!.workflowId);
    expect(approved.workflowRun?.currentStepId).toBe("implement");
    expect(currentStepNeedsApproval(workflow, approved.workflowRun!)).toBe(false);
  });

  it("uses the same versioned decision for a document workflow with a native draft", async () => {
    const task = await bugfix({ workflowId: "write-document", reviewRecommendation: recommendation });
    await settlePlanning(task, plan("unchanged", "Determine the handbook audience."));
    const settled = await settlePlanning(task, plan("unchanged", "Outline the handbook with examples."));
    expect(settled.workflowRun?.planArtifacts?.map((artifact) => artifact.stepId)).toEqual(["scope", "outline"]);
    expect(settled.workflowRun?.currentStepId).toBe("draft");
    expect(settled.workflowRun?.planDecision).toMatchObject({ version: 2, status: "pending" });
    const approved = await approvePlanForImplementation(root, task.id, 2);
    expect(approved.workflowRun?.currentStepId).toBe("draft");
    expect(approved.workflowRun?.completedSteps).toEqual(["scope", "outline"]);
    expect(approved.mergeRequest).toBeUndefined();
  });

  it("requires a real plan after interactive Done and bounds automatic repair", async () => {
    const task = await bugfix({ workflowId: "code-feature" });
    const runner = new DeterministicAgentRunner("codex");
    vi.spyOn(runner, "runTurn").mockResolvedValue({
      reply: "", command: "deterministic", rawLog: "", exitCode: 0, interactive: true, operatorOutcome: "done"
    });
    await processNextApprovedTask(root, { runner, wait: true });
    expect((await getTask(root, task.id))?.workflowRun).toMatchObject({ currentStepId: "plan", planRepairAttempts: 1 });
    await processNextApprovedTask(root, { runner, wait: true });
    const settled = (await getTask(root, task.id))!;
    expect(settled.workflowRun?.currentStepId).toBe("plan");
    expect(settled.workflowRun?.planArtifacts).toBeUndefined();
    expect(settled.blockedReason).toMatch(/after two attempts/);
  });

  it("reopens review after an operator changes the approved scope", async () => {
    const task = await bugfix({ reviewPreference: "plan_and_final" });
    await settlePlanning(task, plan());
    await approvePlanForImplementation(root, task.id, 1);
    const app = createServer({ root, testMode: true });
    await request(app).patch(`/api/tasks/${task.id}`)
      .send({ description: "Handle missing payloads in the public API and worker." }).expect(200);
    const reopened = (await getTask(root, task.id))!;
    expect(reopened.workflowRun?.currentStepId).toBe("investigate");
    expect(reopened.workflowRun?.planArtifacts?.map(({ version }) => version)).toEqual([1]);
    expect(reopened.workflowRun?.reviewPolicy).toMatchObject({ mode: "plan_and_final", revision: 2 });
    await request(app).post(`/api/tasks/${task.id}/approve-plan`).send({ version: 1 }).expect(409);
  });
});
