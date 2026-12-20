import { render } from "preact";
import { useQuery } from "@ui/data/use-query.js";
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
  const paramsKey = new URLSearchParams(query);
  paramsKey.sort();
  const request = paramsKey.toString();
  const result = useQuery({
    queryKey: ["metrics", request],
    queryFn: async ({ signal }) => {
      const report = await api<MetricsReport>("/api/metrics?" + request, { signal });
      if (!report) throw new Error("Metrics unavailable.");
      return report;
    },
    refetchOnMount: "always",
  }, refresh);
  const { data: report, error } = result;
  const busy = result.isFetching || result.isPending;

  return <ViewShell id="metrics" title="Metrics" actions={<>
    <button class="btn btn-sm" onClick={() => void result.refetch()} disabled={busy}>{busy ? "Updating…" : error ? "Retry" : "Refresh"}</button>
  </>}>
    {error && <div role="alert">{report && "Showing previous results. "}{error.message}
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
