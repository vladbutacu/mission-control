import { describe, expect, it, vi } from "vitest";
import { runCheckPlan, timeoutOnly } from "../src/core/review/checks.ts";
import { runShell } from "../src/core/worktrees/worktrees.ts";

vi.mock("../src/core/worktrees/worktrees.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../src/core/worktrees/worktrees.ts")>(),
  runShell: vi.fn()
}));

describe("check timeout evidence", () => {
  it("only identifies actual executor timeouts when every failed check timed out", async () => {
    vi.mocked(runShell)
      .mockResolvedValueOnce({ exitCode: 124, output: "timeout", timedOut: true })
      .mockResolvedValueOnce({ exitCode: 124, output: "timeout" })
      .mockResolvedValueOnce({ exitCode: 0, output: "" });
    const plan = { source: "checks.yml" as const, maxRounds: 1, checks: [
      { name: "test", command: "test", available: true },
      { name: "types", command: "types", available: true },
      { name: "lint", command: "lint", available: true }
    ] };
    const mixed = await runCheckPlan(plan, "/tmp");
    expect(mixed.results[0]?.timedOut).toBe(true);
    expect(mixed.results[1]?.timedOut).toBeUndefined();
    expect(timeoutOnly(mixed)).toBe(false);
    expect(timeoutOnly({ ...mixed, results: mixed.results.filter(r => r.name !== "types") })).toBe(true);
    expect(timeoutOnly({ ...mixed, results: [] })).toBe(false);
  });
});
