import { CreateSurfaceMessageSchema, MessageProcessor } from "@a2ui/web_core/v1_0";
import { expect, it, vi } from "vitest";
import { activityComponent, createActivitySurface } from "../src/shared/assistant-visual.ts";

const chart = {
  id: "root", component: "LineChart", xAxis: 0, yAxis: 1, labels: "value", orientation: "vertical",
  legend: true, colors: ["#3166ac"],
  series: { title: "Conversion", columns: [
    { label: "Celsius", kind: "number", unit: "°C" }, { label: "Fahrenheit", kind: "number", unit: "°F" },
  ], rows: [[0, 32], [10, 50], [100, 212]] },
};

it("processes a saved numeric chart through the official A2UI catalog", () => {
  const visual = createActivitySurface(chart);
  expect(CreateSurfaceMessageSchema.parse(visual)).toEqual(visual);
  const process = vi.spyOn(MessageProcessor.prototype, "processMessages");
  try {
    expect(activityComponent(JSON.parse(JSON.stringify(visual)))).toEqual(chart);
    expect(process).toHaveBeenCalled();
  } finally { process.mockRestore(); }
});

it("rejects unknown rendering options and invalid data references", () => {
  for (const invalid of [{ formatter: "code" }, { colors: ["url(example)"] }, { yAxes: [1, 4] },
    { yAxes: [1, 1] }, { component: "Image" }, { labels: "date" }, { component: "PieChart", yAxes: [1, 0] }]) {
    expect(createActivitySurface({ ...chart, ...invalid })).toBeUndefined();
  }
});
