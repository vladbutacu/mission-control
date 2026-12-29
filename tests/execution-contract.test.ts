import { describe, expect, it } from "vitest";
import { checkContractPaths, parseExecutionContract } from "../src/core/workflows/execution-contract.ts";

const contract = {
  version: 1 as const,
  criteria: [{ id: "C1", description: "Handle invalid input" }],
  allowedPaths: ["src/**"],
  protectedPaths: ["src/secrets/**"],
  verification: ["npm test"],
  exceptions: []
};

describe("execution contract", () => {
  it("blocks protected paths even within an allowed directory and reports both rename sides", () => {
    expect(checkContractPaths(contract, ["src/old.ts", "src/secrets/new.ts", "README.md"]))
      .toEqual(["src/secrets/new.ts", "README.md"]);
  });
  it("rejects duplicate criterion IDs and unsafe paths", () => {
    expect(() => parseExecutionContract({ ...contract, criteria: [...contract.criteria, ...contract.criteria] })).toThrow();
    expect(() => parseExecutionContract({ ...contract, allowedPaths: ["../outside"] })).toThrow();
    expect(parseExecutionContract(contract)).toEqual(contract);
  });
});

import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { approvedContract, assertContractChecks, assertContractPaths } from "../src/daemon/execution-contract.ts";
import { contractKey } from "../src/core/workflows/review-policy.ts";
import type { HarnessTask } from "../src/core/types.ts";
import type { CheckSummary } from "../src/core/review/checks.ts";

function approvedTask() {
  return { workflowRun: {
    executionContract: contract, executionContractBaseRevision: "HEAD",
    reviewPolicy: { revision: 1, planningStepId: "plan" }, planArtifacts: [{ version: 2, stepId: "plan" }],
    planDecision: { version: 2, policyRevision: 1, status: "approved", contractKey: contractKey(contract) }
  } } as unknown as HarnessTask;
}

