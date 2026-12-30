import { readFile } from "node:fs/promises";
import path from "node:path";
import { addTaskMessage, approvePlanForImplementation, createTask, getTask } from "../src/core/tasks/tasks.ts";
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

  it("returns findings for one automatic revision and blocks on a second rejection", async () => {
    const task = await create();
    const { plan, options } = setupRunners([firstPlan, revisedPlan], [rejected, rejected, passed]);
    const current = async () => (await getTask(root, task.id))!;
    for (let turn = 0; turn < 4; turn++) await processNextApprovedTask(root, options);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.calls[1]?.[0].prompt).toContain("The plan needs to cover both registries.");
    const stopped = await current();
    expect(stopped.blockedReason).toContain("The plan needs to cover both registries.");
    expect(stopped.workflowRun).toMatchObject({
      currentStepId: "plan_review",
      planReviews: [{ version: 1, verdict: "changes_requested" }, { version: 2, verdict: "changes_requested" }]
    });
    expect(stopped.workflowRun?.planDecision).toBeUndefined();
    expect(await processNextApprovedTask(root, options)).toBeNull();
    await resumeTask(root, task.id, options);
    expect((await current()).workflowRun?.planDecision).toMatchObject({ version: 2, status: "pending" });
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
