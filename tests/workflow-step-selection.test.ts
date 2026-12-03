import { describe, expect, it } from "vitest";

import { resolveWorkflowStepId } from "../src/ui/features/workflows/step-selection.ts";

describe("workflow step selection", () => {
  it("keeps the selection when it belongs to the current workflow", () => {
    expect(resolveWorkflowStepId(["investigate", "review"], "review")).toBe("review");
  });

  it("falls back immediately when the prior selection is absent", () => {
    expect(resolveWorkflowStepId(["investigate", "review"], "plan")).toBe("investigate");
  });

  it("returns no selection when the workflow has no editable steps", () => {
    expect(resolveWorkflowStepId([], "plan")).toBe("");
  });
});