describe("approved contract enforcement", () => {
  it("accepts legacy state and rejects stale or modified approvals", () => {
    expect(approvedContract({} as HarnessTask)).toBeUndefined();
    const task = approvedTask();
    expect(approvedContract(task)).toEqual(contract);
    task.workflowRun!.executionContract = { ...contract, allowedPaths: ["**"] };
    expect(() => approvedContract(task)).toThrow("renewed plan approval");
    const stale = approvedTask();
    stale.workflowRun!.planDecision!.version = 1;
    expect(() => approvedContract(stale)).toThrow("renewed plan approval");
  });

  it("requires the exact configured verification command to pass", () => {
    const checks = { results: [{ command: "npm test", status: "skipped" }] } as CheckSummary;
    expect(() => assertContractChecks(approvedTask(), checks)).toThrow("npm test");
    checks.results[0]!.status = "passed";
    expect(() => assertContractChecks(approvedTask(), checks)).not.toThrow();
  });

  it("detects renamed, deleted and untracked paths against the original base", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "contract-git-"));
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
    try {
      await git("init");
      await git("config", "user.email", "test@example.invalid");
      await git("config", "user.name", "Test");
      await mkdir(path.join(cwd, "src/secrets"), { recursive: true });
      await writeFile(path.join(cwd, "src/secrets/old"), "old");
      await git("add", ".");
      await git("commit", "-m", "base");
      const base = (await git("rev-parse", "HEAD")).stdout.trim();
      await git("switch", "-c", "task");
      const task = approvedTask();
      task.workflowRun!.executionContractBaseRevision = base;
      await rename(path.join(cwd, "src/secrets/old"), path.join(cwd, "src/new"));
      await writeFile(path.join(cwd, "outside"), "new");
      await expect(assertContractPaths(task, cwd, base)).rejects.toThrow("src/secrets/old");
      await git("add", "-A");
      await git("commit", "-m", "rename");
      await expect(assertContractPaths(task, cwd, "HEAD")).rejects.toThrow("outside");
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

import { createTask, getTask, approvePlanForImplementation } from "../src/core/tasks/tasks.ts";
import { processNextApprovedTask } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

it("persists an operator contract only on the exact pending plan", async () => {
  const root = await createWorkflowDaemonRoot();
  try {
    const task = await createTask(root, { source: "manual", title: "Test", description: "Test contract", workflowId: "code-feature" });
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(["<proposed_plan>Check the input.</proposed_plan>"]);
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies([JSON.stringify({ decision: "approve", summary: "Ready", comments: [] })]);
    const options = { runner, reviewerRunner, wait: true };
    await processNextApprovedTask(root, options);
    await processNextApprovedTask(root, options);
    const version = (await getTask(root, task.id))?.workflowRun?.planDecision?.version;
    expect(version).toBe(1);
    await expect(approvePlanForImplementation(root, task.id, 0, "operator", contract)).rejects.toThrow();
    await expect(approvePlanForImplementation(root, task.id, version, "agent", contract)).rejects.toThrow("operator");
    const approved = await approvePlanForImplementation(root, task.id, version, "operator", contract);
    expect(approved.workflowRun?.executionContract).toEqual(contract);
    expect(approved.workflowRun?.planDecision?.contractKey).toBe(contractKey(contract));
  } finally { await rmRoot(root); }
});

import { updateTask } from "../src/core/tasks/tasks.ts";
import { updateTaskFields } from "../src/core/tasks/tasks.ts";
import { runTaskTurn } from "../src/daemon/processor.ts";

it("blocks an author submission outside the approved paths before publication", async () => {
  const root = await createWorkflowDaemonRoot();
  const repo = path.join(root, "fixture");
  const origin = path.join(root, "origin.git");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo });
  try {
    await mkdir(repo);
    await git("init", "--bare", origin);
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await mkdir(path.join(repo, "src"));
    await writeFile(path.join(repo, "src/index.js"), "export const value = 0;\n");
    await writeFile(path.join(repo, "package.json"), '{"scripts":{"test":"node --check src/index.js"}}');
    await git("add", ".");
    await git("commit", "-m", "base");
    await git("remote", "add", "origin", origin);
    await git("push", "origin", "main");
    const task = await createTask(root, {
      source: "manual", title: "Test", description: "Test contract", workflowId: "code-feature",
      targets: [{ raw: repo, kind: "directory", path: repo }]
    });
    const timestamp = new Date().toISOString();
    await updateTask(root, task.id, current => ({
      ...current, approvedAt: timestamp,
      workflowRun: {
        ...current.workflowRun!, currentStepId: "implement", completedSteps: ["plan", "plan_review", "approve_plan"],
        executionContract: contract,
        planArtifacts: [{ version: 1, stepId: "plan", runId: "plan", content: "Change source", createdAt: timestamp, references: [] }],
        planReviews: [{ version: 1, verdict: "approved", findings: "Ready", runId: "review" }],
        planDecision: { version: 1, policyRevision: current.workflowRun!.reviewPolicy!.revision,
          contractKey: contractKey(contract), status: "approved", reason: "Approved", openDecision: null, createdAt: timestamp }
      }
    }));
    const runner = new DeterministicAgentRunner("codex");
    vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
      await writeFile(path.join(cwd, "src/index.js"), "export const value = 1;\n");
      await writeFile(path.join(cwd, "outside.txt"), "outside");
      return { reply: '{"outcome":"submit","files":["src/index.js","outside.txt"],"content":"Changed files"}',
        exitCode: 0, command: "fixture", rawLog: "" };
    });
    await runTaskTurn(root, task.id, { runner, installedToolIds: new Set(["codex"]), wait: true });
    const after = (await getTask(root, task.id))!;
    expect(after.workflowRun?.currentStepId).toBe("implement");
    expect(after.validatedAuthorRevision).toBeUndefined();
    expect(JSON.stringify(after)).toContain("outside the approved execution contract");
    expect((await git("ls-remote", "--heads", "origin")).stdout).not.toContain("harness/");
  } finally { await rmRoot(root); }
});

