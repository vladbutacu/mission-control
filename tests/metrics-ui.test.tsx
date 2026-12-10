import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { expect, it } from "vitest";
import { metricsReport } from "../src/core/metrics/report.ts";
import { MetricsView } from "../src/ui/features/metrics/view.tsx";
import { parseViewName } from "../src/ui/app/state.ts";

it("registers Metrics and distinguishes an empty history from missing usage", () => {
  expect(parseViewName("metrics")).toBe("metrics");
  const query = { from: "2026-10-10", to: "2026-10-11", tz: "UTC" };
  const empty = metricsReport([], [], new Map(), query);
  expect(renderToString(h(MetricsView, { report: empty, query }))).toContain("No runs yet");
  const report = metricsReport([{ id: "r", taskId: "t", taskTitle: "Example", status: "completed",
    agent: "codex", modelPoolId: "example-model", startedAt: "2026-10-10T11:00:00Z", artifacts: [] }], [], new Map(), query);
  const html = renderToString(h(MetricsView, { report, query }));
  expect(html).toContain("example-model");
  expect(html).toContain("First review passed");
  expect(html).not.toContain("$0.00");
});
