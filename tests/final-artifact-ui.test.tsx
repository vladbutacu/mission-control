import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { FinalArtifactPanel } from "../src/ui/features/tasks/detail/workflow/panel/final-artifact.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

function task(overrides: Partial<HarnessTask> = {}): HarnessTask {
  return {
    id: "task-1", title: "Brief", description: "", agent: "codex", source: "manual",
    links: [], targets: [], messages: [], createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-11-30T00:00:00.000Z",
    artifactHandoff: { version: 4, runId: "run-4", stepId: "draft", file: "summary.md", status: "pending", createdAt: "2026-11-30T00:00:00.000Z" },
    resolution: "completed", completedAt: "2026-11-30T00:01:00.000Z", ...overrides
  };
}

describe("final artifact review panel", () => {
  it("identifies the exact deliverable version and offers acknowledgement only for terminal work", () => {
    const html = renderToString(h(FinalArtifactPanel, { task: task() }));
    expect(html).toContain("Deliverable version 4");
    expect(html).toContain("Review the saved deliverable");
    expect(html).toContain("Acknowledge version 4");

    const reopened = renderToString(h(FinalArtifactPanel, { task: task({ resolution: undefined, completedAt: undefined }) }));
    expect(reopened).toBe("");
  });
});
