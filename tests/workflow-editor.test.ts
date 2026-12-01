import { parse } from "yaml";

import { validateWorkflow } from "../src/core/workflows/validate.ts";
import { serializeWorkflow } from "../src/core/workflows/serialize.ts";
import { APPROVAL_OPTIONS, approvalChangePatch, planReviewDeclaration } from "../src/ui/features/workflows/options.ts";
import type { WorkflowDefinition } from "../src/core/workflows/types.ts";

describe("workflow editor approval controls", () => {
  it("offers discretionary approval and clears its fallback when changed to another mode", () => {
    expect(APPROVAL_OPTIONS).toContain("discretionary");
    expect(approvalChangePatch("discretionary", "required")).toEqual({
      approval: "required",
      approvalFallback: undefined
    });
    expect(approvalChangePatch("discretionary", "discretionary")).toEqual({ approval: "discretionary" });
  });

  it("round-trips plan review declarations and discretionary fallback through editor serialization", () => {
    const workflow: WorkflowDefinition = {
      id: "reviewable",
      name: "Reviewable",
      initial: "plan",
      defaults: { author: "codex", reviewer: "codex" },
      planReview: { planningStepId: "plan", gateStepId: "plan_gate", implementationStepId: "implement" },
      steps: {
        plan: { id: "plan", kind: "agent_turn", agent: "author", approval: "none", next: "plan_gate", modifiesRepo: false },
        plan_gate: { id: "plan_gate", kind: "agent_turn", agent: "none", approval: "discretionary", approvalFallback: "none", next: "implement" },
        implement: { id: "implement", kind: "agent_turn", agent: "author", approval: "none", next: "done" },
        done: { id: "done", kind: "terminal", agent: "none", approval: "none" }
      }
    };

    const restored = validateWorkflow(parse(serializeWorkflow(workflow)));

    expect(restored.planReview).toEqual(workflow.planReview);
    expect(restored.steps["plan_gate"]).toMatchObject({ approval: "discretionary", approvalFallback: "none" });
    expect(planReviewDeclaration({ planningStepId: "plan", gateStepId: "plan_gate", implementationStepId: "implement" }))
      .toEqual(workflow.planReview);
    expect(planReviewDeclaration({ planningStepId: "plan", gateStepId: "", implementationStepId: "implement" }))
      .toBeUndefined();
  });
});
