import { describe, expect, it } from "vitest";
import { isMemoryPage } from "../src/ui/features/memory/match.ts";

const note = { id: "opaque", revision: 1, title: "Plan", projectId: "project", slug: "docs/Plan" };

describe("project note identity", () => {
  it("recognizes authored summaries and memory hits", () => {
    expect(isMemoryPage(note)).toBe(true);
    expect(isMemoryPage({ ...note, sourceType: "memory" })).toBe(true);
  });

  it.each(["task", "run", "run-artifact", "proposal", "file"])("rejects %s even with a slug", (sourceType) => {
    expect(isMemoryPage({ ...note, sourceType })).toBe(false);
  });

  it("never derives a slug from a path or an id", () => {
    const row = { ...note, sourceType: "memory", id: "memory:docs/Plan", path: "memory/pages/docs/Plan.md", slug: "" };
    expect(isMemoryPage(row)).toBe(false);
  });

  it.each([{ projectId: "" }, { id: "" }, { revision: 0 }, { revision: 1.5 }])("requires complete identity %o", invalid => {
    expect(isMemoryPage({ ...note, ...invalid })).toBe(false);
  });
});
