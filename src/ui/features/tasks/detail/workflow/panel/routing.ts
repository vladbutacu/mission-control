import { useEffect, useState } from "preact/hooks";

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
  const [view, setView] = useState<RoutingDecisionView | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setView(null);
    if (!stepId) return;
    let cancelled = false;
    const endpoint = run
      ? `/api/runs/${run.id}/routing`
      : `/api/tasks/${taskId}/steps/${encodeURIComponent(stepId)}/routing`;
    api<RoutingDecisionView>(endpoint)
      .then((payload) => {
        if (!cancelled) setView(payload ?? null);
      })
      .catch(() => {
        // Routing is context, not required to act: a failed load hides it.
        if (!cancelled) setView(null);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, stepId, run?.id, revision, updatedAt]);

  return { view, reload: () => setRevision((value) => value + 1) };
}