it("excludes upstream changes after a clean base merge while retaining task changes", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "contract-merge-"));
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
  try {
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await writeFile(path.join(cwd, "base"), "base");
    await git("add", ".");
    await git("commit", "-m", "base");
    const base = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("switch", "-c", "task");
    await mkdir(path.join(cwd, "src"));
    await writeFile(path.join(cwd, "src/task"), "task");
    await git("add", ".");
    await git("commit", "-m", "task");
    await git("switch", "main");
    await writeFile(path.join(cwd, "upstream"), "upstream");
    await git("add", ".");
    await git("commit", "-m", "upstream");
    await git("switch", "task");
    await git("merge", "--no-edit", "main");
    const task = approvedTask();
    task.workflowRun!.executionContractBaseRevision = base;
    await expect(assertContractPaths(task, cwd, base)).resolves.toBeUndefined();
    await writeFile(path.join(cwd, "outside"), "task change");
    await expect(assertContractPaths(task, cwd, base)).rejects.toThrow("outside");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it("requires the operator to renew an inherited contract after scope changes", async () => {
  const root = await createWorkflowDaemonRoot();
  try {
    const task = await createTask(root, { source: "manual", title: "Test", description: "Test contract", workflowId: "code-feature" });
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(["<proposed_plan>Check input.</proposed_plan>"]);
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies([JSON.stringify({ decision: "approve", summary: "Ready", comments: [] })]);
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    await approvePlanForImplementation(root, task.id, 1, "operator", contract);
    await updateTask(root, task.id, current => ({
      ...current, workflowRun: { ...current.workflowRun!, executionContractBaseRevision: "previous-base" }
    }));
    await updateTaskFields(root, task.id, { description: "Test contract with a changed scope" });
    const reopened = (await getTask(root, task.id))!;
    expect(reopened.workflowRun?.currentStepId).toBe(reopened.workflowRun?.reviewPolicy?.planningStepId);
    expect(reopened.workflowRun?.executionContract).toEqual(contract);
    runner.setReplies(["<proposed_plan>Check the changed scope.</proposed_plan>"]);
    reviewerRunner.setReplies([JSON.stringify({ decision: "approve", summary: "Ready", comments: [] })]);
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    const version = (await getTask(root, task.id))?.workflowRun?.planDecision?.version;
    expect(version).toBe(2);
    await expect(approvePlanForImplementation(root, task.id, version, "agent")).rejects.toThrow("operator");
    const approved = await approvePlanForImplementation(root, task.id, version, "operator");
    expect(approved.workflowRun?.planDecision?.contractKey).toBe(contractKey(contract));
    expect(approved.workflowRun?.executionContractBaseRevision).toBeUndefined();
  } finally { await rmRoot(root); }
});

import { chmod } from "node:fs/promises";
import { AcpAgentRunner } from "../src/runners/acp/runner.ts";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { writeQualityGate } from "../src/core/projects/quality-gate.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { approveVersionedPlan } from "../src/core/tasks/plan-decisions.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";

it.each(["headless", "interactive", "acp", "failed checks"] as const)("handles %s author completion", async mode => {
  const root = await createWorkflowDaemonRoot();
  const repo = path.join(root, "fixture");
  const origin = path.join(root, "origin.git");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo });
  try {
    await mkdir(repo);
    await git("init", "--bare", origin);
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await mkdir(path.join(repo, "src"));
    await writeFile(path.join(repo, "src/index.js"), "export const value = 0;\n");
    await writeFile(path.join(repo, "package.json"), JSON.stringify({
      scripts: { test: mode === "failed checks" ? "node -e 'process.exit(1)'" : "node --check src/index.js" }
    }));
    await git("add", ".");
    await git("commit", "-m", "base");
    await git("remote", "add", "origin", origin);
    await git("push", "origin", "main");
    const project = await onboardProject(root, { repoPath: repo });
    const task = await createTask(root, {
      source: "manual", title: "Test", description: "Test contract", workflowId: "code-feature", projectId: project.id,
      targets: [{ raw: repo, kind: "directory", path: repo }]
    });
    await writeQualityGate(root, project.id, { status: "ready", checks: [
      { name: "test", category: "test", command: "npm test", required: true, evidence: ["package.json"] }
    ] });
    const timestamp = new Date().toISOString();
    await updateTask(root, task.id, current => ({
      ...current, approvedAt: timestamp,
      workflowRun: {
        ...current.workflowRun!, currentStepId: "implement", completedSteps: ["plan", "plan_review", "approve_plan"],
        executionContract: contract,
        planArtifacts: [{ version: 1, stepId: "plan", runId: "plan", content: "Change source", createdAt: timestamp, references: [] }],
        planReviews: [{ version: 1, verdict: "approved", findings: "Ready", runId: "review" }],
        planDecision: { version: 1, policyRevision: current.workflowRun!.reviewPolicy!.revision,
          contractKey: contractKey(contract), status: "approved", reason: "Approved", openDecision: null, createdAt: timestamp }
      }
    }));
    const deterministic = new DeterministicAgentRunner("codex");
    vi.spyOn(deterministic, "runTurn").mockImplementation(async ({ cwd }) => {
      await writeFile(path.join(cwd, "src/index.js"), "export const value = 1;\n");
      return { reply: '{"outcome":"submit","files":["src/index.js"],"content":"Changed source"}',
        exitCode: 0, command: "fixture", rawLog: "",
        ...(mode === "interactive" ? { interactive: true, operatorOutcome: "done" as const } : {}) };
    });
    let runner = deterministic as import("../src/runners/types.ts").AgentRunner;
    if (mode === "acp") {
      const script = path.join(root, "fixture-acp.mjs");
      await writeFile(script, '#!/usr/bin/env node\n' +
        'import {writeFileSync} from "node:fs";\n' +
        'import {createInterface} from "node:readline";\n' +
        'let cwd; const send = x => process.stdout.write(JSON.stringify(x)+"\\n");\n' +
        'createInterface({input:process.stdin}).on("line", line => { const m=JSON.parse(line); let result;' +
        'if(m.method==="initialize") result={protocolVersion:1,agentCapabilities:{}};' +
        'else if(m.method==="session/new"){cwd=m.params.cwd;result={sessionId:"fixture"};}' +
        'else if(m.method==="session/prompt"){writeFileSync(cwd+"/src/index.js","export const value = 1;\\n");' +
        'send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"fixture",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:\'{"outcome":"submit","files":["src/index.js"],"content":"Changed source"}\'}}}});' +
        'result={stopReason:"end_turn"};} else return; send({jsonrpc:"2.0",id:m.id,result}); });\n');
      await chmod(script, 0o755);
      const bundle = builtinAgentConfigBundle();
      const tool = bundle.tools.find(t => t.id === "kiro")!;
      const pool = bundle.pools.find(p => p.toolId === "kiro")!;
      runner = new AcpAgentRunner("codex", { tool: { ...tool, command: script }, pool });
    }
    await runTaskTurn(root, task.id, { runner, installedToolIds: new Set(["codex"]), wait: true });
    const after = (await getTask(root, task.id))!;
    if (mode === "failed checks") {
      expect(after.activeSteeringAttempt?.phase, after.blockedReason).toBe("followup");
      expect(after.activeSteeringAttempt?.repairReason).toContain("npm test");
      expect((await git("ls-remote", "--heads", "origin")).stdout).not.toContain("harness/");
      return;
    }
    expect(after.validatedAuthorRevision, after.blockedReason).toBeDefined();
    expect(after.validatedAuthorRevision?.contractProof?.key).toBe(contractKey(contract));
    const validated = after.validatedAuthorRevision!;
    expect(validated.branch).not.toBe("main");
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies(['{"decision":"approve","summary":"Ready","comments":[]}']);
    const options = { runner, reviewerRunner, installedToolIds: new Set(["codex", "claude"] as const), wait: true };
    await runTaskTurn(root, task.id, options);
    await runTaskTurn(root, task.id, options);
    const reviewed = (await getTask(root, task.id))!;
    expect(reviewed.pushedAt, reviewed.blockedReason).toBeTruthy();
    expect(reviewed.validatedAuthorRevision?.revision).toBe(validated.revision);
    expect((await git("ls-remote", "--heads", "origin", "refs/heads/" + validated.branch)).stdout.trim())
      .toBe(validated.revision + "\trefs/heads/" + validated.branch);
  } finally { await rmRoot(root); }
}, 60_000);

