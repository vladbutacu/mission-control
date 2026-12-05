import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { parseDocument } from "yaml";
import { createSkill } from "../src/core/catalog/skills-catalog.ts";
import { onStateChange } from "../src/core/infra/state-bus.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { listProposals } from "../src/core/proposals/proposals.ts";
import { isDaemonQueueCandidate, isTaskRunnable } from "../src/core/tasks/status.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { getTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";
import { gradeReviewPair, type ReviewTrial } from "../src/core/baseline/review-trial.ts";

const correct: ReviewTrial = {
  pairId: "same-snapshot", caseId: "review", routing: ["review/claude/pool/medium"],
  terminal: true, checksPassed: true, reviewEvidence: "accurate", attempts: 1, elapsedMs: 120
};

describe("native review evidence comparison", () => {
  it("only credits a verified correction on matched, completed replays", () => {
    const baseline = { ...correct, reviewEvidence: "incorrect" as const };
    expect(gradeReviewPair(baseline, correct)).toBe("candidate");
    expect(gradeReviewPair(correct, correct)).toBe("baseline");
    for (const candidate of [
      { ...correct, reviewEvidence: "incorrect" as const, elapsedMs: 1 },
      { ...correct, checksPassed: false }, { ...correct, terminal: false },
      { ...correct, reviewEvidence: "missing" as const }, { ...correct, routing: [] },
      { ...correct, routing: ["review/other/pool/medium"] },
      { ...correct, pairId: "different-start" }, { ...correct, caseId: "different-task" }
    ]) expect(gradeReviewPair(baseline, candidate)).toBe("baseline");
    expect(gradeReviewPair({ ...baseline, reviewEvidence: "missing" }, correct)).toBe("baseline");
  });

  it("files the measured candidate for operator review without enabling it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mc-review-pair-"));
    try {
      await ensureHarnessRepository(root);
      const yml = path.join(root, "workflows/code-feature.yml");
      const target = path.join(root, "workflows/code-feature.yaml");
      await rename(yml, target);
      await createSkill(root, { name: "local-planning", description: "Local planning", body: "Outline the change." });
      const doc = parseDocument(await readFile(target, "utf8"));
      doc.setIn(["steps", "plan", "skill"], "local-planning");
      const original = doc.toString();
      await writeFile(target, original);
      const app = createServer({ root, testMode: true });
      const events: string[] = [];
      const unsubscribe = onStateChange(scopes => events.push(...scopes.filter(scope => scope.startsWith("task:"))));
      const response = await Promise.resolve(request(app).post("/api/proposals/compare-review-checks").expect(200)).finally(unsubscribe);
      const { id } = response.body;
      expect(new Set(events)).toEqual(new Set([`task:${id}`]));
      const [ticket] = await listProposals(root);
      expect(ticket).toMatchObject({ id, kind: "workflow", status: "pending", targetPath: "workflows/code-feature.yaml" });
      expect(ticket?.content).toContain("review_check_evidence: recorded");
      expect(ticket?.rationale).toContain("Synthetic replay");
      expect(ticket?.rationale).toContain("Candidate corrected the check evidence supplied to the reviewer");
      expect(ticket?.rationale).toContain("cb556bf5bd0fa764");
      expect(ticket?.rationale).toContain("Tokens | unknown | unknown");
      const task = (await getTask(root, id))!;
      const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
      expect(task.targets[0]?.path).toBe(target);
      expect(task.approvedAt).toBeUndefined();
      expect(isDaemonQueueCandidate(task, workflow)).toBe(false);
      expect(isTaskRunnable(task, workflow)).toBe(false);
      await writeFile(target, original + "\n# Operator edit\n");
      await request(app).post(`/api/proposals/${id}/approve`).expect(409);
      expect((await getTask(root, id))?.approvedAt).toBeUndefined();
      await writeFile(target, original);
      await request(app).post(`/api/proposals/${id}/approve`).expect(200);
      const approved = (await getTask(root, id))!;
      expect(approved.approvedAt).toBeTruthy();
      expect(approved.resolution).toBe("completed");
      expect(isTaskRunnable(approved, workflow)).toBe(false);
      expect((await listProposals(root))[0]?.status).toBe("approved");
      expect(await readFile(target, "utf8")).toBe(original);
    } finally { await rm(root, { force: true, recursive: true }); }
  }, 90_000);

  it("keeps the active baseline when the workflow reaches handoff without a review", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mc-review-hold-"));
    try {
      await ensureHarnessRepository(root);
      const file = path.join(root, "workflows/code-feature.yml");
      const doc = parseDocument(await readFile(file, "utf8"));
      doc.setIn(["steps", "implement", "next"], "handoff");
      const original = doc.toString();
      await writeFile(file, original);
      const app = createServer({ root, testMode: true });
      const { body } = await request(app).post("/api/proposals/compare-review-checks").expect(200);
      expect(body.rationale).toContain("Keep the baseline");
      expect(body.content).toContain("Retain the current workflow");
      expect(await readFile(file, "utf8")).toBe(original);
      await request(app).post(`/api/proposals/${body.id}/reject`).expect(200);
      expect((await listProposals(root))[0]?.status).toBe("rejected");
    } finally { await rm(root, { force: true, recursive: true }); }
  }, 90_000);
});
