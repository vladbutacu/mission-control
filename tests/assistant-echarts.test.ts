import { expect, it } from "vitest";
import { init } from "echarts/core";
import { chartOptions } from "../src/ui/features/assistant/viewer/activity-options.ts";
import type { ActivityComponent, VisualDataset } from "../src/shared/assistant-visual.ts";

const view: ActivityComponent = {
  id: "root", component: "LineChart", xAxis: 0, yAxis: 1, orientation: "vertical", labels: "value",
  series: {
    title: "Temperature conversion",
    columns: [{ label: "Celsius", kind: "number", unit: "°C" }, { label: "Fahrenheit", kind: "number", unit: "°F" }],
    rows: [[-40, -40], [0, 32], [10, 50], [100, 212]],
  },
};

it("uses proportional intervals and labels both axes and the series", () => {
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 610, height: 340 });
  try {
    chart.setOption(chartOptions(view, 610, false));
    const x = (n: number) => chart.convertToPixel({ xAxisIndex: 0 }, n) as number;
    expect((x(100) - x(10)) / (x(10) - x(0))).toBeCloseTo(9);
    const svg = chart.renderToSVGString();
    expect(svg).toContain("Celsius (°C)");
    expect(svg.match(/Fahrenheit \(°F\)/g)?.length).toBeGreaterThanOrEqual(2);
  } finally { chart.dispose(); }
});

it("falls back to the data table when coordinate arithmetic would overflow", () => {
  const series = { ...view.series, rows: [[0, -Number.MAX_VALUE], [1, Number.MAX_VALUE]] };
  expect(() => chartOptions({ ...view, series }, 400, false)).toThrow(RangeError);
});

it("keeps multi-year dates unambiguous and puts negative horizontal bars left of zero", () => {
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 640, height: 360 });
  const series: VisualDataset = {
    title: "Budget", columns: [{ label: "Date", kind: "date" }, { label: "Change", kind: "number", unit: "EUR" }],
    rows: [["2026-01-02", -2], ["2027-01-02", 3], ["2027-01-03", 0]],
  };
  try {
    chart.setOption(chartOptions({ ...view, component: "BarChart", orientation: "horizontal", series, labels: "weekday" }, 640, true));
    const x = (n: number) => chart.convertToPixel({ xAxisIndex: 0 }, n) as number;
    expect(x(-2)).toBeLessThan(x(0));
    expect(x(0)).toBeLessThan(x(3));
    const svg = chart.renderToSVGString();
    expect(svg).toContain("2026");
    expect(svg).toContain("2027");
  } finally { chart.dispose(); }
});

it("preserves gaps, zeroes, signed values, labels and separate series", () => {
  const series: VisualDataset = {
    title: "Stock", columns: [{ label: "Day", kind: "date" }, { label: "Orders", kind: "number" }, { label: "Returns", kind: "number" }],
    rows: [["2026-12-14", 5, 3], ["2026-12-15", null, -2], ["2026-12-16", 0, 0]],
  };
  const color = ["#4466bb", "#00ccaa"];
  const options = chartOptions({ ...view, series, yAxes: [1, 2], colors: color, labels: "weekday" }, 320, false);
  const [a, b, c] = series.rows.map(row => Date.parse(String(row[0])));
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 610, height: 340 });
  try {
    chart.setOption(options);
    const svg = chart.renderToSVGString();
    for (const label of ["Mon", "Tue", "Wed"]) expect(svg.match(new RegExp(label, "g"))).toHaveLength(1);
    const single = { ...series, rows: series.rows.slice(0, 1) };
    chart.setOption(chartOptions({ ...view, series: single, labels: "weekday" }, 320, false), { notMerge: true });
    expect(chart.renderToSVGString()).toContain("Mon");
  } finally { chart.dispose(); }
  expect(options).toMatchObject({
    legend: { show: true }, color, xAxis: { type: "time" },
    series: [
      { name: "Orders", data: [[a, 5], [b, null], [c, 0]], connectNulls: false },
      { name: "Returns", data: [[a, 3], [b, -2], [c, 0]] },
    ],
  });
});

it.each(["PieChart", "AreaChart", "ScatterChart"] as const)("renders %s with an optional legend", component => {
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 290, height: 320 });
  try {
    const series: VisualDataset = {
      title: "Budget", columns: [{ label: "Phase", kind: "text" }, { label: "Cost", kind: "number", unit: "EUR" }],
      rows: [["Research", 12], ["Assembly", 8], ["Delivery", 3]],
    };
    const options = chartOptions({ ...view, component, series, legend: false }, 290, false);
    expect(options).toMatchObject({ legend: { show: false } });
    chart.setOption(options);
    const svg = chart.renderToSVGString();
    expect(svg).toContain("<path");
    expect(svg).not.toMatch(/NaN|Infinity/);
  } finally { chart.dispose(); }
});

it("orders irregular dates and numeric lines without changing the table", () => {
  const chart = init(null, null, { renderer: "svg", ssr: true, width: 640, height: 360 });
  const series: VisualDataset = {
    title: "Budget", columns: [{ label: "Date", kind: "date" }, { label: "Cost", kind: "number" }],
    rows: [["2026-03-10", 50], ["2026-03-01", 20], ["2026-03-02", 10]],
  };
  const [a, b, c] = ["2026-03-01", "2026-03-02", "2026-03-10"].map(Date.parse) as [number, number, number];
  try {
    const options = chartOptions({ ...view, series, labels: "date" }, 640, false);
    expect(options).toMatchObject({ xAxis: { type: "time", minInterval: 86400000 },
      series: [{ data: [[a, 20], [b, 10], [c, 50]] }] });
    expect(series.rows[0]).toEqual(["2026-03-10", 50]);
    chart.setOption(options);
    const x = (n: number) => chart.convertToPixel({ xAxisIndex: 0 }, n) as number;
    expect((x(c) - x(b)) / (x(b) - x(a))).toBeCloseTo(8);
    const reversed = { ...view.series, rows: [...view.series.rows].reverse() };
    expect(chartOptions({ ...view, series: reversed }, 480, true)).toMatchObject({ series: [{ data: view.series.rows }] });
  } finally { chart.dispose(); }
});
