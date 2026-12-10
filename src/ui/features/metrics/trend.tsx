import { useState } from "preact/hooks";
import type { MetricsReport } from "../../../core/metrics/report.ts";
import { format, hint, labels, value, type Metric } from "./values.js";

export function Trend({ report, metric, weekly, select }: {
  report: MetricsReport; metric: Metric; weekly: boolean; select: (date: string) => void;
}) {
  const [focus, setFocus] = useState<number>();
  const { series } = report;
  const points = series.map(row => value(row, metric));
  const line = metric === "approval" || metric === "share" || metric === "median";
  const peak = Math.max(0, ...points.map(n => n ?? 0));
  const max = metric === "approval" || metric === "share" ? 1 : peak || 1;
  const position = (index: number) => (index + 0.5) * 100 / series.length;
  const date = (i: number) => new Date(series[i]!.label).toLocaleDateString(undefined,
    { month: "short", day: "numeric", timeZone: "UTC" });
  const active = focus === undefined ? undefined : series[focus];
  const details = (i: number) => [weekly ? "Week of" : "", date(i), format(points[i] ?? null, metric),
    hint(series[i]!, metric)].filter(Boolean).join(" · ");
  const ticks = [...new Set([0, Math.floor(series.length / 2), series.length - 1])];
  return <>
    {points.some(n => n !== null) ? <div class="metrics-trend">
      <div class="metrics-axis"><span>{format(max, metric)}</span><span>{format(0, metric)}</span></div>
      <div class="metrics-plot" onMouseLeave={() => setFocus(undefined)}>
        {active && <output>{details(focus!)}</output>}
        {line && <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
          <path fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"
            d={points.map((n, i) => n === null ? "" :
              (points[i - 1] == null ? "M" : "L") + position(i) + " " + (100 - n / max * 100)).join(" ")} />
        </svg>}
        {points.map((n, i) => <button type="button" key={series[i]!.label} aria-label={details(i)}
          onMouseEnter={() => setFocus(i)} onFocus={() => setFocus(i)} onBlur={() => setFocus(undefined)}
          onClick={() => select(series[i]!.label)}>
          {n !== null && (line ? <i style={{ bottom: n / max * 100 + "%" }} /> :
            <span style={{ height: n / max * 100 + "%" }} />)}
        </button>)}
      </div>
      <div class="metrics-dates">{ticks.map(i => <span key={i}>{date(i)}</span>)}</div>
    </div> : <div class="metrics-empty">No data for {labels[metric].toLowerCase()} in this selection.</div>}
    <details class="metrics-data">
      <summary>Show data table</summary>
      <div class="metrics-scroll">
        <table><thead><tr><th>{weekly ? "Week starting" : "Date"}</th><th>{labels[metric]}</th><th>Coverage</th></tr></thead>
          <tbody>{series.map((row, i) => <tr key={row.label}>
            <td><button onClick={() => select(row.label)}>{row.label}</button></td>
            <td>{format(points[i] ?? null, metric)}</td><td>{hint(row, metric)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </>;
}
