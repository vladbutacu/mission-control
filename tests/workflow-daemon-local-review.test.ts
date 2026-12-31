import { reconcileInterruptedTasks } from "../src/core/bootstrap/reconciliation.ts";
import { createRun, listAllRuns } from "../src/core/tasks/runs.ts";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import * as pressure from "../src/core/review/resource-pressure.ts";
import { workspaceCheckpoint } from "../src/daemon/retry-edits.ts";
import * as forge from "../src/core/merge-request/index.ts";
import { writeQualityGate, type QualityGateCheck } from "../src/core/projects/quality-gate.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { getCurrentStep, advanceWorkflowStep } from "../src/core/workflows/run.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { processNextApprovedTask, resumeTask, runTaskTurn } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot, execFileAsync } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

let root: string;
beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
afterEach(async () => { await rmRoot(root); });

it.each(["code-feature", "bugfix", "frontend-ui-change", "infrastructure-change", "technical-debt"])(
  "orders local review before publication for new %s runs and retains the previous ordering for existing runs",
  async workflowId => {
    const task = await createTask(root, { title: "Test", description: "Test", source: "manual", workflowId });
    expect(task.workflowRun?.workflowId).toBe(workflowId + (workflowId === "code-feature" ? "-v3" : "-v2"));
    const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
    const implement = workflow.planReview!.implementationStepId;
    expect(workflow.steps[implement]?.next).toBe("resolve_conflicts");
    expect(workflow.steps["review"]?.branch?.["approved"]).toBe("create_merge_request");
    const run = { ...task.workflowRun!, currentStepId: implement };
    const resolved = advanceWorkflowStep(workflow, run).run;
    expect(getCurrentStep(workflow, resolved).kind).toBe("resolve_conflicts");
    const reviewing = advanceWorkflowStep(workflow, resolved).run;
    expect(getCurrentStep(workflow, reviewing).kind).toBe("review");
    expect(getCurrentStep(workflow, advanceWorkflowStep(workflow, reviewing, "approved").run).kind)
      .toBe("create_merge_request");
    const legacy = await loadWorkflow(root, workflowId);
    const previous = { ...run, workflowId };
    expect(getCurrentStep(legacy, advanceWorkflowStep(legacy, previous).run).kind)
      .toBe("create_merge_request");
  }
);

async function fixture(checkSource?: string) {
  const repo = path.join(root, "fixture");
  const origin = path.join(root, "origin.git");
  await mkdir(repo);
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
  await git("init", "--bare", origin);
  await git("init", "-b", "main");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await git("config", "--local", "missioncontrol.signoff", "true");
  await writeFile(path.join(repo, "index.js"), "export const test = false;\n");
  await writeFile(path.join(repo, "package.json"), '{"scripts":{"test":"node --check index.js"}}\n');
  if (checkSource) {
    await writeFile(path.join(repo, "check.cjs"), checkSource);
  }
  await git("add", ".");
  await git("commit", "-m", "Seed fixture");
  await git("remote", "add", "origin", origin);
  await git("push", "origin", "main");
  const project = checkSource ? await onboardProject(root, { repoPath: repo }) : undefined;
  const task = await createTask(root, {
    title: "Change the fixture", description: "Update index.js.", workflowId: "code-feature", source: "manual",
    ...(project ? { projectId: project.id } : {}),
    targets: [{ raw: repo, kind: "directory", path: repo }]
  });
  const timestamp = new Date().toISOString();
  await updateTask(root, task.id, current => ({
    ...current,
    approvedAt: timestamp,
    workflowRun: {
      ...current.workflowRun!, currentStepId: "implement", completedSteps: ["plan", "plan_review", "approve_plan"],
      planArtifacts: [{ version: 1, stepId: "plan", runId: "fixture-plan", content: "Update index.js.",
        createdAt: timestamp, references: [] }],
      planReviews: [{ version: 1, verdict: "approved", findings: "Fixture plan reviewed.", runId: "fixture-plan-review" }],
      planDecision: { version: 1, policyRevision: current.workflowRun!.reviewPolicy!.revision,
        status: "approved", reason: "Approved fixture plan.", openDecision: null, createdAt: timestamp },
      stepApprovals: { implement: { stepId: "implement", status: "approved", approvedAt: timestamp } }
    }
  }));
  const base = (await git("rev-parse", "HEAD")).stdout.trim();
  return { task, git, repo, origin, base };
}

