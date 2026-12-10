import type { Summary } from "../../../core/metrics/report.ts";

export const labels = {
  runs: "Runs", approval: "First review passed", median: "Median run", spend: "Metered spend",
  rework: "Changes requested", findings: "Findings", retries: "Provider retries",
  workflowRetries: "Workflow retries", inputTokens: "Input", outputTokens: "Output",
  cachedInputTokens: "Cached input", cacheWriteTokens: "Cache writes", reasoningTokens: "Reasoning",
  share: "Frontier share", included: "Included runs", metered: "Metered runs", estimated: "Estimated runs"
};
export type Metric = keyof typeof labels;
export const primary: Metric[] = ["runs", "approval", "median", "spend"];
export const sections: Record<string, Metric[]> = {
  Quality: ["runs", "approval", "rework", "findings", "workflowRetries", "retries", "median"],
  Usage: ["runs", "inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens", "reasoningTokens", "share"],
  Cost: ["runs", "included", "metered", "estimated", "spend"]
};

export function value(row: Summary, key: Metric) {
  if (key === "approval") return row.reviews ? row.passed / row.reviews : null;
  if (key === "share") return row.classed ? row.frontier / row.classed : null;
  if ((key === "findings" || key === "rework") && !row.verdicts) return null;
  if (key === "workflowRetries" && !row.tracked) return null;
  if (["included", "metered", "estimated"].includes(key) && !row.billingKnown) return null;
  return row[key] ?? null;
}

export function money(n: number) {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n < 0.01 ? 6 : 2 });
}

export function format(n: number | null, key: Metric) {
  if (n === null) return "—";
  if (key === "approval" || key === "share") return Math.round(n * 1000) / 10 + "%";
  if (key === "spend") return money(n);
  if (key === "median") {
    const s = Math.round(n / 1000);
    if (s >= 3600) return Math.floor(s / 3600) + "h " + Math.floor(s % 3600 / 60) + "m";
    return s >= 60 ? Math.floor(s / 60) + "m " + s % 60 + "s" : s + "s";
  }
  return n.toLocaleString();
}

export function hint(row: Summary, key: Metric) {
  if (key === "approval") return row.reviews ? row.passed + " of " + row.reviews + " reviewed" : "No linked reviews";
  if (key === "median") return row.timed + " timed runs";
  if (key === "spend") return row.metered ? row.priced + "/" + row.metered + " priced" +
    (row.estimated ? " · " + row.estimated + " estimated" : "") : row.billingKnown === row.runs ? "No metered runs" : "Billing incomplete";
  if (key === "share") return row.frontier + "/" + row.classed + " classed · " + row.pinned + " pinned";
  if (key === "findings") return Object.entries(row.severity).map(([name, count]) => count + " " + name).join(" · ");
  if (key === "workflowRetries") return row.tracked + " tracked";
  if (key === "rework") return row.verdicts ? row.verdicts + " verdicts" : "";
  if (key === "runs") return row.timed + " timed";
  if (key in row.coverage) return row.coverage[key] + "/" + row.runs + " reporting";
  return "";
}
