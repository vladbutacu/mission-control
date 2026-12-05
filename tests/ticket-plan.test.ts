import { describe, expect, it } from "vitest";

import { unwrapPlanContent } from "../src/core/prompts/plan-markers.ts";
import { splitIntakeRationale, joinIntakeRationale } from "../src/core/intake/rationale.ts";
import { planParts } from "../src/ui/features/tasks/detail/workflow/panel/plan-text.ts";
import { parsePlanningOutcome } from "../src/daemon/planning-completion.ts";

const WRAPPED = [
  "```markdown",
  "<proposed_plan>",
  "# Match open issues",
  "",
  "## Summary",
  "Import only open issues. Bind each one by host and owner/name.",
  "",
  "## Changes",
  "1. **Importer.** Skip every issue whose state is not open.",
  "2. **Matching.** Compare host and owner/name.",
  "3. **No match.** Notify once per repository.",
  "4. **Tests.** Cover closed and renamed.",
  "5. **Docs.** Update the guide.",
  "",
  "## Out of scope",
  "- Cloning the repository.",
  "</proposed_plan>",
  "```"
].join("\n");

describe("ticket plan text", () => {
  it("strips the code fence and the proposed_plan tags", () => {
    const body = unwrapPlanContent(WRAPPED);
    expect(body).not.toContain("```");
    expect(body).not.toContain("proposed_plan");
    expect(body.startsWith("# Match open issues")).toBe(true);
    expect(unwrapPlanContent("plain\ntext")).toBe("plain\ntext");
  });

  it("stores a structured plan outcome without its wrapper", () => {
    const reply = JSON.stringify({ outcome: "plan", content: WRAPPED, references: ["src/a.ts"], scope: "unchanged", openDecision: null });
    const outcome = parsePlanningOutcome(reply);
    expect(outcome.kind).toBe("plan");
    if (outcome.kind === "plan") expect(outcome.content).not.toMatch(/```|proposed_plan/);
  });

  it("takes the title, a one-line summary and four short changes from the plan's own sections", () => {
    const parts = planParts(WRAPPED);
    expect(parts.title).toBe("Match open issues");
    expect(parts.summary).toBe("Import only open issues.");
    expect(parts.changes).toHaveLength(4);
    expect(parts.changes[0]).toBe("Importer. Skip every issue whose state is not open.");
    expect(parts.changes.join(" ")).not.toContain("Cloning");
    expect(parts.body).not.toContain("# Match open issues");
  });

  it("falls back to the first paragraph and the first list when the plan has no such headings", () => {
    const parts = planParts("Fix the cache key.\n\n- Hash the path\n- Add a test\nReferences: a.ts");
    expect(parts.title).toBeNull();
    expect(parts.summary).toBe("Fix the cache key.");
    expect(parts.changes).toEqual(["Hash the path", "Add a test"]);
  });

  it("returns nothing to summarise for an empty plan", () => {
    expect(planParts("")).toMatchObject({ summary: null, changes: [] });
  });
});

describe("ticket request and rationale", () => {
  it("splits the stored description into the request and the intake rationale", () => {
    const stored = joinIntakeRationale("Add a limit.\n\n---\nnot a rationale", "It touches one module.");
    expect(splitIntakeRationale(stored)).toEqual({ request: "Add a limit.\n\n---\nnot a rationale", rationale: "It touches one module." });
  });

  it("passes a description without a rationale through", () => {
    expect(splitIntakeRationale(" Plain request ")).toEqual({ request: "Plain request", rationale: null });
  });
});