it.each(["unchanged", "corrected", "gate changed", "timeout"])("rechecks a submission after a host failure (%s)", async scenario => {
  const { task } = await fixture(
    'if (!require("node:fs").readFileSync("index.js", "utf8").includes("test = true")) ' +
      'throw new Error("Fixture check failed");\n'
  );
  const check: QualityGateCheck = {
    name: "test", category: "test", command: "node check.cjs", required: true, evidence: ["check.cjs"]
  };
  await writeQualityGate(root, task.projectId!, { status: "ready", checks: [check] });
  const runner = new DeterministicAgentRunner("codex");
  if (scenario === "timeout") {
    vi.spyOn(pressure, "isResourcePressure").mockReturnValue(true);
    const project = await import("../src/core/projects/project-checks.ts");
    vi.spyOn(project, "runProjectChecks").mockResolvedValueOnce({
      outcome: "failed", pass: false, skipped: false, source: "checks.yml", maxRounds: 3,
      results: [{ name: "test", command: "node check.cjs", status: "failed", exitCode: 124, timedOut: true, output: "" }]
    });
  }
  const author = vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
    const source = scenario === "timeout" || scenario === "corrected" && author.mock.calls.length > 1
      ? "export const test = true;\n" : "export const test = null;\n";
    await writeFile(path.join(cwd, "index.js"), source);
    return {
      reply: '{"outcome":"submit","files":["index.js"],"content":"Updated the fixture."}',
      exitCode: 0, command: "fixture", rawLog: ""
    };
  });
  const options = { runner, installedToolIds: new Set(["codex"] as const), wait: true };
  await runTaskTurn(root, task.id, options);
  const retry = (await getTask(root, task.id))!;
  expect(retry.activeSteeringAttempt?.phase, retry.blockedReason).toBe("followup");
  if (scenario === "timeout") {
    expect(retry.activeSteeringAttempt?.pressureRetryPending).toBe(true);
    await processNextApprovedTask(root, options);
    expect(author).toHaveBeenCalledTimes(1);
    vi.mocked(pressure.isResourcePressure).mockReturnValue(false);
  } else expect(retry.activeSteeringAttempt?.repairReason).toContain("Fixture check failed");
  if (scenario === "gate changed") {
    await writeQualityGate(root, task.projectId!, {
      status: "ready",
      checks: [check, { ...check, name: "Check syntax", command: "node --check index.js" }]
    });
  }
  await processNextApprovedTask(root, options);
  const result = (await getTask(root, task.id))!;
  expect(author).toHaveBeenCalledTimes(2);
  if (scenario === "corrected" || scenario === "timeout") {
    expect(result.workflowRun?.currentStepId).toBe("resolve_conflicts");
    expect(result.validatedAuthorRevision?.checks).toContain("Mechanical checks passed");
    return;
  }
  expect(result.workflowRun?.currentStepId).toBe("implement");
  expect(result.validatedAuthorRevision).toBeUndefined();
  if (scenario === "gate changed") {
    expect(result.activeSteeringAttempt?.phase).toBe("followup");
    expect(result.activeSteeringAttempt?.repairReason).toContain("Mechanical checks failed (1 of 2)");
    return;
  }
  expect(result.activeSteeringAttempt?.phase).toBe("finished");
  expect(result.blockedReason).toContain("Mechanical checks failed");
  expect(result.blockedReason).toContain("Fixture check failed");
  expect(await processNextApprovedTask(root, options)).toBeNull();
  expect(author).toHaveBeenCalledTimes(2);
});

