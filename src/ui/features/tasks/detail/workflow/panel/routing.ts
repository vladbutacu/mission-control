import { useEffect, useState } from "preact/hooks";

import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import type { HarnessRun } from "@ui/app/types.js";
import type { RoutingDecisionView } from "../../../../../../core/runs/routing-decision.ts";

/**
 * Routing for one step: the recorded run decision when a run exists, else the
 * live plan for the step. A late reply never replaces a newer step's view.
 */
export function useRoutingView(
  taskId: string,
  stepId: string | null,
  updatedAt: string | undefined,
  run: HarnessRun | undefined
): { view: RoutingDecisionView | null; reload: () => void } {
  const [result, setResult] = useState<{ key: string; view: RoutingDecisionView } | null>(null);
  const [revision, setRevision] = useState(0);

  const endpoint = !stepId ? null : run
    ? `/api/runs/${run.id}/routing`
    : `/api/tasks/${taskId}/steps/${encodeURIComponent(stepId)}/routing`;

  const enabledTools = !run ? ui.data?.agentConfig?.tools.filter((tool) => tool.enabled).map((tool) => tool.id).join(",") : "";
  const key = `${endpoint ?? ""}|${enabledTools ?? ""}`;
  useEffect(() => {
    if (!endpoint) return;
    let cancelled = false;
    api<RoutingDecisionView>(endpoint)
      .then((payload) => {
        if (!cancelled) setResult(payload ? { key, view: payload } : null);
      })
      .catch(() => {
        if (!cancelled) setResult(null);
      });
    return () => {
      cancelled = true;
    };
  }, [endpoint, key, revision, updatedAt]);

  return { view: result?.key === key ? result.view : null, reload: () => setRevision((value) => value + 1) };
}
