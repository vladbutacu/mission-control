import { describe, expect, it } from "vitest";
import { closePane, initialPanes, selectPane, swapPanes, ticketFrameUrl } from "../src/ui/features/tasks/detail/panes-state.ts";

describe("ticket panes", () => {
  it("keeps distinct ticket identities even when titles match", () => {
    const initial = initialPanes("project-a-ticket");
    const paired = selectPane(initial, "project-b-ticket");
    expect(paired).toEqual({ first: "project-a-ticket", second: "project-b-ticket", active: "second" });
    expect(selectPane(paired, "project-a-ticket").active).toBe("first");
    expect(swapPanes(paired)).toEqual({ first: "project-b-ticket", second: "project-a-ticket", active: "first" });
  });

  it("detaches only the closed ticket and retains the other identity", () => {
    const paired = selectPane(initialPanes("a"), "b");
    expect(closePane(paired, "first")).toEqual(initialPanes("b"));
    expect(closePane(paired, "second")).toEqual(initialPanes("a"));
  });

  it("encodes the ticket identity in an isolated frame URL", () => {
    expect(ticketFrameUrl("a/b")).toBe("/?ticketPane=1#/task/a%2Fb");
  });
});
