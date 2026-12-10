import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { ViewShell } from "@ui/shared/components/view-shell.js";
import type { MetricsReport } from "../../../core/metrics/report.ts";
import { MetricsView, dateRange, change } from "./view.js";

function Page({ filters, refresh }: { filters: string; refresh: number }) {
  const params = new URLSearchParams(filters);
  const preset = params.get("range") ?? "30";
  const query = { ...dateRange(["7", "30", "90"].includes(preset) ? preset : "30"), ...Object.fromEntries(params),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const request = new URLSearchParams(query).toString();
  const [report, setReport] = useState<MetricsReport>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    api<MetricsReport>("/api/metrics?" + request, { signal }).then(data => {
      if (!signal.aborted && data) setReport(data);
    }).catch((err: Error) => {
      if (!signal.aborted) setError(err.message);
    }).finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [request, refresh, attempt]);

  return <ViewShell id="metrics" title="Metrics" actions={<>
    <button class="btn btn-sm" onClick={() => retry(attempt + 1)} disabled={busy}>{busy ? "Updating…" : error ? "Retry" : "Refresh"}</button>
  </>}>
    {error && <div role="alert">{report && "Showing previous results. "}{error}
      <button class="btn btn-ghost" onClick={() => change({}, true)}>Reset filters</button></div>}
    {report ? <MetricsView report={report} query={query} /> :
      !error && <div class="metrics-loading" aria-label="Loading metrics" />}
  </ViewShell>;
}

let refresh = 0;
export function renderMetrics() {
  const root = document.getElementById("viewContent");
  if (ui.view !== "metrics" || !root) return;
  render(<Page filters={location.hash.split("?")[1] ?? ""} refresh={++refresh} />, root);
}
