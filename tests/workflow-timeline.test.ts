import { describe, expect, it } from "vitest";

import { timelineEntries } from "../src/ui/features/tasks/detail/workflow/panel/activity.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

function task(overrides: Partial<HarnessTask>): HarnessTask {
  return {
    id: "t1",
    title: "T",
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("ticket timeline", () => {
  it("does not report the workflow completed when the step failed", () => {
    const entries = timelineEntries(task({
      completedAt: "2026-01-01T00:05:00.000Z",
      blockedReason: "This implementation attempt did not produce a new revision on the expected branch."
    }));
    expect(entries.map((entry) => entry.title)).not.toContain("Workflow completed");
  });

  it("reports the workflow completed once it resolves as completed", () => {
    const entries = timelineEntries(task({ completedAt: "2026-01-01T00:05:00.000Z", resolution: "completed" }));
    expect(entries.map((entry) => entry.title)).toContain("Workflow completed");
  });
});