it.each(["approve", "request_changes", "incomplete", "paused", "rework", "base_changed", "conflict", "push_failed", "pr_failed", "base_changed_after_push", "base_changed_during_push"] as const)(
  "enforces local review before publication in the %s scenario",
  async scenario => {
    const { task, git, repo, origin, base } = await fixture();
    const createPr = vi.spyOn(forge, "createMergeRequestForRepo").mockResolvedValue({
      provider: "github", number: 12, url: "https://example.invalid/pr/12", created: true
    });
    vi.spyOn(forge, "markMergeRequestReadyForRepo").mockRejectedValue(new Error("Fixture forge unavailable"));
    const runner = new DeterministicAgentRunner("codex");
    const author = vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
      await writeFile(path.join(cwd, "index.js"), "export const test = " + author.mock.calls.length + ";\n");
      return {
        reply: '{"outcome":"submit","files":["index.js"],"content":"Updated the fixture."}',
        exitCode: 0, command: "fixture", rawLog: ""
      };
    });
    const reviewerRunner = new DeterministicAgentRunner("claude");
    const approve = '{"decision":"approve","summary":"Approved.","comments":[]}';
    const reject = '{"decision":"request_changes","summary":"Needs work.","comments":["Keep the default."]}';
    const incomplete = '{"decision":"incomplete","summary":"Incomplete.","coverage_gaps":["Could not inspect the caller."]}';
    reviewerRunner.setReplies([
      scenario === "request_changes" || scenario === "rework" ? reject : scenario === "incomplete" ? incomplete : approve, approve
    ]);
    const review = vi.spyOn(reviewerRunner, "runTurn");
    if (scenario === "paused") review.mockResolvedValueOnce({
      reply: "", exitCode: 1, command: "fixture", rawLog: "", blockedReason: "Stopped by operator"
    });
    const options = { runner, reviewerRunner, installedToolIds: new Set(["codex", "claude"] as const), wait: true };
    if (scenario === "request_changes") await updateTask(root, task.id, current => ({
      ...current,
      reviewRemediation: { authorStepId: "implement", reviewStepId: "review", findings: "Check the caller.", automaticReworks: 2 }
    }));
    await runTaskTurn(root, task.id, options);
    const checked = (await getTask(root, task.id))!;
    expect(checked.validatedAuthorRevision, checked.blockedReason).toBeDefined();
    const candidate = checked.validatedAuthorRevision!.revision;
    expect(candidate).not.toBe(base);
    const remoteTip = async () => (await git("--git-dir", origin, "for-each-ref", "--format=%(objectname)",
      "refs/heads/" + checked.branch)).stdout.trim();
    expect(await remoteTip()).toBe("");
    expect((await git("show", "-s", "--format=%B", candidate)).stdout).toContain("Signed-off-by: Fixture");
    expect(createPr).not.toHaveBeenCalled();

    await runTaskTurn(root, task.id, options);
    let reviewed = (await getTask(root, task.id))!;
    expect(review).toHaveBeenCalledTimes(1);
    const authorRequest = author.mock.calls[0]![0];
    const reviewRequest = review.mock.calls[0]![0];
    expect(reviewRequest).toMatchObject({ cwd: authorRequest.cwd, mode: "plan" });
    expect(reviewRequest.sessionId).toBeUndefined();
    expect(reviewRequest.prompt).toContain(base);
    expect(reviewRequest.prompt).toContain("Decide whether this revision is ready for publication");
    expect(reviewRequest.prompt).toContain("Missing required local evidence");
    expect(reviewRequest.prompt).toContain("Report checks that require a published PR and later manual checks in the prose after the JSON");
    expect(reviewRequest.prompt).toContain("A read-only reviewer need not repeat documented checks");
    await expect(readFile(path.join(reviewRequest.cwd, "index.js"), "utf8"))
      .resolves.toBe("export const test = " + author.mock.calls.length + ";\n");
    expect(await remoteTip()).toBe("");
    expect(createPr).not.toHaveBeenCalled();
    expect(authorRequest.prompt).toContain("Leave independent review to the Local review step, which runs in this same worktree.");
    if (scenario === "request_changes" || scenario === "incomplete" || scenario === "paused") {
      expect(reviewed.blockedReason).toBeTruthy();
      expect(reviewed.workflowRun?.currentStepId).toBe("review");
      expect(await runTaskTurn(root, task.id, options)).toBeNull();
      expect(await remoteTip()).toBe("");
      return;
    }
    if (scenario === "rework") {
      expect(author).toHaveBeenCalledTimes(2);
      const reworkPrompt = author.mock.calls[1]![0].prompt;
      expect(reworkPrompt).toContain("## Task description");
      expect(reworkPrompt).toContain("## Saved plan from plan, version 1\n\nUpdate index.js.");
      expect(reworkPrompt).toContain("## Task description\n\nUpdate index.js.");
      expect(reworkPrompt).toContain("## Workspace (git worktree)");
      expect(reworkPrompt).toContain("When a required skill is shown below, Mission Control has already resolved and loaded it");
      expect(reworkPrompt).toContain("Do not search for or install it separately");
      expect(reworkPrompt.match(/## Required skill: pr-driven-execution/g)).toHaveLength(1);
      expect(reworkPrompt.match(/## Outstanding review findings/g)).toHaveLength(1);
      expect(reviewed.workflowRun?.currentStepId).toBe("resolve_conflicts");
      await runTaskTurn(root, task.id, options);
      reviewed = (await getTask(root, task.id))!;
      expect(review).toHaveBeenCalledTimes(2);
      expect(await remoteTip()).toBe("");
    }

    expect(reviewed.automatedReviewRevision).toMatchObject({
      revision: reviewed.validatedAuthorRevision!.revision, decision: "approved"
    });
    expect(reviewed.workflowRun?.currentStepId).toBe("create_merge_request");

    if (scenario === "base_changed" || scenario === "conflict") {
      const file = scenario === "conflict" ? "index.js" : "base.txt";
      await writeFile(path.join(repo, file), scenario === "conflict" ? "export const test = 0;\n" : "Base advanced.\n");
      await git("add", file);
      await git("commit", "-m", "Advance the base");
      await git("push", "origin", "main");
      await runTaskTurn(root, task.id, options);
      const rewound = await getTask(root, task.id);
      expect(["resolve_conflicts", "create_merge_request"], rewound?.blockedReason).toContain(rewound?.workflowRun?.currentStepId);
      expect(rewound?.automatedReviewRevision?.revision).not.toBe(candidate);
      expect(await remoteTip()).toBe("");
      expect(createPr).not.toHaveBeenCalled();
      if (rewound?.workflowRun?.currentStepId === "resolve_conflicts") await runTaskTurn(root, task.id, options);
      if (scenario === "conflict") {
        expect(author).toHaveBeenCalledTimes(2);
        const fixed = await getTask(root, task.id);
        expect(["resolve_conflicts", "create_merge_request"], fixed?.blockedReason).toContain(fixed?.workflowRun?.currentStepId);
        expect(await remoteTip()).toBe("");
        if (fixed?.workflowRun?.currentStepId === "resolve_conflicts") await runTaskTurn(root, task.id, options);
      }
      reviewed = (await getTask(root, task.id))!;
      expect(review).toHaveBeenCalledTimes(2);
      expect(reviewed.automatedReviewRevision?.revision).not.toBe(candidate);
      expect(reviewed.automatedReviewRevision?.baseRevision).toBe((await git("rev-parse", "HEAD")).stdout.trim());
      expect(await remoteTip()).toBe("");
    }

    let approvedRevision = reviewed.automatedReviewRevision!.revision;
    const rejectPush = path.join(origin, "hooks", "pre-receive");
    if (scenario === "push_failed") await writeFile(rejectPush, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const prFailed = scenario === "pr_failed" || scenario === "base_changed_after_push";
    if (prFailed) createPr.mockRejectedValueOnce(new Error("Fixture create failed"));
    if (scenario === "base_changed_during_push") {
      await writeFile(path.join(repo, "late-base.txt"), "Base advanced during publication.\n");
      await git("add", "late-base.txt");
      await git("commit", "-m", "Prepare a concurrent base update");
      const baseTip = (await git("rev-parse", "HEAD")).stdout.trim();
      await git("push", "origin", baseTip + ":refs/heads/next-base");
      await writeFile(path.join(origin, "hooks", "post-receive"),
        "#!/bin/sh\nread previous next ref\ncase \"$ref\" in refs/heads/harness/*) git update-ref refs/heads/main " +
        baseTip + ";; esac\n", { mode: 0o755 });
    }
    await runTaskTurn(root, task.id, options);
    if (scenario === "base_changed_during_push") {
      expect(createPr).not.toHaveBeenCalled();
      expect(await remoteTip()).toBe(approvedRevision);
      const renewed = (await getTask(root, task.id))!;
      expect(renewed.automatedReviewRevision?.revision).not.toBe(approvedRevision);
      approvedRevision = renewed.automatedReviewRevision!.revision;
      expect(review).toHaveBeenCalledTimes(2);
      await runTaskTurn(root, task.id, options);
    }
    if (scenario === "push_failed" || prFailed) {
      const failed = await getTask(root, task.id);
      expect(failed?.blockedReason).toBeTruthy();
      expect(failed?.workflowRun?.currentStepId).toBe("create_merge_request");
      expect(await remoteTip()).toBe(prFailed ? approvedRevision : "");
      if (scenario === "push_failed") await rm(rejectPush);
      if (scenario === "base_changed_after_push") {
        await writeFile(path.join(repo, "late-base.txt"), "Base advanced after the first push.\n");
        await git("add", "late-base.txt");
        await git("commit", "-m", "Advance the base after push");
        await git("push", "origin", "main");
      }
      await resumeTask(root, task.id, options);
      if (scenario === "base_changed_after_push") {
        expect(createPr).toHaveBeenCalledOnce();
        expect(await remoteTip()).toBe(approvedRevision);
        const renewed = (await getTask(root, task.id))!;
        expect(renewed.automatedReviewRevision?.revision).not.toBe(approvedRevision);
        approvedRevision = renewed.automatedReviewRevision!.revision;
        expect(review).toHaveBeenCalledTimes(2);
        await runTaskTurn(root, task.id, options);
      } else {
        expect(review).toHaveBeenCalledTimes(1);
      }
    }
    expect(await remoteTip()).toBe(approvedRevision);
    expect(createPr, (await getTask(root, task.id))?.blockedReason).toHaveBeenCalledTimes(prFailed ? 2 : 1);
    expect(await getTask(root, task.id)).toMatchObject({
      mergeRequest: { number: 12 }, workflowRun: { currentStepId: "handoff" }
    });
  }, 45_000
);

it.each(["submit", "repeat", "cycle", "same report", "mode change", "external edit"])("resumes verified progress until %s", async end => {
  const { task } = await fixture();
  const runner = new DeterministicAgentRunner("codex");
  let turn = 0;
  vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
    turn++;
    const value = turn === 5 && end !== "same report" ? (end === "cycle" ? 2 : 4) : turn;
    await writeFile(path.join(cwd, "index.js"), "export const test = " + value + ";\n");
    const reply = turn === 5 && end === "submit"
      ? '{"outcome":"submit","files":["index.js"],"content":"Finished."}'
      : JSON.stringify({ outcome: "continue", text: "Implemented " + ["export", "validation", "handling", "fallback", end === "same report" ? "export" : "tests"][turn - 1] });
    return { exitCode: 0, reply, command: "fixture", rawLog: "" };
  });
  const options = { runner, installedToolIds: new Set(["codex"] as const), wait: true };
  await runTaskTurn(root, task.id, options);
  for (let i = 1; i <= 4; i++) {
    const next = (await getTask(root, task.id))!;
    expect(next.activeSteeringAttempt?.phase, next.blockedReason).toBe("followup");
    expect(next.workflowRun?.currentStepId).toBe("implement");
    expect(next.pushedAt).toBeUndefined();
    if (i === 4 && end === "mode change") await chmod(path.join(next.workspacePath!, "index.js"), 0o755);
    if (i === 4 && end === "external edit") await writeFile(path.join(next.workspacePath!, "index.js"), "operator edit");
    await processNextApprovedTask(root, options);
  }
  const last = (await getTask(root, task.id))!;
  expect(turn).toBe(end === "external edit" || end === "mode change" ? 4 : 5);
  if (end === "submit") expect(last.validatedAuthorRevision, last.blockedReason).toBeDefined();
  else {
    expect(last.blockedReason).toMatch(/progress|workspace changed/i);
    expect(last.activeSteeringAttempt?.phase).toBe("finished");
  }
});

it.each(["intact", "modified", "already interrupted", "dispatch started"])("rechecks a checkpoint after restart before the provider starts (%s)", async state => {
  const { task } = await fixture();
  const runner = new DeterministicAgentRunner("codex");
  const author = vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
    await writeFile(path.join(cwd, "index.js"), "export const test = true;\n");
    return { exitCode: 0, reply: '{"outcome":"continue","text":"Added the export. Next verify callers."}', command: "fixture", rawLog: "" };
  });
  const options = { runner, installedToolIds: new Set(["codex"] as const), wait: true };
  await runTaskTurn(root, task.id, options);
  const queued = (await getTask(root, task.id))!;
  const prior = (await listAllRuns(root)).find(run => run.id === queued.runId)!;
  const orphan = await createRun(root, { taskId: task.id, taskTitle: task.title, agent: "codex", stepId: "implement",
    status: state === "already interrupted" ? "interrupted" : "running", startedAt: new Date().toISOString(),
    ...(state === "already interrupted" ? {} : { checkpointPending: state !== "dispatch started" }),
    artifacts: [], authorBaseline: prior.authorBaseline! });
  const { checkpoint: _key, ...attempt } = queued.activeSteeringAttempt!;
  await updateTask(root, task.id, current => ({ ...current, runId: orphan.id,
    ...(state === "already interrupted" ? { interruptedAt: new Date().toISOString(),
      blockedReason: "The previous attempt's effects could not be reconciled automatically." } : {}),
    activeSteeringAttempt: { ...attempt, runId: orphan.id, phase: state === "already interrupted" ? "finished" : "open" } }));
  if (state === "modified") await writeFile(path.join(queued.workspacePath!, "index.js"), "external edit");
  await reconcileInterruptedTasks(root);
  const recovered = (await getTask(root, task.id))!;
  if (state === "already interrupted") {
    expect(recovered.activeSteeringAttempt?.phase).toBe("finished");
    await resumeTask(root, task.id, options);
    expect(author.mock.calls[1]?.[0].prompt).toContain("Next verify callers.");
    return;
  }
  const recoverable = state === "intact";
  expect(recovered.activeSteeringAttempt?.phase).toBe(recoverable ? "followup" : "finished");
  if (!recoverable) {
    expect(recovered.blockedReason).toBeTruthy();
    return;
  }
  expect(recovered.activeSteeringAttempt?.checkpoint).toBe(queued.activeSteeringAttempt?.checkpoint);
  await processNextApprovedTask(root, options);
  expect(author.mock.calls[1]?.[0].prompt).toContain("Next verify callers.");
});

