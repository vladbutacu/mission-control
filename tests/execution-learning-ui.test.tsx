import { describe, expect, it } from "vitest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { DeliveryLearning } from "../src/ui/features/metrics/delivery-learning.tsx";

describe("delivery learning metrics", () => {
  it("shows missing coverage without presenting unknown cost or time as zero", () => {
    const html = renderToString(h(DeliveryLearning, {
      learning: {
        outcomes: { completed: 4, accepted: 2, priced: 0, averageCost: null, timed: 0, averageElapsedMs: null },
        patterns: [], cohorts: [], evidence: { operatorInterventions: 0, verificationFailures: 0 }
      } as Parameters<typeof DeliveryLearning>[0]["learning"]
    }));
    expect(html).toContain("2 accepted · 4 completed tasks");
    expect(html).toContain("0/2 priced");
    expect(html).toContain("0/2 timed");
    expect(html).not.toContain("Repeated failures");
  });
});
