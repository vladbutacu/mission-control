// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.js";
import type { ActivitySurface, ActivityComponent } from "../src/shared/assistant-visual.ts";

const root = document.createElement("main");
afterEach(() => render(null, root));

const series = {
  title: "Project estimates", columns: [{ label: "Phase", kind: "text" }, { label: "Cost", kind: "number", unit: "EUR" }],
  rows: [["Research", -2], ["Prototype", 3.5], ["Launch", 0]],
} satisfies ActivityComponent["series"];

async function display(overrides: Partial<ActivityComponent>, catalogId = "urn:mission-control:sam:activity:1") {
  const visual = {
    version: "1.0", createSurface: { surfaceId: "c2d01b72-2cde-4e06-b5c9-134e0c48d54c", catalogId, components: [{
      id: "root", component: "BarChart", xAxis: 0, yAxis: 1, labels: "value", orientation: "vertical", series, ...overrides,
    }] },
  } as ActivitySurface;
  await act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision: 1, turns: [{ id: "one", text: "Chart", answer: "**Approved** figures", visual, answeredAt: 12345 }] },
    send: async () => {}, clearChat: async () => undefined,
  }), root));
  // The first import renders the validated surface. Its effect starts the chart import.
  await act(() => vi.dynamicImportSettled());
  await act(() => vi.dynamicImportSettled());
}

it("replays generic data with Markdown and an accessible table before reply controls", async () => {
  await display({ orientation: "horizontal" });
  expect(root.querySelector(".reply-body strong")?.textContent).toBe("Approved");
  expect(root.querySelector(".activity-plot")).toBeTruthy();
  const figure = root.querySelector(".activity-visual")!;
  expect(figure.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Project estimates");
  expect(figure.querySelector("table")?.textContent).toContain("Prototype");
  expect(figure.querySelector("summary")?.textContent).toBe("View data table");
  expect(figure.querySelector("table")?.getAttribute("aria-label")).toBe("Project estimates");
  expect(figure.querySelector("table")?.textContent).toContain("EUR");
  expect(figure.querySelector("table")?.textContent).toContain("3.5");
  expect(figure.nextElementSibling?.querySelector("time")).toBeTruthy();
  expect(figure.nextElementSibling?.querySelector('[aria-label="Copy reply"]')).toBeTruthy();
  await display({ component: "DataTable", yAxis: 0 });
  expect(root.querySelector(".activity-visual details")).toBeNull();
  expect(root.querySelectorAll(".activity-visual tbody tr")).toHaveLength(3);
  await display({}, "https://invalid.invalid/catalog");
  expect(root.querySelector(".activity-visual")).toBeNull();
  expect(root.textContent).toContain("Approved figures");
  expect(root.textContent).not.toContain("invalid.invalid");
});

it("shows daily coverage and actual dates for an interrupted time series", async () => {
  await display({ component: "LineChart", labels: "weekday", series: {
    title: "Daily volume", caption: "March 23 to 26, 2026 · Europe/Amsterdam",
    columns: [{ label: "Day", kind: "date" }, { label: "Volume", kind: "number", unit: "units" }],
    rows: [["2026-03-23", 2], ["2026-03-24", null], ["2026-03-25", 0], ["2026-03-26", null]],
    coverage: ["complete", "unavailable", "complete", "partial"],
  } });
  expect(root.querySelector(".activity-plot")).toBeTruthy();
  const figure = root.querySelector(".activity-visual")!;
  expect(figure.textContent).toContain("Europe/Amsterdam");
  expect(figure.textContent).toContain("None so far");
  expect(figure.textContent).toContain("Unavailable");
  expect(figure.textContent).toContain("Partial");
  expect(figure.querySelector("tbody")?.textContent).toContain("0Complete");
  expect(figure.querySelector("time")?.getAttribute("datetime")).toBe("2026-03-23");
});

it("retains the exact table if the chart module cannot load", async () => {
  vi.doMock("../src/ui/features/assistant/viewer/activity-plot.js", () => { throw Error("offline"); });
  try {
    await display({ series: { ...series, rows: [["A", Number.MAX_VALUE], ["B", -Number.MAX_VALUE]] } });
    expect(root.querySelector("table")).toBeTruthy();
    expect(root.querySelector("details")).toBeNull();
    expect(root.querySelectorAll("td.number")).toHaveLength(2);
    expect(root.querySelector("table")?.textContent).toContain(String(-Number.MAX_VALUE));
    expect(root.querySelector("th.number")?.textContent).toBe("Cost (EUR)");
  } finally { vi.doUnmock("../src/ui/features/assistant/viewer/activity-plot.js"); }
});

it("keeps literal table data readable when the A2UI module is offline", async () => {
  vi.doMock("../src/shared/assistant-visual.js", () => { throw Error("offline"); });
  try {
    await display({});
    expect(root.querySelector("table")?.textContent).toContain("Prototype");
    expect(root.querySelector("details")).toBeNull();
  } finally { vi.doUnmock("../src/shared/assistant-visual.js"); }
});