it.each(["recovered", "ordinary failure", "mixed failure", "changed checkpoint", "still pressured", "missing verification", "false claim", "omitted failure", "no evidence", "edited after verification", "repeated timeout", "blocked", "changed policy", "provider blocked"])(
  "handles a reported verification timeout in a real author attempt (%s)", async scenario => {
    const { task } = await fixture();
    const host = vi.spyOn(pressure, "isResourcePressure").mockReturnValue(scenario !== "ordinary failure");
    const runner = new DeterministicAgentRunner("codex");
    const failed = JSON.stringify({ type: "item.completed", item: {
      type: "command_execution", command: "typecheck", status: "failed", exit_code: 1, aggregated_output: "Type error"
    } });
    const timeoutLog = (scenario === "omitted failure" ? failed + "\n" : "") + JSON.stringify({ type: "item.completed", item: {
      type: "command_execution", command: "integration", status: "failed", exit_code: 1,
      aggregated_output: "TestTimeoutError: Test timed out in 30000ms."
    } });
    let turn = 0;
    vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
      turn++;
      if (turn === 1) {
        await writeFile(path.join(cwd, "index.js"), "export const test = true;\n");
        return { exitCode: 0, command: "fixture", rawLog: scenario === "no evidence" ? "" : timeoutLog,
          ...(scenario === "provider blocked" ? { blockedReason: "Provider permission required" } : {}), reply: JSON.stringify({
          outcome: "verification_deferred", checks: [
            { name: "integration", status: "timed_out" },
            ...(scenario === "mixed failure" ? [{ name: "types", status: "failed" }] : [])
          ]
        }) };
      }
      if (scenario === "repeated timeout") {
        host.mockReturnValue(true);
        return { exitCode: 0, command: "fixture", rawLog: timeoutLog,
        reply: '{"outcome":"verification_deferred","checks":[{"name":"integration","status":"timed_out"}]}' };
      }
      if (scenario === "edited after verification") await writeFile(path.join(cwd, "index.js"), "export const test = 42;\n");
      return { exitCode: 0, command: "fixture", rawLog: JSON.stringify({
        type: "item.completed", item: { type: "command_execution", command: "/bin/zsh -lc 'integration'",
          status: "completed", exit_code: scenario === "false claim" ? 1 : 0 }
      }), reply: JSON.stringify({
        outcome: "submit", files: ["index.js"], content: "Verified.",
        ...(scenario === "missing verification" ? {} : { verifiedChecks: ["integration"] })
      }) };
    });
    const options = { runner, installedToolIds: new Set(["codex"] as const), wait: true };
    await runTaskTurn(root, task.id, options);
    const queued = (await getTask(root, task.id))!;
    if (scenario === "omitted failure" || scenario === "no evidence" || scenario === "ordinary failure" || scenario === "mixed failure" || scenario === "provider blocked") {
      expect(queued.activeSteeringAttempt?.pressureRetryPending).toBeUndefined();
      if (scenario === "provider blocked") expect(queued.blockedReason).toBe("Provider permission required");
      return;
    }
    expect(queued.activeSteeringAttempt?.pressureRetryPending, queued.blockedReason).toBe(true);
    if (scenario === "changed policy") {
      const changed = await updateTask(root, task.id, current => ({
        ...current, workflowRun: { ...current.workflowRun!, reviewPolicy: {
          ...current.workflowRun!.reviewPolicy!, revision: current.workflowRun!.reviewPolicy!.revision + 1
        } }
      }));
      expect(await workspaceCheckpoint(root, changed, "followup")).not.toBe(queued.activeSteeringAttempt?.checkpoint);
    }
    if (scenario === "blocked") await updateTask(root, task.id, current => ({ ...current, blockedReason: "Operator decision required" }));
    if (scenario === "changed checkpoint") await writeFile(path.join(queued.workspacePath!, "index.js"), "operator edit");
    if (scenario !== "still pressured") host.mockReturnValue(false);
    if (scenario === "still pressured") expect(await runTaskTurn(root, task.id, options)).toBeNull();
    const dispatch = await processNextApprovedTask(root, options);
    const result = (await getTask(root, task.id))!;
    if (scenario === "still pressured" || scenario === "blocked") expect(dispatch).toBeNull();
    if (scenario === "blocked") expect(result.blockedReason).toBe("Operator decision required");
    if (scenario === "recovered") {
      expect(turn).toBe(2);
      expect(result.validatedAuthorRevision, result.blockedReason).toBeDefined();
    } else {
      expect(turn).toBe(scenario === "edited after verification" || scenario === "missing verification" || scenario === "false claim" || scenario === "repeated timeout" ? 2 : 1);
      if (scenario === "repeated timeout") expect(result.activeSteeringAttempt?.pressureRetryPending).toBeUndefined();
      if (scenario === "edited after verification" || scenario === "missing verification" || scenario === "false claim") expect(result.validatedAuthorRevision).toBeUndefined();
      if (scenario === "changed checkpoint") expect(result.blockedReason).toMatch(/workspace changed/i);
      if (scenario === "changed policy") expect(result.validatedAuthorRevision).toBeUndefined();
    }
  }, 45_000
);

