import { useState } from "preact/hooks";
import type { RoutingDecisionView } from "../../../../../../core/runs/routing-decision.ts";
import { api } from "@ui/data/api.js";
import { errorToast, toast } from "@ui/overlays/toast.js";

interface Props {
  blocked: NonNullable<RoutingDecisionView["blocked"]>;
  taskId: string;
  stepId: string;
  onChanged(): void;
}

export function BlockedRouting({ blocked, taskId, stepId, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  async function accept(poolId: string): Promise<void> {
    setBusy(true);
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/stage-reasoning-exceptions/${encodeURIComponent(stepId)}`, {
        method: "POST", body: JSON.stringify({ poolId })
      });
      toast("Model accepted for this stage.", { tone: "success" });
      onChanged();
      document.dispatchEvent(new Event("harness:refresh"));
    } catch (error) { errorToast(error instanceof Error ? error.message : "Could not apply the exception."); }
    finally { setBusy(false); }
  }
  return <section class="wf-routing-panel" aria-label="Routing blocked">
    <strong>Routing blocked</strong><p>{blocked.reason}</p>
    {blocked.alternatives.length > 0 && <ul>{blocked.alternatives.map(route => <li key={route.modelPoolId}>
      <span>{route.toolId} / {route.modelPoolId} </span>
      {blocked.allowQualityException && <button type="button" class="btn btn-sm" disabled={busy}
        onClick={() => void accept(route.modelPoolId)}>Use for this stage</button>}
    </li>)}</ul>}
  </section>;
}
