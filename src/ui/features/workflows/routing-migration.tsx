import { useMemo, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { errorToast, toast } from "@ui/overlays/toast.js";

interface RoutingChange {
  path: string;
  stageId?: string;
  from: string;
  to: "author" | "reviewer" | "auto";
  reason: string;
}

interface PreservedPin {
  stageId: string;
  agent?: string;
  modelPoolId?: string;
  ambiguousLegacy?: boolean;
}

interface PreviewWorkflow {
  workflowId: string;
  name: string;
  sourceHash: string;
  changes: RoutingChange[];
  preservedPins: PreservedPin[];
}

interface PreviewResult {
  workflows: PreviewWorkflow[];
  errors: Array<{ workflowId: string; message: string }>;
}

interface SelectedWorkflow {
  workflowId: string;
  sourceHash: string;
  paths: string[];
}

interface ApplyResult {
  converted: Array<{ workflowId: string; paths: string[] }>;
}

function changeLabel(change: RoutingChange): string {
  const destination = change.to === "auto" ? "Automatic routing" : change.to;
  return change.stageId
    ? `Stage ${change.stageId}: ${change.from} → ${destination}`
    : `${change.reason}: ${change.from} → ${destination}`;
}

export function WorkflowRoutingMigration() {
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Record<string, Set<string>>>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  const selectedCount = useMemo(
    () => Object.values(selectedPaths).reduce((count, paths) => count + paths.size, 0),
    [selectedPaths]
  );

  async function loadPreview(): Promise<void> {
    setBusy(true);
    try {
      const next = await api<PreviewResult>("/api/runtime-assets/workflow-routing/preview", { method: "POST" });
      const result = next ?? { workflows: [], errors: [] };
      setPreview(result);
      setSelectedPaths(Object.fromEntries(result.workflows.map((workflow) => [
        workflow.workflowId,
        new Set(workflow.changes.map((change) => change.path))
      ])));
      setStatus(result.workflows.length
        ? `${result.workflows.length} workflows have provider selections to review.`
        : "No provider selections need conversion.");
    } catch (error) {
      errorToast(error instanceof Error ? error.message : "Could not preview workflow routing changes.");
    } finally {
      setBusy(false);
    }
  }

  function togglePath(workflowId: string, changePath: string): void {
    setSelectedPaths((current) => {
      const next = { ...current };
      const selected = new Set(next[workflowId] ?? []);
      if (selected.has(changePath)) selected.delete(changePath);
      else selected.add(changePath);
      next[workflowId] = selected;
      return next;
    });
  }

  function selectWorkflow(workflow: PreviewWorkflow, selected: boolean): void {
    setSelectedPaths((current) => ({
      ...current,
      [workflow.workflowId]: new Set(selected ? workflow.changes.map((change) => change.path) : [])
    }));
  }

  async function applySelected(): Promise<void> {
    if (!preview || busy || selectedCount === 0) return;
    const workflows: SelectedWorkflow[] = preview.workflows.flatMap((workflow) => {
      const paths = [...(selectedPaths[workflow.workflowId] ?? [])];
      return paths.length ? [{ workflowId: workflow.workflowId, sourceHash: workflow.sourceHash, paths }] : [];
    });
    setBusy(true);
    try {
      const result = await api<ApplyResult>("/api/runtime-assets/workflow-routing/apply", {
        method: "POST",
        body: JSON.stringify({ workflows })
      });
      const changed = result?.converted.reduce((count, entry) => count + entry.paths.length, 0) ?? 0;
      toast(`Converted ${changed} workflow selection${changed === 1 ? "" : "s"}.`, { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
      await loadPreview();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not convert workflow routing selections.";
      setStatus(message);
      errorToast(message);
      await loadPreview();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="wf-routing-migration" aria-labelledby="wf-routing-migration-title">
      <div class="wf-routing-migration-head">
        <div>
          <h2 id="wf-routing-migration-title">Automatic routing</h2>
          <p>Convert provider choices to author, reviewer, or automatic defaults. Existing stage pins stay in place.</p>
        </div>
        <div class="row row-actions">
          {preview ? (
            <button type="button" class="btn" disabled={busy} onClick={() => void loadPreview()}>
              {busy ? "Refreshing…" : "Refresh preview"}
            </button>
          ) : (
            <button type="button" class="btn" disabled={busy} onClick={() => void loadPreview()}>
              {busy ? "Previewing…" : "Preview conversion"}
            </button>
          )}
          {preview ? (
            <button type="button" class="btn btn-primary" disabled={busy || selectedCount === 0} onClick={() => void applySelected()}>
              {busy ? "Applying…" : `Apply ${selectedCount} selected`}
            </button>
          ) : null}
        </div>
      </div>
      {preview ? (
        <div class="wf-routing-migration-results" aria-live="polite">
          {preview.workflows.length === 0 && preview.errors.length === 0 ? (
            <p class="catalog-empty">No provider-specific workflow selections remain.</p>
          ) : null}
          {preview.workflows.map((workflow) => {
            const selected = selectedPaths[workflow.workflowId] ?? new Set<string>();
            return (
              <section class="wf-routing-migration-workflow" key={workflow.workflowId} aria-labelledby={`wf-migration-${workflow.workflowId}`}>
                <header class="wf-routing-migration-workflow-head">
                  <div>
                    <h3 id={`wf-migration-${workflow.workflowId}`}>{workflow.name}</h3>
                    <code>{workflow.workflowId}</code>
                  </div>
                  <div class="row row-actions">
                    <button type="button" class="btn btn-ghost btn-sm" onClick={() => selectWorkflow(workflow, selected.size !== workflow.changes.length)}>
                      {selected.size === workflow.changes.length ? "Clear workflow" : "Select workflow"}
                    </button>
                  </div>
                </header>
                <ul class="wf-routing-migration-changes">
                  {workflow.changes.map((change) => (
                    <li key={change.path}>
                      <label>
                        <input
                          type="checkbox"
                          checked={selected.has(change.path)}
                          disabled={busy}
                          onChange={() => togglePath(workflow.workflowId, change.path)}
                        />
                        <span>{changeLabel(change)}</span>
                      </label>
                    </li>
                  ))}
                </ul>
                {workflow.preservedPins.length ? (
                  <p class="wf-routing-migration-pins">
                    Preserved pins: {workflow.preservedPins.map((pin) =>
                      `${pin.stageId} (${[pin.agent, pin.modelPoolId].filter(Boolean).join(" / ")}${pin.ambiguousLegacy ? ", legacy ambiguous" : ""})`
                    ).join(", ")}
                  </p>
                ) : null}
              </section>
            );
          })}
          {preview.errors.map((entry) => (
            <p class="wf-routing-migration-error" key={entry.workflowId} role="status">
              <code>{entry.workflowId}</code>: {entry.message}
            </p>
          ))}
          <p class="wf-routing-migration-status" role="status">{status}</p>
        </div>
      ) : null}
    </section>
  );
}
