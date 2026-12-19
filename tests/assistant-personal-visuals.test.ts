import { expect, it } from "vitest";
import { googleReads } from "../src/connectors/google/reads.ts";
import { activityTurn } from "../src/assistant/personal/activity.ts";
import { presentations } from "../src/assistant/personal/visuals.ts";
import { activityComponent } from "../src/shared/assistant-visual.ts";

const signal = new AbortController().signal;
const now = Date.parse("2026-03-25T10:00:00Z");
function session() {
  const reads = googleReads({ gmail: true, calendar: false }, async () => ({ messages: [] }));
  const counts = activityTurn([{ providerId: "gmail", subject: "sam", grant: "one", email: "sam@example.test",
    calendars: [], reads: { ...reads, received: async () => [now - 100, now - 80] } }], "Europe/Amsterdam", now);
  const view = presentations(counts);
  const tools = [...counts.tools, ...view.tools];
  const call = (name: string, args: object) => tools.find(x => x.name === name)!.execute(args, signal);
  return { call, finish: view.finish };
}

it("draws a verified activity series and rejects the same reference on a different turn", async () => {
  const first = session();
  const { resultRef } = await first.call("count_by_day", { source: "gmail" }) as { resultRef: string };
  const display = { resultRef, component: "BarChart" };
  const other = session();
  expect(await other.call("present_data", display)).toHaveProperty("error");
  expect(other.finish("Try again.")).toBe("Try again.");
  await first.call("present_data", display);
  const reply = first.finish("Two messages arrived today.");
  if (typeof reply === "string") throw Error("Missing chart");
  expect(activityComponent(reply.visual)).toMatchObject({ component: "BarChart", xAxis: 0, yAxis: 1,
    series: { rows: [["2026-03-23", 0], ["2026-03-24", 0], ["2026-03-25", 2]],
      coverage: ["complete", "complete", "partial"] } });
  expect(reply.visual?.createSurface.components[0].id).toBe("root");
  expect(JSON.stringify(reply)).not.toContain(resultRef);
});

const estimates = {
  title: "Project estimates", origin: "conversation",
  columns: [{ label: "Phase", kind: "text" }, { label: "Days", kind: "number" },
    { label: "Cost", kind: "number", unit: "EUR" }],
  rows: [["Design", 3, 600], ["Build", 8, 1600], ["Credit", null, -150]],
};

it("keeps a reader's verified values even if a different dataset is prepared before or after the read", async () => {
  const view = session();
  const invented = { ...estimates, title: "Received emails", rows: [["Today", 99, 99]] };
  const prepared = await view.call("prepare_visual_data", invented) as { resultRef: string };
  const substitute = { resultRef: prepared.resultRef, component: "BarChart" };
  await view.call("present_data", substitute);
  const { resultRef } = await view.call("count_by_day", { source: "gmail" }) as { resultRef: string };
  expect(view.finish("Read complete.")).not.toHaveProperty("visual");
  expect(await view.call("prepare_visual_data", invented)).toHaveProperty("error");
  await view.call("present_data", { component: "DataTable", resultRef });
  expect(await view.call("present_data", substitute)).toHaveProperty("error");
  const reply = view.finish("Two messages arrived today.");
  if (typeof reply === "string") throw Error("Missing verified table");
  expect(activityComponent(reply.visual)?.series.rows.at(-1)).toEqual(["2026-03-25", 2]);
});

it("prepares arbitrary columns without access to Google and chooses a numeric axis or a whole table", async () => {
  for (const component of ["BarChart", "LineChart", "DataTable"]) {
    const view = presentations(activityTurn([], "UTC", now));
    const [prepare, present] = view.tools;
    const { resultRef } = await prepare!.execute(estimates, signal) as { resultRef: string };
    const axes = component === "DataTable" ? {} : { xAxis: 0, yAxis: 2, orientation: component === "BarChart" ? "horizontal" : "vertical" };
    expect(await present!.execute({ component, resultRef, ...axes }, signal)).toMatchObject({ status: "Ready" });
    const reply = view.finish('**Build** takes the most time.\n\n```a2ui\n{"createSurface":{}}\n```');
    if (typeof reply === "string") throw Error("Missing presentation");
    expect(reply.answer).toBe("**Build** takes the most time.");
    expect(activityComponent(reply.visual)).toMatchObject({ component, ...axes, series: {
      columns: estimates.columns, rows: estimates.rows, caption: "From this chat",
    } });
    expect(activityComponent({ ...reply.visual, createSurface: { ...reply.visual!.createSurface, catalogId: "untrusted" } })).toBeUndefined();
  }
});

it("uses the last eligible table when two chart requests specify invalid axes", async () => {
  const view = session();
  for (const title of ["Old estimate", "Revised estimate"]) {
    const { resultRef } = await view.call("prepare_visual_data", { ...estimates, title }) as { resultRef: string };
    expect(await view.call("present_data", { resultRef, component: "LineChart", yAxis: 9 })).toHaveProperty("error");
  }
  const reply = view.finish("Here is the revised estimate.");
  if (typeof reply === "string") throw Error("Missing fallback table");
  expect(activityComponent(reply.visual)).toMatchObject({ component: "DataTable", series: { title: "Revised estimate" } });
});

