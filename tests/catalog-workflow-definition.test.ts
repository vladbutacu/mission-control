import { describe, expect, it } from "vitest";
import { addStep, changeKind, emptyWorkflow, patchStep, removeStep } from "../src/ui/features/workflows/definition.ts";

describe("catalog workflow definition edits (stage dialogs)", () => {
  it("adds a step before the terminal, or splices it after an anchor with a linear next", () => {
    const base = emptyWorkflow();
    const appended = addStep(base);
    expect(appended.id).toBe("step-1");
    expect(appended.def.steps["step-1"]).toMatchObject({ kind: "agent_turn", next: "done" });
    const spliced = addStep(base, "start");
    expect(spliced.def.steps["start"]?.next).toBe("step-1");
    expect(spliced.def.steps["step-1"]?.next).toBe("done");
    expect(base.steps["start"]?.next).toBe("done"); // input untouched
  });

  it("removes a step with every edge that points at it and moves the start if needed", () => {
    const def = emptyWorkflow();
    def.steps["start"] = { ...def.steps["start"]!, branch: { failed: "done", passed: "done" } };
    const next = removeStep(def, "done");
    expect(next.steps["done"]).toBeUndefined();
    expect(next.steps["start"]?.next).toBeUndefined();
    expect(next.steps["start"]?.branch).toBeUndefined();
    expect(def.steps["start"]?.branch).toEqual({ failed: "done", passed: "done" }); // input untouched
    expect(removeStep(def, "start").initial).toBe("done");
  });

  it("patch clears fields set to undefined; terminal kind drops edges", () => {
    const def = patchStep(emptyWorkflow(), "start", { effort: "high", skill: undefined });
    expect(def.steps["start"]?.effort).toBe("high");
    expect(patchStep(def, "start", { effort: undefined }).steps["start"]).not.toHaveProperty("effort");
    expect(changeKind(def, "start", "terminal").steps["start"]).not.toHaveProperty("next");
  });
});
