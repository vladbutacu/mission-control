import { readFile } from "node:fs/promises";
import path from "node:path";
import { addTaskMessage, approvePlanForImplementation, createTask, getTask, pauseTask, updateTask } from "../src/core/tasks/tasks.ts";
import { explicitToolForStep, loadStageAgentOverrides, setStageAgentOverride } from "../src/core/agents/stage-agents.ts";
import { groupWorkflowsByCategory } from "../src/core/catalog/workflow-categories.ts";
import { requestVersionedPlanChanges } from "../src/core/tasks/plan-decisions.ts";
import { loadWorkflow, listWorkflowSummaries } from "../src/core/workflows/index.ts";
import { serializeWorkflow } from "../src/core/workflows/serialize.ts";
import { applyWorkflowNodeAction } from "../src/core/workflows/node-actions.ts";
import { processNextApprovedTask, resumeTask } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { rmRoot } from "./helpers/rm-root.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";

const firstPlan = "<proposed_plan>Check every registered extractor.</proposed_plan>";
const revisedPlan = "<proposed_plan>Check both registries and confirm the test fails on the previous revision.</proposed_plan>";
const passed = JSON.stringify({ decision: "approve", summary: "Both registries and the regression are covered.", comments: [] });
const rejected = JSON.stringify({ decision: "request_changes", summary: "The plan needs to cover both registries.", comments: [] });