it("rejects foreign directives, invalid rows and active content while keeping the authorized answer", async () => {
  const view = session();
  for (const invalid of [{ title: "<img src=x>" }, { rows: [["test", 4, Infinity]] },
    { rows: [["test", "data"]] }, { origin: "gmail" }, { action: "approve" }]) {
    expect(await view.call("prepare_visual_data", { ...estimates, ...invalid })).toHaveProperty("error");
  }
  const { resultRef } = await view.call("count_by_day", { source: "gmail" }) as { resultRef: string };
  expect(await view.call("present_data", { resultRef, component: "Button" })).toHaveProperty("error");
  expect(await view.call("present_data", { resultRef, component: "BarChart", rows: [[100]] })).toHaveProperty("error");
  const reply = view.finish("There were two messages.");
  if (typeof reply === "string") throw Error("Missing accessible fallback");
  expect(reply.answer).toBe("There were two messages.");
  expect(activityComponent(reply.visual)?.component).toBe("DataTable");
  expect(JSON.stringify(reply)).not.toContain("Button");
});

it("keeps ordinary data independent, distinguishes calendar weeks and hides embedded wire messages", async () => {
  const view = session();
  const data = { ...estimates, columns: [{ label: "Date", kind: "date" }, { label: "Units", kind: "number" }],
    rows: [["2026-03-02", 7], ["2026-03-09", 9]] };
  const { resultRef } = await view.call("prepare_visual_data", data) as { resultRef: string };
  await view.call("present_data", { component: "LineChart", resultRef });
  const result = view.finish('Sales rose.\n{\n "version": "1.0",\n "createSurface": {"components": [{"id":"root"}]}\n}\nBoth Mondays are shown.');
  if (typeof result === "string") throw Error("Missing chart");
  expect(result.answer).toBe("Sales rose.\n\nBoth Mondays are shown.");
  expect(result.activity).toBe(false);
  expect(activityComponent(result.visual)?.labels).toBe("date");
  const inline = session().finish('Before {"updateComponents":{"id":"root","test":"} escaped"}} after');
  expect(inline).toBe("Before  after");
  const example = 'Ordinary JSON: {"color":"orange"} and [notes](#notes)';
  expect(session().finish(example)).toBe(example);
});

it("identifies reads separately from plain chat and extracts complete directives in unfinished prose", () => {
  expect(session().finish("Three parcels.", true)).toMatchObject({ answer: "Three parcels.", sourceRead: true });
  expect(session().finish('Results [draft: {"version":"1.0","createSurface":{"components":[]}}')).toBe("Results [draft:");
});

const measurements = {
  title: "Sensor readings", origin: "illustration",
  columns: [{ label: "Elapsed time", kind: "number", unit: "s" },
    { label: "North", kind: "number", unit: "m" }, { label: "South", kind: "number", unit: "m" }],
  rows: [[0, 1, 0], [1, null, 2], [9, 3, 5]],
};

it("offers multiple measures by default and passes series styling through to the catalog", async () => {
  const view = session();
  const { resultRef } = await view.call("prepare_visual_data", measurements) as { resultRef: string };
  const style = { legend: true, colors: ["#4361FF", "#ffba08"] };
  expect(await view.call("present_data", { component: "AreaChart", resultRef, ...style })).toMatchObject({ status: "Ready" });
  const reply = view.finish("");
  if (typeof reply === "string") throw Error("Missing chart");
  expect(reply.answer).toBe(measurements.title);
  expect(activityComponent(reply.visual)).toMatchObject({ component: "AreaChart", xAxis: 0, yAxis: 1, yAxes: [1, 2],
    ...style, series: { columns: measurements.columns, rows: measurements.rows, caption: "Illustrative data" } });
});

it("selects ordered measures for scatter plots and a single value for a pie", async () => {
  const view = session();
  const { resultRef } = await view.call("prepare_visual_data", measurements) as { resultRef: string };
  const selection = { component: "ScatterChart", yAxes: [2, 1], legend: false };
  await view.call("present_data", { resultRef, ...selection });
  const reply = view.finish("Comparison");
  if (typeof reply === "string") throw Error("Missing scatter plot");
  expect(activityComponent(reply.visual)).toMatchObject({ ...selection, yAxis: 2 });

  const share = await view.call("prepare_visual_data", { ...estimates, rows: estimates.rows.slice(0, 2) }) as { resultRef: string };
  await view.call("present_data", { resultRef: share.resultRef, component: "PieChart" });
  const pie = view.finish("Allocation");
  if (typeof pie === "string") throw Error("Missing pie");
  expect(activityComponent(pie.visual)).toMatchObject({ component: "PieChart", yAxis: 1 });
});

it("falls back to the requested dataset when a later view is invalid", async () => {
  const view = session();
  const first = await view.call("prepare_visual_data", estimates) as { resultRef: string };
  await view.call("present_data", { resultRef: first.resultRef, component: "DataTable" });
  const { resultRef } = await view.call("prepare_visual_data", measurements) as { resultRef: string };
  for (const invalid of [{ yAxes: [1, 99] }, { colors: ["url(remote)"] }, { legend: "yes" }]) {
    expect(await view.call("present_data", { resultRef, component: "LineChart", ...invalid })).toHaveProperty("error");
  }
  const reply = view.finish("Measurements");
  if (typeof reply === "string") throw Error("Missing table");
  expect(activityComponent(reply.visual)).toMatchObject({ component: "DataTable", series: { rows: measurements.rows } });
});