it("continues verified review rework beyond two passes until approval", async () => {
  const { task } = await fixture();
  const runner = new DeterministicAgentRunner("codex");
  const author = vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
    await writeFile(path.join(cwd, "index.js"), "export const test = " + author.mock.calls.length + ";\n");
    return {
      reply: '{"outcome":"submit","files":["index.js"],"content":"Updated the fixture."}',
      exitCode: 0, command: "fixture", rawLog: ""
    };
  });
  const reviewerRunner = new DeterministicAgentRunner("claude");
  const review = vi.spyOn(reviewerRunner, "runTurn");
  reviewerRunner.setReplies([
    ...["Caller default", "Empty input", "Error handling", "Cleanup"].map(title => JSON.stringify({
      decision: "request_changes", summary: title, comments: [title]
    })),
    '{"decision":"approve","summary":"Approved.","comments":[]}'
  ]);
  const options = { runner, reviewerRunner, installedToolIds: new Set(["codex", "claude"] as const), wait: true };
  for (let turn = 0; turn < 12 && review.mock.calls.length < 5; turn++) {
    await runTaskTurn(root, task.id, options);
    const current = (await getTask(root, task.id))!;
    expect(current.blockedReason).toBeUndefined();
  }
  expect(review).toHaveBeenCalledTimes(5);
  expect(author).toHaveBeenCalledTimes(5);
  expect((await getTask(root, task.id))?.automatedReviewRevision?.decision).toBe("approved");
}, 60_000);
