import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileInterruptedTasks } from "../src/core/bootstrap/reconciliation.ts";
import { recoverStoppedStructuredAttempts } from "../src/core/bootstrap/steering-recovery.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { cleanRuns, createRun, listAllRuns, updateRun } from "../src/core/tasks/runs.ts";
import { setTaskStageAgentOverride, setTaskStageModelPoolOverride } from "../src/core/tasks/tasks.ts";
import { approvePlanForImplementation, approveTask, createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { loadWorkflow, resetWorkflowCache } from "../src/core/workflows/index.ts";
import { prepareStepWorkspace } from "../src/core/worktrees/worktrees.ts";
import { runTaskTurn, processNextApprovedTask } from "../src/daemon/processor.ts";
import { clearInflightTurn } from "../src/runtime/sessions.ts";
import { createServer } from "../src/server/app.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult, LiveAgentRunner } from "../src/runners/types.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot, execFileAsync, persistPublishBeforeReview, waitForTask } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

class ControlledRunner implements LiveAgentRunner {
  readonly agent = "claude";
  readonly prompts: string[] = [];
  readonly requests: AgentTurnRequest[] = [];
  readonly abort = vi.fn();
  readonly sendOperatorMessage = vi.fn((_text: string) => this.supportsMidTurnInput);
  private resolveResult: ((value: AgentTurnResult) => void) | undefined;

  readonly supportsMidTurnInput: boolean;

  constructor(supportsMidTurnInput: boolean) {
    this.supportsMidTurnInput = supportsMidTurnInput;
  }

  runTurn(input: AgentTurnRequest): Promise<AgentTurnResult> {
    this.requests.push(input);
    this.prompts.push(input.prompt);
    return new Promise((resolve) => {
      this.resolveResult = resolve;
    });
  }

  finish(reply: string): void {
    this.resolveResult?.({ reply, rawLog: reply, command: "fake", exitCode: 0 });
  }
}

function plan(content: string, commandId?: string): string {
  return JSON.stringify({
    outcome: "plan",
    content,
    references: ["Task description"],
    scope: "unchanged",
    openDecision: null,
    ...(commandId ? { steeringReceipts: [{ id: commandId, evidence: "Added the operator's requirement to the plan." }] } : {})
  });
}