describe("Code Feature plan review", () => {
  let root: string;

  beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
  afterEach(async () => { await rmRoot(root); });

  async function create() {
    return createTask(root, {
      source: "manual", title: "Test the upload contract", description: "Every registered extractor must accept the upload call.",
      workflowId: "code-feature"
    });
  }

  function setupRunners(plans: string[], reviews: string[]) {
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(plans);
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies(reviews);
    const runReview = reviewerRunner.runTurn.bind(reviewerRunner);
    const review = vi.spyOn(reviewerRunner, "runTurn").mockImplementation(async (request) => ({
      ...await runReview(request), sessionId: "independent-review-" + review.mock.calls.length
    }));
    return { plan: vi.spyOn(runner, "runTurn"), review, options: { runner, reviewerRunner, wait: true } };
  }

  it("uses the successor definition and carries Approve plan through workflow summaries", async () => {
    const task = await create();
    expect(task.workflowRun?.workflowId).toBe("code-feature-v3");
    const workflow = await loadWorkflow(root, "code-feature-v3");
    expect(serializeWorkflow(workflow)).toContain("gate_step: approve_plan");
    const summary = (await listWorkflowSummaries(root)).find(({ id }) => id === workflow.id);
    expect(summary?.stepIds.slice(0, 4)).toEqual(["plan", "plan_review", "approve_plan", "implement"]);
    expect(summary?.steps["approve_plan"]).toMatchObject({ agent: "none", approval: "required" });
    expect((await loadWorkflow(root, "code-feature-v2")).steps["plan"]?.next).toBe("plan_gate");
    expect(groupWorkflowsByCategory([summary!])[0]?.category.id).toBe("engineering");
    expect(explicitToolForStep(workflow, await loadStageAgentOverrides(root), "implement")).toBe("codex");
    await setStageAgentOverride(root, "implement", "claude", "code-feature-v2");
    expect(explicitToolForStep(workflow, await loadStageAgentOverrides(root), "implement")).toBe("claude");
  });

  it("reviews the exact plan in a fresh read-only turn before allowing operator approval", async () => {
    const task = await create();
    const { review, options } = setupRunners([firstPlan, revisedPlan], [passed, passed]);
    const current = async () => (await getTask(root, task.id))!;
    await processNextApprovedTask(root, options);
    expect((await current()).workflowRun).toMatchObject({ currentStepId: "plan_review", planArtifacts: [{ version: 1 }] });
    expect((await current()).workflowRun?.planDecision).toBeUndefined();
    await expect(approvePlanForImplementation(root, task.id, 1)).rejects.toThrow();
    const workflow = await loadWorkflow(root, "code-feature-v3");
    expect(applyWorkflowNodeAction(workflow, await current(), "plan_review", "skip")).toBeNull();
    await addTaskMessage(root, task.id, { author: "operator", body: "Keep both upload formats.", stepId: "plan_review" });

    await processNextApprovedTask(root, options);
    expect(review.mock.calls[0]?.[0]).toMatchObject({ mode: "plan", prompt: expect.stringContaining(task.description) });
    expect(review.mock.calls[0]?.[0].prompt).toContain("Check every registered extractor.");
    expect(review.mock.calls[0]?.[0].prompt).toContain("Keep both upload formats.");
    expect(review.mock.calls[0]?.[0].sessionId).toBeUndefined();
    expect((await current()).workflowRun).toMatchObject({
      currentStepId: "approve_plan",
      planReviews: [{ version: 1, verdict: "approved" }],
      planDecision: { version: 1, status: "pending" }
    });

    await requestVersionedPlanChanges(root, task.id, 1, "Include the second registry.");
    await processNextApprovedTask(root, options);
    await expect(approvePlanForImplementation(root, task.id, 2)).rejects.toThrow();
    await processNextApprovedTask(root, options);
    expect(review.mock.calls[1]?.[0].prompt).toContain("Check both registries");
    expect(review.mock.calls[1]?.[0].prompt).toContain("Include the second registry.");
    await expect(approvePlanForImplementation(root, task.id, 1)).rejects.toThrow();
    expect((await approvePlanForImplementation(root, task.id, 2)).workflowRun).toMatchObject({
      currentStepId: "implement", planDecision: { version: 2, status: "approved" }
    });
  });

  it("revises new findings without a round limit and still requires operator approval", async () => {
    const task = await create();
    const changes = (summary: string) => JSON.stringify({ decision: "request_changes", summary, comments: [] });
    const { plan, review, options } = setupRunners(
      [firstPlan, revisedPlan, "<proposed_plan>Test rollback.</proposed_plan>", "<proposed_plan>Also test restart.</proposed_plan>"],
      [rejected, changes("Verify rollback."), changes("Verify restart."), passed]);
    for (let turn = 0; turn < 8; turn++) await processNextApprovedTask(root, options);
    expect(plan).toHaveBeenCalledTimes(4);
    expect(plan.mock.calls[2]?.[0].prompt).not.toContain("Check every registered extractor.");
    expect(plan.mock.calls[2]?.[0].prompt).toContain("Check both registries");
    expect(plan.mock.calls[2]?.[0].prompt.match(/Verify rollback/g)).toHaveLength(1);
    expect(review.mock.calls[2]?.[0].prompt).toContain("Verify rollback.");
    expect((await getTask(root, task.id))?.workflowRun?.planDecision).toMatchObject({ version: 4, status: "pending" });
  });

  it.each([
    [revisedPlan, rejected, "findings"],
    [firstPlan, rejected.replace("both registries", "rollback"), "plan"]
  ])("asks for input on repeated %s / %s", async (draft, verdict, reason) => {
    const task = await create();
    const { plan, options } = setupRunners([firstPlan, draft, revisedPlan], [rejected, verdict, passed]);
    for (let turn = 0; turn < 3; turn++) await processNextApprovedTask(root, options);
    await addTaskMessage(root, task.id, { author: "operator", body: "Existing note.", stepId: "plan_review" });
    await processNextApprovedTask(root, options);
    const stalled = (await getTask(root, task.id))!;
    expect(stalled.blockedReason).toBeUndefined();
    expect(stalled.workflowRun?.planQuestion).toContain(reason);
    expect(stalled.workflowRun?.currentStepId).toBe("plan");
    expect(await processNextApprovedTask(root, options)).toBeNull();
    await addTaskMessage(root, task.id, { author: "operator", body: "Verify the extension registry.", stepId: "plan" });
    await processNextApprovedTask(root, options);
    expect(plan.mock.calls[2]?.[0].prompt).toContain("Verify the extension registry.");
    await processNextApprovedTask(root, options);
    expect((await getTask(root, task.id))?.workflowRun?.planDecision).toMatchObject({ version: 3, status: "pending" });
  });

  it("recognizes reordered findings despite a changed summary", async () => {
    const task = await create();
    const comments = ["Check rollback.", "Verify the registry."];
    const reviews = [comments, [...comments].reverse()].map((items, i) =>
      JSON.stringify({ decision: "request_changes", summary: "Review " + i, comments: items }));
    const { options } = setupRunners([firstPlan, revisedPlan], reviews);
    for (let turn = 0; turn < 4; turn++) await processNextApprovedTask(root, options);
    expect((await getTask(root, task.id))?.workflowRun?.planQuestion).toContain("findings");
  });

  it.each([false, true])("replans a previously blocked rejection on explicit retry (paused=%s)", async (paused) => {
    const task = await create();
    const finalPlan = "<proposed_plan>Test both registries and rollback after partial failure.</proposed_plan>";
    const second = JSON.stringify({ decision: "request_changes", summary: "Verify rollback.", comments: [] });
    const { plan, review, options } = setupRunners([firstPlan, revisedPlan, finalPlan], [rejected, second, passed]);
    const current = async () => (await getTask(root, task.id))!;
    for (let turn = 0; turn < 4; turn++) await processNextApprovedTask(root, options);
    await updateTask(root, task.id, current => ({
      ...current, blockedReason: "Plan review still requests changes. Verify rollback.",
      workflowRun: { ...current.workflowRun!, currentStepId: "plan_review", completedSteps: ["plan"] }
    }));
    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.calls[1]?.[0].prompt).toContain("The plan needs to cover both registries.");
    const stopped = await current();
    expect(stopped.blockedReason).toContain("Verify rollback.");
    expect(stopped.workflowRun).toMatchObject({
      currentStepId: "plan_review",
      planReviews: [{ version: 1, verdict: "changes_requested" }, { version: 2, verdict: "changes_requested" }]
    });
    expect(stopped.workflowRun?.planDecision).toBeUndefined();
    expect(await processNextApprovedTask(root, options)).toBeNull();
    if (paused) await pauseTask(root, task.id);
    await resumeTask(root, task.id, options);
    expect(plan).toHaveBeenCalledTimes(3);
    expect(plan.mock.calls[2]?.[0].prompt).toContain("Verify rollback.");
    expect(plan.mock.calls[2]?.[0].prompt).toContain("Check both registries");
    expect(review).toHaveBeenCalledTimes(2);
    expect((await current()).workflowRun?.planDecision).toBeUndefined();
    await processNextApprovedTask(root, options);
    expect(review.mock.calls[2]?.[0].prompt).toContain("rollback after partial failure");
    expect((await current()).workflowRun?.planDecision).toMatchObject({ version: 3, status: "pending" });
  });

  it("retries an invalid review without reopening the previous rejection", async () => {
    const task = await create();
    const { plan, review, options } = setupRunners([firstPlan, revisedPlan], [rejected, "No verdict", passed]);
    for (let turn = 0; turn < 4; turn++) await processNextApprovedTask(root, options);
    expect((await getTask(root, task.id))?.blockedReason).toContain("valid verdict");
    await resumeTask(root, task.id, options);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledTimes(3);
    expect((await getTask(root, task.id))?.workflowRun?.planDecision).toMatchObject({ version: 2, status: "pending" });
  });

  it("shows readable review findings while retaining the raw run summary", async () => {
    const task = await create();
    const verdict = JSON.stringify({ decision: "request_changes", summary: "Coverage is incomplete.",
      comments: ["Check the second registry. Example: ```json true```", { title: "Missing test", rationale: "Exercise both paths.", file_path: "src/upload.ts" }] });
    const { options } = setupRunners([firstPlan], [verdict]);
    await processNextApprovedTask(root, options);
    await processNextApprovedTask(root, options);
    const current = (await getTask(root, task.id))!;
    const message = current.messages.find(({ stepId, author, body }) =>
      stepId === "plan_review" && author === "system" && body.includes("Coverage is incomplete."));
    expect(message?.body).toContain("Check the second registry.");
    expect(message?.body).toContain("Missing test");
    expect(message?.body).not.toContain('"decision"');
    expect(await readFile(path.join(root, "data", "runs", current.runId!, "summary.md"), "utf8")).toBe(verdict + "\n");
    expect(current.workflowRun?.planReviews?.[0]?.findings).toContain("Check the second registry.");
  });

  it.each([
    "No verdict",
    passed.replace("approve", "appro<steering_receipts>[]</steering_receipts>ve"),
    JSON.stringify({ outcome: "artifact", content: passed }),
    "The draft needs changes. Here is an example of a pass:\n```json\n" + passed + "\n```"
  ])(
    "keeps the gate closed if a reviewer returns an invalid verdict (%s)",
    async (reply) => {
      const task = await create();
      const { options } = setupRunners([firstPlan], [reply]);
      await processNextApprovedTask(root, options);
      await processNextApprovedTask(root, options);
      expect(await getTask(root, task.id)).toMatchObject({
        blockedReason: expect.stringContaining("valid verdict"), workflowRun: { currentStepId: "plan_review" }
      });
      await expect(approvePlanForImplementation(root, task.id, 1)).rejects.toThrow();
    }
  );

  it("repairs an informal reply and waits only for an explicit question", async () => {
    const task = await create();
    const { options } = setupRunners(["Does that make sense?", '{"outcome":"question","text":"Which registry is public?"}'], []);
    await processNextApprovedTask(root, options);
    expect((await getTask(root, task.id))?.workflowRun).toMatchObject({ currentStepId: "plan", planRepairAttempts: 1 });
    await processNextApprovedTask(root, options);
    expect((await getTask(root, task.id))?.workflowRun?.planQuestion).toBe("Which registry is public?");
    expect(await processNextApprovedTask(root, options)).toBeNull();
  });
});
