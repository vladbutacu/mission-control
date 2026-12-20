import { useEffect, useState } from "preact/hooks";
import type { ActivityComponent, ActivitySurface, VisualDataset } from "../../../../shared/assistant-visual.ts";
import { activityCatalogId, visualDataset } from "../../../../shared/visual-dataset.ts";
import type { ActivityPlot } from "./activity-plot.js";
import "./activity-visual.css";

const state = { partial: "Partial", unavailable: "Unavailable", complete: "Complete" };
const heading = ({ label, unit }: VisualDataset["columns"][number]) => unit && unit !== label ? `${label} (${unit})` : label;
const display = (value: string | number | null, coverage?: string) =>
  value === null ? coverage === "partial" ? "None so far" : "Unavailable" : String(value);

function dataTable({ title, columns, rows, coverage }: VisualDataset) {
  return <div class="activity-table" tabIndex={0} role="region" aria-label="Table data">
    <table aria-label={title}>
      <thead><tr>
        {columns.map(column => <th scope="col" class={column.kind}>{heading(column)}</th>)}
        {coverage && <th scope="col">Coverage</th>}
      </tr></thead>
      <tbody>{rows.map((row, i) => <tr>
        {row.map((value, j) => {
          const label = display(value, coverage?.[i]);
          const column = columns[j]!;
          const cell = column.kind === "date" && typeof value === "string" ? <time dateTime={value}>{label}</time> : label;
          return j === 0 ? <th scope="row" class={column.kind}>{cell}</th> : <td class={column.kind}>{cell}</td>;
        })}
        {coverage && <td>{state[coverage[i]!]}</td>}
      </tr>)}</tbody>
    </table>
  </div>;
}

function Presentation({ view }: { view: ActivityComponent }) {
  const [Plot, load] = useState<typeof ActivityPlot | null>(null);
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (view.component === "DataTable") return;
    let active = true;
    void import("./activity-plot.js").then(module => {
      if (active) load(() => module.ActivityPlot);
    }).catch(() => { if (active) fail(true); });
    return () => { active = false; };
  }, [view]);
  const { series } = view;
  const table = dataTable(series);
  return <figure class="activity-visual">
    <figcaption>
      <b>{series.title}</b>
      {series.caption && <small>{series.caption}</small>}
    </figcaption>
    {view.component === "DataTable" || failed ? table : !Plot ?
      <div role="status" aria-label="Preparing chart" /> : <>
      <Plot view={view} onError={() => fail(true)} />
      {series.coverage?.map((status, i) => status !== "complete" &&
        <small>{display(series.rows[i]![view.xAxis]!)} · {state[status]}</small>)}
      <details><summary>View data table</summary>{table}</details>
    </>}
  </figure>;
}

export function ActivityVisual({ visual }: { visual: ActivitySurface }) {
  const [result, set] = useState<{ visual: ActivitySurface; view?: ActivityComponent }>();
  useEffect(() => {
    let active = true;
    void import("../../../../shared/assistant-visual.js").then(({ activityComponent }) => {
      const view = activityComponent(visual);
      if (active && view) set({ visual, view });
    }, () => { if (active) set({ visual }); });
    return () => { active = false; };
  }, [visual]);
  if (result?.visual !== visual) return null;
  if (result.view) return <Presentation key={visual.createSurface.surfaceId} view={result.view} />;
  const surface = visual.createSurface;
  const dataset = surface?.components?.[0]?.series;
  return surface?.catalogId === activityCatalogId && visualDataset(dataset) ? dataTable(dataset) : null;
}