describe("workflow attempt steering", () => {
  let root: string;

  beforeEach(async () => {
    root = await createWorkflowDaemonRoot();
  });

  afterEach(async () => {
    await rmRoot(root);
  });

  async function ensureStarted(runner: ControlledRunner, times = 1): Promise<void> {
    await vi.waitFor(() => expect(runner.prompts).toHaveLength(times), { timeout: 5000 });
  }

  async function ensureSettled(taskId: string): Promise<void> {
    await waitForTask(root, taskId, (task) => task.activeSteeringAttempt?.phase === "finished");
  }

  function documentTask(target?: string) {
    return createTask(root, {
      title: "Write a customer guide",
      description: "Explain how to export a customer report.",
      ...(target ? { targets: [{ raw: `@${target}`, path: target, kind: "directory" as const }] } : {}),
      source: "manual",
      workflowId: "write-document",
      links: []
    });
  }

  it("rejects stale input before dispatching to a newer live process", async () => {
    const runner = new ControlledRunner(true);
    const task = await documentTask();
    const oldRun = await createRun(root, {
      taskId: task.id, taskTitle: task.title, agent: "claude", stepId: "scope",
      status: "completed", startedAt: new Date().toISOString(), artifacts: []
    });
    const newRun = (await runTaskTurn(root, task.id, { runner }))!;
    await ensureStarted(runner);
    const app = createServer({ root });
    try {
      await request(app).post(`/api/runs/${oldRun.id}/input`)
        .send({ text: "Wrong attempt", commandId: randomUUID() }).expect(409);
      expect(runner.sendOperatorMessage).not.toHaveBeenCalled();
    } finally {
      runner.finish(plan("Outline the report export guide."));
      await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "outline");
      await ensureSettled(task.id);
      clearInflightTurn(task.id, newRun.runId);
    }
  });

  it("persists one acceptance for a live correction retried through both routes", async () => {
    const runner = new ControlledRunner(true);
    const task = await documentTask();
    const turn = (await runTaskTurn(root, task.id, { runner }))!;
    await ensureStarted(runner);
    const app = createServer({ root });
    const commandId = randomUUID();
    const text = "Include the accessible export path.";
    try {
      const [input, message] = await Promise.all([
        request(app).post(`/api/runs/${turn.runId}/input`).send({ text, commandId }),
        request(app).post(`/api/tasks/${task.id}/messages`).send({
          body: text, stepId: "scope", targetRunId: turn.runId, commandId
        })
      ]);
      expect(message.status).toBe(201);
      expect([200, 202]).toContain(input.status);
      expect(input.body.steering.id).toBe(commandId);
      expect(message.body.steering.id).toBe(commandId);
      expect(runner.sendOperatorMessage).toHaveBeenCalledTimes(1);
      expect(runner.sendOperatorMessage.mock.calls[0]?.[0]).toContain(commandId);
      const current = (await getTask(root, task.id))!;
      expect(current.steeringCommands).toEqual([
        expect.objectContaining({ id: commandId, stepId: "scope", targetRunId: turn.runId, status: "sent" })
      ]);
      expect(current.messages.filter(({ id }) => id === commandId)).toHaveLength(1);
      await request(app).post(`/api/runs/${turn.runId}/input`)
        .send({ text: "Different correction", commandId }).expect(409);
    } finally {
      runner.finish(plan("Outline the accessible report export guide.", commandId));
      await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "outline");
      await ensureSettled(task.id);
      clearInflightTurn(task.id, turn.runId);
    }
  });

  it("verifies a queued batch correction within the same native step before advancing to later approval", async () => {
    const runner = new ControlledRunner(false);
    const task = await documentTask(root);
    const turn = (await runTaskTurn(root, task.id, { runner }))!;
    await ensureStarted(runner);
    const app = createServer({ root });
    const commandId = randomUUID();
    try {
      const queued = await request(app).post(`/api/runs/${turn.runId}/input`)
        .send({ text: "Include the CSV option.", commandId }).expect(202);
      expect(queued.body.steering.status).toBe("queued");
      runner.finish(plan("Cover export to PDF."));
      await waitForTask(root, task.id, (value) => value.activeSteeringAttempt?.phase === "followup");
      expect((await getTask(root, task.id))?.workflowRun?.currentStepId).toBe("scope");
      const followup = (await processNextApprovedTask(root, { runner }))!;
      expect(followup.runId).not.toBe(turn.runId);
      await ensureStarted(runner, 2);
      expect(runner.prompts.at(-1)).toContain("Include the CSV option.");
      expect(runner.prompts.at(-1)).toContain(commandId);
      expect(runner.prompts.at(-1)).toContain("Cover export to PDF.");
      await request(app).post(`/api/runs/${turn.runId}/input`)
        .send({ text: "Stale correction", commandId: randomUUID() }).expect(409);

      runner.finish(plan("Cover export to PDF and CSV.", commandId));
      const settled = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "outline");
      expect(settled?.steeringCommands?.[0]).toMatchObject({
        status: "acknowledged",
        receipt: { runId: followup.runId, evidence: "Added the operator's requirement to the plan." }
      });
      expect(settled?.workflowRun?.planArtifacts?.at(-1)?.content).toBe("Cover export to PDF and CSV.");

      await processNextApprovedTask(root, { runner });
      await ensureStarted(runner, 3);
      runner.finish(plan("Write the PDF and CSV instructions."));
      const gated = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "draft");
      expect(gated?.workflowRun?.currentStepId).toBe("draft");
      expect(await processNextApprovedTask(root, { runner })).toBeNull();
      expect((await listAllRuns(root)).every(({ stepId }) => stepId !== "draft")).toBe(true);

      await approvePlanForImplementation(root, task.id, gated?.workflowRun?.planDecision?.version);
      const draft = (await processNextApprovedTask(root, { runner }))!;
      await ensureStarted(runner, 4);
      expect(runner.requests.at(-1)?.mode ?? "execute").toBe("plan");
      expect(runner.requests.at(-1)?.cwd).toBe(root);
      runner.finish(JSON.stringify({ outcome: "artifact", content: "# Export a customer report\nChoose PDF or CSV." }));
      const completed = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "review");
      expect(completed?.workflowRun?.completedSteps).toContain("draft");
      expect((await listAllRuns(root)).find(({ id }) => id === draft.runId)?.stepArtifact?.file).toBe("summary.md");
    } finally {
      runner.finish(plan("Cover export to PDF and CSV.", commandId));
      await ensureSettled(task.id);
      clearInflightTurn(task.id);
    }
  });

  it("records a pause request and waits for the attempt to stop before acknowledging it", async () => {
    const runner = new ControlledRunner(true);
    const task = await documentTask();
    const turn = (await runTaskTurn(root, task.id, { runner }))!;
    await ensureStarted(runner);
    const app = createServer({ root });
    try {
      const pause = await request(app).post(`/api/runs/${turn.runId}/kill`).expect(202);
      expect(pause.body.pauseRequested).toBe(true);
      expect(runner.abort).toHaveBeenCalledOnce();
      expect((await getTask(root, task.id))?.pausedAt).toBeUndefined();
      await request(app).post(`/api/runs/${turn.runId}/input`)
        .send({ text: "Too late", commandId: randomUUID() }).expect(409);
      runner.finish(plan("I finished before receiving the cancellation."));
      const settled = await waitForTask(root, task.id, (value) => Boolean(value.pausedAt));
      expect(settled?.pausedAt).toBeDefined();
      expect(settled?.workflowRun?.currentStepId).toBe("scope");
    } finally {
      runner.finish("");
      await ensureSettled(task.id);
      clearInflightTurn(task.id);
    }
  });

  it("carries an acknowledged correction into author rework and requires evidence from the revised artifact", async () => {
    const task = await documentTask(root);
    await setTaskStageAgentOverride(root, task.id, "draft", "claude");
    await setTaskStageModelPoolOverride(root, task.id, "draft", "claude-default");
    const planner = new DeterministicAgentRunner("claude");
    planner.setReplies([plan("Scope the guide."), plan("Outline the guide.")]);
    await runTaskTurn(root, task.id, { runner: planner, wait: true });
    await runTaskTurn(root, task.id, { runner: planner, wait: true });
    await approvePlanForImplementation(root, task.id, 2);

    const author = new ControlledRunner(true);
    const initial = (await runTaskTurn(root, task.id, { runner: author }))!;
    await ensureStarted(author);
    const commandId = randomUUID();
    const text = "Describe how to export to CSV.";
    try {
      await request(createServer({ root })).post(`/api/runs/${initial.runId}/input`)
        .send({ text, commandId }).expect(200);
      author.finish(JSON.stringify({ outcome: "artifact", content: "Export to CSV.",
        steeringReceipts: [{ id: commandId, evidence: "The original draft lists CSV." }] }));
      const firstDraft = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "review");
      expect(firstDraft?.steeringCommands?.[0]?.receipt?.runId).toBe(initial.runId);
      await ensureSettled(task.id);

      const reviewer = new DeterministicAgentRunner("codex");
      await setTaskStageModelPoolOverride(root, task.id, "review", "codex-default");
      const review = vi.spyOn(reviewer, "runTurn");
      reviewer.setReplies([JSON.stringify({ decision: "request_changes", summary: "Add accessibility steps." }),
        JSON.stringify({ decision: "approve", summary: "CSV and accessibility steps verified." })]);
      const reviewing = await runTaskTurn(root, task.id, { runner: author, reviewerRunner: reviewer });
      const currentTask = (await getTask(root, task.id))!;
      expect(reviewing?.execution, currentTask.blockedReason).toBe("running");
      const routed = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "draft");
      expect(routed?.workflowRun?.currentStepId, routed?.blockedReason).toBe("draft");
      expect(routed?.reviewRemediation).toMatchObject({ authorStepId: "draft", reviewStepId: "review",
        findings: expect.stringContaining("Add accessibility steps.") });
      const rework = await waitForTask(root, task.id, (value) => value.activeSteeringAttempt?.stepId === "draft" || Boolean(value.blockedReason));
      expect(rework?.activeSteeringAttempt?.stepId, rework?.blockedReason).toBe("draft");
      await ensureStarted(author, 2);
      expect(author.prompts.at(-1)).toContain("Add accessibility steps.");
      expect(author.prompts.at(-1)).toContain(text);
      expect(author.prompts.at(-1)).toContain(commandId);
      author.finish(JSON.stringify({ outcome: "artifact", content: "Use the keyboard to open Export." }));
      const pending = await waitForTask(root, task.id, (value) => value.activeSteeringAttempt?.phase === "followup");
      expect(pending?.workflowRun?.currentStepId).toBe("draft");
      expect(pending?.steeringCommands?.[0]?.receipt?.runId).toBe(initial.runId);

      const repaired = (await processNextApprovedTask(root, { runner: author }))!;
      await ensureStarted(author, 3);
      expect(author.prompts.at(-1)).toContain(commandId);
      expect(author.prompts.at(-1)).toContain("## Outstanding review findings");
      expect(author.prompts.at(-1)).toContain("Add accessibility steps.");
      author.finish(JSON.stringify({ outcome: "artifact", content: "Use the keyboard to open Export and select CSV.",
        steeringReceipts: [{ id: commandId, evidence: "The revised draft preserves the CSV option." }] }));
      const revised = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "review");
      expect(revised?.steeringCommands?.[0]?.receipt).toMatchObject({ runId: repaired.runId,
        evidence: "The revised draft preserves the CSV option." });
      await ensureSettled(task.id);
      await runTaskTurn(root, task.id, {
        reviewerRunner: reviewer,
        installedToolIds: new Set(["claude", "codex"]),
        wait: true
      });
      expect(review.mock.calls.at(-1)?.[0].prompt).toContain("The revised draft preserves the CSV option.");
      expect(review.mock.calls.at(-1)?.[0].prompt).toContain("Verify each outstanding finding against the current revision before approving.");
      expect(review.mock.calls.at(-1)?.[0].prompt).toContain("Add accessibility steps.");
      const approved = await getTask(root, task.id);
      expect(approved?.reviewState).toBe("approved");
      expect(approved?.reviewRemediation).toBeUndefined();
    } finally {
      author.finish("");
      await ensureSettled(task.id);
      clearInflightTurn(task.id);
    }
  });
  it("preserves a correction accepted immediately before provider completion", async () => {
    const runner = new ControlledRunner(true);
    const task = await documentTask();
    const completion = runTaskTurn(root, task.id, { runner, wait: true });
    await ensureStarted(runner);
    const runId = (await getTask(root, task.id))!.runId!;
    runner.sendOperatorMessage.mockImplementation(() => {
      runner.finish(plan("Finish with the original scope."));
      return true;
    });
    const commandId = randomUUID();
    try {
      await request(createServer({ root })).post(`/api/runs/${runId}/input`)
        .send({ text: "Include the CSV option.", commandId }).expect(200);
    } finally {
      runner.finish("");
      await completion;
    }
    const provisional = await waitForTask(root, task.id, (value) => value.activeSteeringAttempt?.phase === "followup");
    expect(provisional?.workflowRun?.currentStepId).toBe("scope");
    expect(provisional?.steeringCommands?.[0]?.status).toBe("sent");
    expect(provisional?.workflowRun?.planArtifacts).toBeUndefined();
  });

  it("stops a provider at its deadline and schedules a bounded follow-up", async () => {
    const runner = new ControlledRunner(false);
    const task = await documentTask();
    runner.abort.mockImplementation(() => runner.finish(""));
    const turn = (await runTaskTurn(root, task.id, { runner, wait: true, attemptTimeoutMs: 20 }))!;
    expect(runner.abort).toHaveBeenCalledOnce();
    expect((await listAllRuns(root)).find(({ id }) => id === turn.runId)).toMatchObject({
      status: "blocked", blockedReason: "The provider exceeded the time limit for this attempt."
    });
    expect((await getTask(root, task.id))?.activeSteeringAttempt?.phase).toBe("followup");
  });

  it("recovers a queued correction after losing the read-only runner", async () => {
    const first = new ControlledRunner(false);
    const task = await documentTask();
    const turn = (await runTaskTurn(root, task.id, { runner: first }))!;
    await ensureStarted(first);
    const app = createServer({ root });
    const commandId = randomUUID();
    await request(app).post(`/api/runs/${turn.runId}/input`)
      .send({ text: "Restore the presentation constraints.", commandId }).expect(202);
    clearInflightTurn(task.id, turn.runId);

    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = once(orphan, "close");
    try {
      await updateRun(root, turn.runId, { providerPid: orphan.pid! });
      await reconcileInterruptedTasks(root);
      expect((await getTask(root, task.id))?.interruptedAt).toBeDefined();
      expect((await listAllRuns(root)).find(({ id }) => id === turn.runId)?.status).toBe("interrupted");
      expect(await processNextApprovedTask(root)).toBeNull();
      expect(await cleanRuns(root)).toEqual({ deleted: 0 });
    } finally {
      orphan.kill();
      await exited;
    }
    await recoverStoppedStructuredAttempts(root);
    expect((await getTask(root, task.id))?.interruptedAt).toBeUndefined();

    const runner = new ControlledRunner(false);
    const resumed = (await processNextApprovedTask(root, { runner }))!;
    expect(resumed.runId).not.toBe(turn.runId);
    await ensureStarted(runner);
    expect(runner.prompts.at(-1)).toContain("Restore the presentation constraints.");
    runner.finish(plan("Preserve the presentation constraints in the guide.", commandId));
    const done = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "outline");
    expect(done?.steeringCommands?.[0]?.receipt?.runId).toBe(resumed.runId);
    await ensureSettled(task.id);
  });

  it("interrupts a scope-changing correction and reopens planning before another author dispatch", async () => {
    const task = await createTask(root, {
      title: "Handle missing payload", description: "Keep the public API unchanged.",
      source: "manual", workflowId: "bugfix", links: [],
      reviewRecommendation: {
        mode: "final_only", reason: "Known null path.", openDecision: null, uncertainty: null
      }
    });
    await setTaskStageAgentOverride(root, task.id, "investigate", "claude");
    await setTaskStageModelPoolOverride(root, task.id, "investigate", "claude-default");
    await setTaskStageAgentOverride(root, task.id, "fix", "claude");
    await setTaskStageModelPoolOverride(root, task.id, "fix", "claude-default");
    const planner = new DeterministicAgentRunner("claude");
    planner.setReplies([plan("Add a regression and fix the null guard.")]);
    await runTaskTurn(root, task.id, { runner: planner, wait: true });
    const runner = new ControlledRunner(true);
    const turn = (await runTaskTurn(root, task.id, { runner }))!;
    await ensureStarted(runner);
    const commandId = randomUUID();
    try {
      const app = createServer({ root });
      await request(app).post(`/api/tasks/${task.id}/messages`).send({
        body: "Review whether we can change the public API.", stepId: "fix", targetRunId: turn.runId,
        commandId, requiresPlanReview: true
      }).expect(201);
      expect(runner.abort).toHaveBeenCalledOnce();
      expect(runner.sendOperatorMessage).not.toHaveBeenCalled();
      expect((await getTask(root, task.id))?.workflowRun?.currentStepId).toBe("fix");
      runner.finish("Done with the previous scope.");
      const reopened = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "investigate");
      expect(reopened?.workflowRun?.reviewPolicy?.mode).toBe("plan_and_final");

      await processNextApprovedTask(root, { runner });
      await ensureStarted(runner, 2);
      expect(runner.prompts.at(-1)).toContain(commandId);
      runner.finish(plan("Use the existing API and surface the option for review.", commandId));
      const gated = await waitForTask(root, task.id, (value) => value.workflowRun?.currentStepId === "plan_gate");
      expect(gated?.workflowRun?.planDecision?.status).toBe("pending");
      expect(await processNextApprovedTask(root, { runner })).toBeNull();
      expect((await listAllRuns(root)).filter(({ stepId }) => stepId === "fix")).toHaveLength(1);
    } finally {
      runner.finish("");
      await ensureSettled(task.id);
      clearInflightTurn(task.id);
    }
  });

  it("follows an explicit verified no-change branch without opening a pull request", async () => {
    const repo = path.join(root, "unchanged");
    const remote = path.join(root, "unchanged-origin.git");
    await mkdir(path.join(repo, ".harness"), { recursive: true });
    await writeFile(path.join(repo, ".harness", "checks.yml"), "checks:\n  - name: Required check\n    command: node --test check.mjs\n");
    await writeFile(path.join(repo, "check.mjs"), 'import assert from "node:assert/strict";\nassert.equal(1 + 1, 2);\n');
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "Harness Test"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "harness@example.test"], { cwd: repo });
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "Seed repository"], { cwd: repo });
    await execFileAsync("git", ["init", "--bare", remote]);
    await execFileAsync("git", ["remote", "add", "origin", remote], { cwd: repo });
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: repo });
    await writeFile(path.join(root, "workflows", "verify-or-fix.yml"), [
      "id: verify-or-fix",
      "name: Verify or fix",
      "initial: fix",
      "defaults: { agents: { author: claude, reviewer: codex } }",
      "steps:",
      "  fix:",
      "    kind: agent_turn",
      "    agent: author",
      "    modifies_repo: true",
      "    approval: required",
      "    next: create_merge_request",
      "    branch: { no_change: done }",
      "  create_merge_request: { kind: create_merge_request, agent: none, approval: none, next: done }",
      "  done: { kind: terminal, agent: none, approval: none }",
      ""
    ].join("\n"));
    resetWorkflowCache(root);
    const task = await createTask(root, {
      title: "Verify arithmetic is already covered", description: "Change only if the existing check fails.",
      source: "manual", workflowId: "verify-or-fix", repoPath: repo, links: [],
      targets: [{ raw: repo, path: repo, kind: "directory" }]
    });
    const runner = new DeterministicAgentRunner("claude");
    runner.setReplies([JSON.stringify({
      outcome: "no_change", reason: "The arithmetic check already passes.",
      evidence: ["check.mjs verifies the required result at the baseline revision."]
    })]);
    expect(await runTaskTurn(root, task.id, { runner, wait: true })).toBeNull();
    await approveTask(root, task.id);
    await runTaskTurn(root, task.id, { runner, wait: true });
    const completed = (await getTask(root, task.id))!;
    expect(completed.resolution).toBe("completed");
    expect(completed.workflowRun?.currentStepId).toBe("done");
    expect(completed.workflowRun?.completedSteps).not.toContain("create_merge_request");
    expect(completed.mergeRequest).toBeUndefined();
    expect(completed.validatedAuthorRevision).toBeUndefined();
    expect(completed.messages.some(({ body }) => body.includes("Required check"))).toBe(true);
  });

  it("rejects a prior push and only accepts a verified new author revision", async () => {
    const repoPath = path.join(root, "project");
    const remote = path.join(root, "origin.git");
    await mkdir(repoPath);
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.name", "Harness Test"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.email", "harness@example.test"], { cwd: repoPath });
    await writeFile(path.join(repoPath, "README.md"), "# Example\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoPath });
    await execFileAsync("git", ["commit", "-m", "Seed repository"], { cwd: repoPath });
    await execFileAsync("git", ["init", "--bare", remote]);
    await execFileAsync("git", ["remote", "add", "origin", remote], { cwd: repoPath });
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: repoPath });
    const project = await onboardProject(root, { repoPath });
    const task = await createTask(root, {
      title: "Handle missing payload", description: "Keep the public API unchanged.",
      source: "manual", workflowId: "bugfix", projectId: project.id, repoPath, links: [],
      targets: [{ raw: repoPath, path: repoPath, kind: "directory" }],
      reviewRecommendation: {
        mode: "final_only", reason: "Known null path.", openDecision: null, uncertainty: null
      }
    });
    await persistPublishBeforeReview(root, task.id);
    await setTaskStageAgentOverride(root, task.id, "fix", "claude");
    await setTaskStageModelPoolOverride(root, task.id, "fix", "claude-default");
    const planner = new DeterministicAgentRunner("codex");
    planner.setReplies([plan("Add a regression and fix the null guard.")]);
    await runTaskTurn(root, task.id, { runner: planner, wait: true });
    const current = (await getTask(root, task.id))!;
    expect(current.workflowRun?.currentStepId).toBe("fix");
    const workflow = await loadWorkflow(root, "bugfix");
    const worktree = await prepareStepWorkspace(current, workflow.steps["fix"]!, { harnessRoot: root });
    await writeFile(path.join(worktree.cwd, "old.txt"), "Old work\n", "utf8");
    await execFileAsync("git", ["add", "old.txt"], { cwd: worktree.cwd });
    await execFileAsync("git", ["commit", "-m", "Prior attempt"], { cwd: worktree.cwd });
    await execFileAsync("git", ["push", "-u", "origin", worktree.branch!], { cwd: worktree.cwd });
    const revision = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktree.cwd })).stdout.trim();
    await updateTask(root, task.id, (value) => ({ ...value, pushedAt: new Date().toISOString() }));

    const runner = new DeterministicAgentRunner("claude");
    const execute = vi.spyOn(runner, "runTurn");
    runner.setReplies(["Done. The previous push is already on origin."]);
    await runTaskTurn(root, task.id, { runner, wait: true, replayExternalSteps: true });

    expect(execute).toHaveBeenCalledOnce();
    expect((await getTask(root, task.id))?.workflowRun?.currentStepId).toBe("fix");
    const authorRun = (await listAllRuns(root)).find(({ stepId }) => stepId === "fix");
    expect(authorRun?.authorBaseline).toMatchObject({ branch: worktree.branch, revision });
    expect(authorRun?.authorResult).toBeUndefined();

    const author: AgentRunner = {
      agent: "claude",
      abort() {},
      async runTurn(input) {
        const cwd = input.cwd;
        await writeFile(path.join(cwd, "fix.txt"), "Handle the missing payload.\n", "utf8");
        await execFileAsync("git", ["add", "fix.txt"], { cwd });
        await execFileAsync("git", ["commit", "-m", "Handle missing payload"], { cwd });
        await execFileAsync("git", ["push", "origin", worktree.branch!], { cwd });
        return { command: "synthetic author", exitCode: 0, rawLog: "", reply: "This revision contains the new fix." };
      }
    };
    await runTaskTurn(root, task.id, { runner: author, wait: true, replayExternalSteps: true });
    const verified = (await getTask(root, task.id))!;
    const pushedRevision = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktree.cwd })).stdout.trim();
    expect(pushedRevision).not.toBe(revision);
    expect(verified.validatedAuthorRevision).toMatchObject({ branch: worktree.branch, revision: pushedRevision });
    expect(verified.workflowRun?.currentStepId).toBe("review");
    expect(verified.mergeRequest?.number).toBe(1);
  });

});
