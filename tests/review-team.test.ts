import { describe, expect, it, vi } from "vitest";
import {
  canRetryReviewRole,
  consolidateReviewTeamResults,
  createReviewTeamSnapshot,
  recoverReviewTeamRun,
  runReviewTeam
} from "../src/core/review/review-team.ts";
import type { ReviewTeamConfig, ReviewTeamFinding, ReviewTeamVerdict } from "../src/core/review/review-team.ts";

const config: ReviewTeamConfig = {
  version: 3,
  roles: [
    { id: "correctness", label: "Correctness", instructions: "Find behavior defects.", model: { toolId: "codex", modelPoolId: "model-a", name: "Model A" }, skills: ["code-review"], permittedEvidence: ["candidate-diff", "changed-files"], estimatedCost: { billing: "included" } },
    { id: "test-coverage", label: "Test coverage", instructions: "Check regression coverage.", model: { toolId: "codex", modelPoolId: "model-b", name: "Model B" }, skills: ["test-review"], permittedEvidence: ["candidate-diff", "tests"], estimatedCost: { billing: "metered" } }
  ],
  maxConcurrency: 2
};

const finding = (role: "correctness" | "test-coverage", title = "Missing validation"): ReviewTeamFinding => ({
  roleId: role,
  severity: "HIGH",
  title,
  rationale: "An invalid input reaches the write path.",
  evidence: "if (input) write(input)",
  filePath: "src/write.ts",
  startLine: 20
});

const verdict = (decision: ReviewTeamVerdict["decision"], role: "correctness" | "test-coverage", title?: string): ReviewTeamVerdict => ({
  decision,
  summary: `${role} result`,
  findings: decision === "request_changes" ? [finding(role, title)] : []
});

describe("review teams", () => {
  it("runs configured reviewers concurrently on the same frozen candidate and consolidates duplicate findings with attribution", async () => {
    const snapshot = createReviewTeamSnapshot({ baseRevision: "base-1", candidateRevision: "candidate-1", diff: "+if (input) write(input)", evidence: "bounded evidence" });
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const execute = vi.fn(async (role: ReviewTeamConfig["roles"][number], input: typeof snapshot) => {
      started.push(role.id);
      expect(input).toEqual(snapshot);
      if (started.length === 2) release();
      await gate;
      return verdict("request_changes", role.id);
    });

    const run = await runReviewTeam({ config, snapshot, execute, isCurrent: () => true });
    expect(started).toHaveLength(2);
    expect(run.decision).toBe("changes_requested");
    expect(run.findings).toHaveLength(1);
    expect(run.findings?.[0]?.roles).toEqual(["correctness", "test-coverage"]);
  });

  it("preserves conflicting reviewer decisions and cannot approve when any required result is missing", () => {
    const result = consolidateReviewTeamResults(config, {
      correctness: { status: "completed", verdict: verdict("approve", "correctness") },
      "test-coverage": { status: "failed", error: "runner stalled" }
    });
    expect(result.decision).toBe("incomplete");
    const correctness = result.roleResults.correctness;
    const coverage = result.roleResults["test-coverage"];
    expect(correctness?.status === "completed" ? correctness.verdict.decision : null).toBe("approve");
    expect(coverage?.status === "failed" ? coverage.error : null).toBe("runner stalled");
  });

  it("reports reviewer disagreement without treating it as approval", () => {
    const result = consolidateReviewTeamResults(config, {
      correctness: { status: "completed", verdict: verdict("approve", "correctness") },
      "test-coverage": { status: "completed", verdict: verdict("request_changes", "test-coverage") }
    });
    expect(result.decision).toBe("changes_requested");
    expect(result.disagreement).toBe(true);
  });

  it.each(["before", "persisting"])("never starts reviewers after cancellation %s dispatch", async when => {
    const snapshot = createReviewTeamSnapshot({ baseRevision: "base", candidateRevision: "candidate", diff: "+change", evidence: "" });
    const control = new AbortController();
    if (when === "before") control.abort();
    const execute = vi.fn(async () => verdict("approve", "correctness"));
    const run = await runReviewTeam({ config, snapshot, signal: control.signal, isCurrent: () => true,
      onProgress: () => control.abort(), execute });
    expect(execute).not.toHaveBeenCalled();
    expect(run.status).toBe("cancelled");
    expect(run.decision).toBe("incomplete");
  });

  it("times out a stalled reviewer and retains the successful branch result", async () => {
    const snapshot = createReviewTeamSnapshot({ baseRevision: "base-1", candidateRevision: "candidate-1", diff: "+change", evidence: "" });
    const run = await runReviewTeam({
      config,
      snapshot,
      timeoutMs: 10,
      isCurrent: () => true,
      execute: async role => role.id === "correctness"
        ? verdict("approve", role.id)
        : await new Promise<ReviewTeamVerdict>(() => {})
    });
    expect(run.decision).toBe("incomplete");
    expect(run.roleResults.correctness?.status).toBe("completed");
    expect(run.roleResults["test-coverage"]?.status).toBe("failed");
  });

  it("cancels both branches when the candidate changes and ignores late verdicts", async () => {
    const snapshot = createReviewTeamSnapshot({ baseRevision: "base-1", candidateRevision: "candidate-1", diff: "+change", evidence: "" });
    let current = true;
    const signals: AbortSignal[] = [];
    const runPromise = runReviewTeam({
      config,
      snapshot,
      isCurrent: () => current,
      execute: async (role, _snapshot, signal) => {
        signals.push(signal);
        await new Promise(resolve => setTimeout(resolve, 5));
        current = false;
        return verdict("approve", role.id);
      }
    });
    const run = await runPromise;
    expect(run.decision).toBe("incomplete");
    expect(run.status).toBe("cancelled");
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it("marks in-flight branches interrupted on restart and retries only current failures within budget", () => {
    const recovered = recoverReviewTeamRun({
      status: "running",
      roleResults: {
        correctness: { status: "running" },
        "test-coverage": { status: "failed", error: "timeout" }
      }
    });
    expect(recovered.roleResults.correctness?.status).toBe("interrupted");
    expect(canRetryReviewRole({ status: "failed", inputHash: "hash-1", error: "timeout" }, "hash-1", 1, 2)).toBe(true);
    expect(canRetryReviewRole({ status: "failed", inputHash: "hash-1", error: "timeout" }, "hash-2", 1, 2)).toBe(false);
    expect(canRetryReviewRole({ status: "failed", inputHash: "hash-1", error: "timeout" }, "hash-1", 2, 2)).toBe(false);
  });
});
