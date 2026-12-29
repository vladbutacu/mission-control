import { DeliveryLearning } from "./delivery-learning.js";
import { ui } from "@ui/app/state.js";
import { dimensions, type Dimension, type MetricsReport, type MetricsQuery } from "../../../core/metrics/report.ts";
import { labels, primary, sections, value, format, hint, money, type Metric } from "./values.js";
import { Trend } from "./trend.js";
import type { ExecutionLearning } from "../../../shared/execution-learning.ts";

const names: Record<Dimension, string> = {
  model: "Model", project: "Project", provider: "Provider", harness: "Harness", class: "Class",
  complexity: "Complexity", effort: "Effort", step: "Step", workflow: "Workflow", status: "Status", billing: "Billing"
};
const plurals: Partial<Record<Dimension, string>> = {
  billing: "billing types", class: "classes", status: "statuses", harness: "harnesses"
};

function day(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function dateRange(range: string) {
  const start = new Date();
  const to = day(start);
  start.setDate(start.getDate() - Number(range) + 1);
  return { range, from: day(start), to };
}

export function change(patch: MetricsQuery, reset = false) {
  const params = new URLSearchParams(reset ? "" : location.hash.split("?")[1]);
  if (!("offset" in patch)) {
    for (const key of ["value", "bucket", "offset"]) params.delete(key);
  }
  for (const [key, val] of Object.entries(patch)) {
    if (val) params.set(key, val);
    else params.delete(key);
  }
  location.hash = "#/metrics" + (params.size ? "?" + params : "");
}

function projectName(id: string) {
  return ui.data?.projects?.find(p => p.id === id)?.name ?? id;
}

type Props = { report: MetricsReport & { learning?: ExecutionLearning | null }; query: MetricsQuery };
function Filters({ report, query }: Props) {
  const extra = dimensions.slice(2);
  const active = extra.filter(key => query[key]).length;
  function filter(key: Dimension) {
    const options = report.options[key] ?? [];
    const selected = query[key] ?? "";
    return <select key={key} class="select" aria-label={names[key]} value={selected}
      onChange={e => change({ [key]: e.currentTarget.value })}>
      <option value="">All {plurals[key] ?? names[key].toLowerCase() + "s"}</option>
      {[...new Set([...options, selected])].filter(Boolean).map(id =>
        <option key={id} value={id}>{key === "project" ? projectName(id) : id}</option>)}
    </select>;
  }
  const range = query["range"] ?? "custom";
  return <div class="metrics-filters">
    <div class="metrics-row">
      {filter("project")}{filter("model")}
      <select class="select" aria-label="Date range" value={range}
        onChange={e => change(e.currentTarget.value === "custom" ? { range: "custom", from: query["from"]!, to: query["to"]! } :
          { range: e.currentTarget.value, from: "", to: "" })}>
        {[7, 30, 90].map(n => <option key={n} value={n}>Last {n} days</option>)}
        <option value="custom">Custom dates</option>
      </select>
      <button class="btn btn-ghost" onClick={() => change({}, true)}>Reset</button>
    </div>
    {range === "custom" && <div class="metrics-row">{["from", "to"].map(key =>
      <label key={key}>{key === "from" ? "From" : "To"} <input class="input" type="date"
        value={query[key]} onChange={e => { if (e.currentTarget.value) change({ [key]: e.currentTarget.value }); }} /></label>)}</div>}
    <details open={active > 0 || undefined}><summary>More filters{active ? " (" + active + ")" : ""}</summary>
      <div class="metrics-row">{extra.map(filter)}</div>
    </details>
  </div>;
}

function Comparison({ report, query }: Props) {
  const section = Object.hasOwn(sections, query["tab"] ?? "") ? query["tab"]! : "Quality";
  const keys = sections[section]!;
  const sort = keys.find(k => k === query["sort"]) ?? "runs";
  const asc = query["asc"] === "1";
  const rows = [...report.grouped].sort((a, b) => {
    const x = value(a, sort), y = value(b, sort);
    if (x === y) return a.label.localeCompare(b.label);
    if (x === null || y === null) return x === null ? 1 : -1;
    return asc ? x - y : y - x;
  });
  const { completion } = report;
  return <section class="metrics-panel">
    <div class="metrics-row">
      <label>Group by <select class="select" value={report.group} onChange={e => change({ group: e.currentTarget.value })}>
        {dimensions.map(key => <option key={key} value={key}>{names[key]}</option>)}
      </select></label>
      <div class="metrics-tabs">{Object.keys(sections).map(tab =>
        <button key={tab} aria-pressed={tab === section} onClick={() => change({ tab, sort: "", asc: "" })}>{tab}</button>)}</div>
    </div>
    {section === "Cost" && <div class="metrics-cost">{completion ?
      <>Metered spend per completion · <b>{completion.average === null ? "—" : money(completion.average)}</b>
        {" · "}{completion.covered}/{completion.completed} completed tasks priced</> :
      "Clear run filters to see spend per completed task."}</div>}
    <div class="metrics-scroll" tabIndex={0} role="region" aria-label="Run comparison">
      <table><thead><tr><th>{names[report.group]}</th>{keys.map(key =>
        <th key={key} aria-sort={key === sort ? asc ? "ascending" : "descending" : "none"}>
          <button onClick={() => change({ sort: key, asc: key === sort && !asc ? "1" : "" })}>
            {labels[key]}{key === sort ? asc ? " ↑" : " ↓" : ""}</button>
        </th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.label}>
          <td><button title="View runs" onClick={() => change({ value: row.label })}>{report.group === "project" ? projectName(row.label) : row.label}</button></td>
          {keys.map(key => <td key={key}>{format(value(row, key), key)}
            {key !== "runs" && hint(row, key) && <small>{hint(row, key)}</small>}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
}

function Details({ report, query }: Props) {
  const offset = Number(query["offset"] ?? 0);
  const label = query["value"] ?? query["bucket"] ?? "";
  return <section class="metrics-panel">
    <div class="metrics-row"><h2>{report.group === "project" ? projectName(label) : label} · {report.matches} runs</h2>
      <button class="btn" onClick={() => change({})}>Close</button></div>
    {report.rows.map(row => <div class="metrics-detail" key={row.id}>
      <div>{row.task ? <button onClick={async () => {
        const { navigate } = await import("@ui/app/router.js");
        navigate("task", row.task);
      }}>{row.title}</button> : <span>{row.title} · Task unavailable</span>}
        <small>{row.harness} · {row.model} · {row.step} · {row.status}</small>
        {row.reason && <small>{row.reason}</small>}</div>
      <time>{new Date(row.started).toLocaleString()}</time>
    </div>)}
    {report.matches > 25 && <div class="metrics-row">
      <button class="btn" disabled={!offset} onClick={() => change({ offset: String(offset - 25) })}>Previous</button>
      <button class="btn" disabled={offset + 25 >= report.matches} onClick={() => change({ offset: String(offset + 25) })}>Next</button>
    </div>}
  </section>;
}

export function MetricsView({ report, query }: Props) {
  const metric = Object.hasOwn(labels, query["metric"] ?? "") ? query["metric"] as Metric : "runs";
  const weekly = query["interval"] === "week";
  const today = day(new Date());
  const includesToday = query["from"]! <= today && today <= query["to"]!;
  const { total } = report;
  return <>
    <Filters report={report} query={query} />
    {!total.runs ? <div class="metrics-empty" role="status">{report.history ? "No runs match these filters." : "No runs yet"}</div> : <>
      <div class="metrics-summary" aria-live="polite">{primary.map(key =>
        <button key={key} aria-pressed={metric === key} onClick={() => change({ metric: key })}>
          {labels[key]}<strong>{format(value(total, key), key)}</strong>
          <small>{key === "runs" ? "By " + names[report.group].toLowerCase() + " · " + report.grouped.length : hint(total, key)}</small>
        </button>)}</div>
      {report.learning && <DeliveryLearning learning={report.learning} />}
      {query["bucket"] || query["value"] ? <Details report={report} query={query} /> : <>
        <section class="metrics-panel">
          <div class="metrics-row">
            <select class="select" aria-label="Trend metric" value={metric} onChange={e => change({ metric: e.currentTarget.value })}>
              {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            {includesToday && <small>Today is in progress</small>}
            <div class="metrics-tabs">{["Daily", "Weekly"].map((label, i) =>
              <button key={label} aria-pressed={Boolean(i) === weekly} onClick={() => change({ interval: i ? "week" : "day" })}>{label}</button>)}</div>
          </div>
          <Trend report={report} metric={metric} weekly={weekly} select={bucket => change({ bucket })} />
        </section>
        <Comparison report={report} query={query} />
      </>}
    </>}
  </>;
}
