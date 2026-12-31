import { describe, expect, it } from "vitest";
import { canRetryPressureCheckpoint, isResourcePressure } from "../src/core/review/resource-pressure.ts";

describe("temporary resource pressure", () => {
  it("requires independently observed load", () => {
    expect(isResourcePressure(20, 10)).toBe(true);
    expect(isResourcePressure(19, 10)).toBe(false);
    expect(isResourcePressure(Number.NaN, 10)).toBe(false);
    expect(isResourcePressure(50, 0)).toBe(false);
  });

  it("retries each checkpoint once", () => {
    expect(canRetryPressureCheckpoint("a", [])).toBe(true);
    expect(canRetryPressureCheckpoint("a", ["a"])).toBe(false);
    expect(canRetryPressureCheckpoint("b", ["a"])).toBe(true);
  });
});

it("does not copy sensitive verification commands into retry state or messages", async () => {
  const { parseSteeringResult } = await import("../src/daemon/steering-result.ts");
  for (const name of ["npm test --token=example", "npm test --password example"]) {
    const reply = parseSteeringResult(JSON.stringify({
      outcome: "verification_deferred", checks: [{ name, status: "timed_out" }]
    }));
    expect(reply.outcome?.kind).not.toBe("verification_deferred");
    expect(reply.replyBody).not.toContain("example");
  }
});
