import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { BlockedRouting } from "../src/ui/features/tasks/detail/workflow/panel/blocked-routing.tsx";

describe("routing controls", () => {
  it("only offers a reasoning exception for an eligible quality shortfall", () => {
    const props = { taskId: "task", stepId: "plan", onChanged() {}, blocked: {
      reason: "Read-only execution unavailable", alternatives: []
    } };
    expect(renderToString(h(BlockedRouting, props))).not.toContain("Use for this stage");
    const html = renderToString(h(BlockedRouting, { ...props, blocked: {
      reason: "Advanced reasoning requested", allowQualityException: true,
      alternatives: [{ toolId: "codex", modelPoolId: "standard" }]
    } }));
    expect(html).toContain("Use for this stage");
    expect(html).toContain("standard");
  });
});
