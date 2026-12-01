import type { TaskUsageReport } from "@harness/core/runs/usage-aggregate.ts";

const METRICS = [
  ["inputTokens", "Input"],
  ["outputTokens", "Output"],
  ["cachedInputTokens", "Cached input"]
] as const;

export interface TaskUsageReportState {
  status: "loading" | "ready" | "error";
  report: TaskUsageReport | null;
}

function display(value: number | undefined | null): string {
  return value === undefined || value === null ? "Unavailable" : new Intl.NumberFormat().format(value);
}

export function TaskUsageReportPanel({
  state,
  onRefresh
}: {
  state: TaskUsageReportState;
  onRefresh: () => void;
}) {
  const report = state.report;
  const hasTokenTelemetry = report && METRICS.some(([key]) => report.totals[key].reportingRuns > 0);
  return (
    <section class="task-usage" aria-labelledby="taskUsageTitle">
      <div class="task-usage-heading">
        <h2 id="taskUsageTitle">Reported usage</h2>
        <button class="btn btn-secondary btn-sm" type="button" onClick={onRefresh} disabled={state.status === "loading"}>
          {state.status === "loading" ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {state.status === "error" ? <p class="task-usage-status" role="alert">Usage could not be loaded.</p> : null}
      {state.status === "loading" && !report ? <p class="task-usage-status" role="status">Loading usage…</p> : null}
      {state.status === "ready" && report && !hasTokenTelemetry ? (
        <p class="task-usage-status">Usage unavailable. No token telemetry was reported.</p>
      ) : null}
      {report ? (
        <>
          <div class="task-usage-totals" aria-label="Task total">
            <h3>Task total</h3>
            {METRICS.map(([key, label]) => {
              const metric = report.totals[key];
              return (
                <div class="task-usage-metric" key={key}>
                  <span>{label}</span>
                  <strong>{display(metric.value)}</strong>
                  <small>{metric.reportingRuns} of {metric.totalRuns} runs reported</small>
                </div>
              );
            })}
          </div>
          {report.runs.length > 0 ? (
            <details class="task-usage-runs">
              <summary>Per-run usage ({report.runs.length})</summary>
              <div class="task-usage-table-wrap">
                <table class="task-usage-table">
                  <thead>
                    <tr>
                      <th scope="col">Run</th>
                      {METRICS.map(([, label]) => <th scope="col" key={label}>{label}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {report.runs.map((run) => (
                      <tr key={run.runId}>
                        <th scope="row" class="mono">{run.runId}</th>
                        {METRICS.map(([key]) => <td key={key}>{display(run.usage[key])}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
