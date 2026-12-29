import { describe, expect, it } from "vitest";
import { backlogReadiness, integrationNotes, orderBacklog } from "../src/connectors/issue-readiness.ts";

const issue = (id: string, blockers: Array<{ id: string; state: "open" | "closed" | "inaccessible" }> = []) => ({
  provider: "github" as const, id, url: `https://github.com/acme/demo/issues/${id}`,
  dependencies: { complete: true, blockers, blocking: [] }
});

describe("issue readiness", () => {
  it("holds open, inaccessible, incomplete and cyclic dependencies without treating integration notes as blockers", () => {
    expect(backlogReadiness(issue("1", [{ id: "2", state: "open" }])).readiness).toBe("blocked");
    expect(backlogReadiness(issue("1", [{ id: "2", state: "closed" }])).readiness).toBe("ready");
    expect(backlogReadiness(issue("1", [{ id: "", state: "inaccessible" }])).readiness).toBe("unverified");
    expect(backlogReadiness({ ...issue("1"), dependencies: { complete: false, blockers: [], blocking: [] } }).readiness).toBe("unverified");
    expect(backlogReadiness(issue("1", [{ id: "1", state: "open" }])).readiness).toBe("blocked");
    expect(integrationNotes("## Integrate after\n\n- #125 verifies delivery.\n\n## Other\n#126")).toEqual(["- #125 verifies delivery."]);
  });

  it("orders ready work by explicit priority, open dependents and stable input order", () => {
    const rows = [
      { id: "a", ...backlogReadiness({ ...issue("1"), labels: ["P3"] }) },
      { id: "b", ...backlogReadiness({ ...issue("2"), labels: ["P1"] }) },
      { id: "c", ...backlogReadiness({ ...issue("3"), labels: ["P1"], dependencies: {
        complete: true, blockers: [], blocking: [{ id: "4", state: "open" }]
      } }) },
      { id: "d", ...backlogReadiness({ ...issue("4"), labels: ["P1", "P2"] }) }
    ];
    expect(orderBacklog(rows).map(row => row.id)).toEqual(["c", "b", "a", "d"]);
  });
});