it("rejects contracts for nonrepository implementation steps", async () => {
  const root = await createWorkflowDaemonRoot();
  try {
    const task = await createTask(root, { source: "manual", title: "Test", description: "Test contract", workflowId: "code-feature" });
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(["<proposed_plan>Check input.</proposed_plan>"]);
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies([JSON.stringify({ decision: "approve", summary: "Ready", comments: [] })]);
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    const pending = (await getTask(root, task.id))!;
    const workflow = await loadWorkflow(root, pending.workflowRun!.workflowId);
    const step = workflow.planReview!.implementationStepId;
    workflow.steps[step] = { ...workflow.steps[step]!, modifiesRepo: false };
    await expect(approveVersionedPlan(root, task.id, workflow, 1, "operator", contract)).rejects.toThrow("repository");
  } finally { await rmRoot(root); }
});

it("excludes staged upstream additions while resolving a base conflict", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "contract-conflict-"));
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
  try {
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await mkdir(path.join(cwd, "src"));
    await writeFile(path.join(cwd, "src/file"), "base\n");
    await git("add", ".");
    await git("commit", "-m", "base");
    const base = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("switch", "-c", "task");
    await writeFile(path.join(cwd, "src/file"), "task\n");
    await git("commit", "-am", "task");
    await git("switch", "main");
    await writeFile(path.join(cwd, "src/file"), "upstream\n");
    await writeFile(path.join(cwd, "upstream"), "upstream\n");
    await git("add", ".");
    await git("commit", "-m", "upstream");
    await git("switch", "task");
    await expect(git("merge", "--no-edit", "main")).rejects.toThrow();
    await writeFile(path.join(cwd, "src/file"), "resolved\n");
    await git("add", "src/file");
    const task = approvedTask();
    task.workflowRun!.executionContractBaseRevision = base;
    await expect(assertContractPaths(task, cwd, base)).resolves.toBeUndefined();
    await writeFile(path.join(cwd, "outside"), "task change");
    await expect(assertContractPaths(task, cwd, base)).rejects.toThrow("outside");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
