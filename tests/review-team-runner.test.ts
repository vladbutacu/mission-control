import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promisify } from "node:util";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { loadAgentConfig } from "../src/core/agents/config/store.ts";
import { createReviewTeamRunner, ReviewTeamRunner } from "../src/daemon/review-team-runner.ts";
import { safeGit } from "../src/core/infra/git.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createReviewTeamSnapshot, type ReviewTeamConfig } from "../src/core/review/review-team.ts";
import { readSkill } from "../src/core/catalog/skills-catalog.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../src/runners/types.ts";

const execFileAsync = promisify(execFile);

class TestReviewer implements AgentRunner {
  agent = "codex";
  abort = vi.fn();
  requests: AgentTurnRequest[] = [];
  reply: string;
  private readonly sessionId: string;

  constructor(sessionId: string, reply = "{\"decision\":\"approve\",\"summary\":\"Checked.\",\"comments\":[]}") {
    this.sessionId = sessionId;
    this.reply = reply;
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    this.requests.push(request);
    request.onSessionId?.(this.sessionId);
    return { reply: this.reply, sessionId: this.sessionId, exitCode: 0, command: "test-review", rawLog: "" };
  }
}

describe("review team runner", () => {
  let root: string;
  let workspace: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "review-team-runner-"));
    await ensureHarnessRepository(root);
    workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    await execFileAsync("git", ["init", "--quiet"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.name", "Review Test"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.email", "review-test@example.invalid"], { cwd: workspace });
    await writeFile(path.join(workspace, "candidate.txt"), "checked candidate\n");
    await execFileAsync("git", ["add", "candidate.txt"], { cwd: workspace });
    await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-m", "test", "--quiet"], { cwd: workspace });
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  async function ready(): Promise<{ taskId: string; config: ReviewTeamConfig }> {
    const config = await loadAgentConfig(root);
    const pool = config.pools.find(item => item.toolId === "codex" && item.enabled)!;
    const roleBase = {
      model: { toolId: pool.toolId, modelPoolId: pool.id, name: pool.displayName },
      skills: ["harness-checks"], permittedEvidence: ["candidate diff", "base revision", "ticket"],
      estimatedCost: { billing: pool.cost ?? (pool.tier === "free" ? "free" as const : "unknown" as const), ...(pool.rates ? { rates: pool.rates } : {}) }
    };
    const team: ReviewTeamConfig = { version: 1, maxConcurrency: 2, roles: [
      { ...roleBase, id: "correctness", label: "Correctness", instructions: "Find defects." },
      { ...roleBase, id: "test-coverage", label: "Test coverage", instructions: "Find missing tests." }
    ] };
    const task = await createTask(root, { title: "Review candidate", description: "Test candidate review", workflowId: "code-feature", source: "manual" });
    await updateTask(root, task.id, current => ({ ...current, reviewTeamConfig: team }));
    return { taskId: task.id, config: team };
  }

  it("runs independent prompts against the candidate diff and persists only review results and snapshot identity", async () => {
    const { taskId, config } = await ready();
    const correctness = new TestReviewer("reviewer-session-correctness");
    const tests = new TestReviewer("reviewer-session-tests", JSON.stringify({
      decision: "approve", summary: "Checked. Browser CI pending.", comments: [], coverage_gaps: []
    }));
    const candidateRevision = await safeGit(workspace, ["rev-parse", "HEAD"]);
    const runner = new ReviewTeamRunner(root, config, [correctness, tests], {
      baseRevision: "base-revision", candidateRevision, diff: "+actual candidate diff"
    });
    const task = (await getTask(root, taskId))!;
    const result = await runner.runTurn({ task, prompt: "Private author output must not enter either review.",
      harnessRoot: root, runDir: path.join(root, "outer-run"), enabledExtensionIds: ["private"], cwd: workspace, turnNumber: 1, runId: "outer-review" });

    expect(correctness.requests[0]?.prompt).toContain("+actual candidate diff");
    expect(tests.requests[0]?.prompt).toContain("+actual candidate diff");
    expect(tests.requests[0]?.prompt).toContain("Decide whether this revision is ready for publication");
    expect(tests.requests[0]?.prompt).toContain("within your role and permitted evidence");
    expect(tests.requests[0]?.prompt).toContain("in your verdict summary");
    expect(correctness.requests[0]?.prompt).not.toContain("Private author output");
    expect(tests.requests[0]?.prompt).not.toContain("Private author output");
    expect(correctness.requests[0]?.mode).toBe("plan");
    expect(tests.requests[0]?.mode).toBe("plan");
    expect(correctness.requests[0]?.sessionId).toBeUndefined();
    expect(tests.requests[0]?.sessionId).toBeUndefined();
    for (const request of [correctness.requests[0], tests.requests[0]]) {
      expect(request?.harnessRoot).toBe(root);
      expect(request?.enabledExtensionIds).toBeUndefined();
      expect(request?.runDir).toBeUndefined();
    }
    const saved = (await getTask(root, taskId))!;
    expect(saved.reviewTeamRuns?.[0]?.snapshot).toMatchObject({ baseRevision: "base-revision", candidateRevision });
    expect(saved.reviewTeamRuns?.[0]?.snapshot).not.toHaveProperty("diff");
    expect(JSON.stringify(saved.reviewTeamRuns)).not.toContain("Private author output");
    expect(saved.reviewTeamRuns?.[0]?.roleResults["test-coverage"]).toMatchObject({
      verdict: { summary: "Checked. Browser CI pending." }
    });
    expect(saved.reviewTeamRuns?.[0]?.decision, result.reply).toBe("approved");
  });

  it("aborts both reviewers and discards late results when the live candidate changes", async () => {
    const { taskId, config } = await ready();
    let release!: () => void;
    const blocked = new Promise<AgentTurnResult>(resolve => { release = () => resolve({ reply: "{\"decision\":\"approve\",\"summary\":\"late\",\"comments\":[]}", exitCode: 0, command: "late", rawLog: "" }); });
    const make = (): AgentRunner => ({
      agent: "codex",
      runTurn: vi.fn(async () => blocked),
      abort: vi.fn(() => release())
    });
    const a = make();
    const b = make();
    const candidateRevision = await safeGit(workspace, ["rev-parse", "HEAD"]);
    const runner = new ReviewTeamRunner(root, config, [a, b], {
      baseRevision: "base-revision", candidateRevision, diff: "+candidate"
    });
    const task = (await getTask(root, taskId))!;
    const running = runner.runTurn({ task, prompt: "must not be seen", cwd: workspace, turnNumber: 1, runId: "outer-review" });
    await vi.waitFor(() => {
      expect(a.runTurn).toHaveBeenCalled();
      expect(b.runTurn).toHaveBeenCalled();
    }, { timeout: 5000 });
    await writeFile(path.join(workspace, "candidate-change.txt"), "changed");
    const result = await running;
    expect(result.reply).toContain("incomplete");
    expect(a.abort).toHaveBeenCalled();
    expect(b.abort).toHaveBeenCalled();
    expect((await getTask(root, taskId))?.reviewTeamRuns?.[0]?.status).toBe("cancelled");
    release();
  });

  it("reuses only a completed role from the immediately preceding matching run and retries the failed role", async () => {
    const { taskId, config } = await ready();
    const task = (await getTask(root, taskId))!;
    const candidateRevision = await safeGit(workspace, ["rev-parse", "HEAD"]);
    const candidate = { baseRevision: "base-revision", candidateRevision, diff: "+candidate", diffTruncated: false };
    const skill = await readSkill(root, "harness-checks");
    const section = "## Skill: harness-checks\n\n" + skill.content;
    const evidence = JSON.stringify({
      ticket: { title: task.title, description: task.description },
      config,
      skillContent: { correctness: [section], "test-coverage": [section] }
    });
    const snapshot = createReviewTeamSnapshot({ ...candidate, evidence });
    await updateTask(root, taskId, current => ({ ...current, reviewTeamRuns: [{
      id: "previous-team-run", configVersion: config.version,
      snapshot: { id: snapshot.id, baseRevision: candidate.baseRevision, candidateRevision, inputHash: snapshot.inputHash },
      status: "incomplete",
      roleResults: {
        correctness: { status: "completed", inputHash: snapshot.inputHash, verdict: { decision: "approve", summary: "Checked.", findings: [] } },
        "test-coverage": { status: "failed", inputHash: snapshot.inputHash, error: "Provider timed out." }
      }
    }] }));
    const correctness = new TestReviewer("reused-correctness");
    const coverage = new TestReviewer("retried-coverage");
    const runner = await createReviewTeamRunner({
      root, config, task, fallbackRoute: { toolId: config.roles[0]!.model.toolId, modelPoolId: config.roles[0]!.model.modelPoolId },
      fallbackRunner: correctness, injectedRunner: coverage, snapshot: candidate
    });
    expect(runner.reviewerAttempts).toBe(1);
    await runner.runTurn({ task, prompt: "not allowed as evidence", cwd: workspace, turnNumber: 1, runId: "retry-review" });
    expect(correctness.requests).toHaveLength(0);
    expect(coverage.requests).toHaveLength(1);
    expect(coverage.requests[0]?.prompt).toContain("Role: Test coverage");
    expect((await getTask(root, taskId))?.reviewTeamRuns?.at(-1)?.decision).toBe("approved");
  });

  it("rejects a truncated candidate before any reviewer starts", async () => {
    const { taskId, config } = await ready();
    const reviewer = new TestReviewer("unused");
    const candidateRevision = await safeGit(workspace, ["rev-parse", "HEAD"]);
    await expect(createReviewTeamRunner({
      root, config, task: (await getTask(root, taskId))!,
      fallbackRoute: { toolId: config.roles[0]!.model.toolId, modelPoolId: config.roles[0]!.model.modelPoolId },
      fallbackRunner: reviewer, injectedRunner: reviewer,
      snapshot: { baseRevision: "base", candidateRevision, diff: "+truncated", diffTruncated: true }
    })).rejects.toThrow(/candidate diff is incomplete/i);
    expect(reviewer.requests).toHaveLength(0);
  });
});
