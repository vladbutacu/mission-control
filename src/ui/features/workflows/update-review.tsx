import { useEffect, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { toast } from "@ui/overlays/toast.js";
import { CatalogNotice, useGuardedLoad } from "@ui/shared/components/catalog-controls.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import type { compareWorkflowUpdate } from "./update-comparison.js";

interface PendingUpdates {
  migration: { pendingReview: { workflows: string[] } };
}

interface WorkflowCopies {
  runtimeBody: string | null;
  bundledBody: string | null;
}

type Comparison = ReturnType<typeof compareWorkflowUpdate>;

function updatePath(id: string): string {
  return `/api/runtime-assets/workflow/${encodeURIComponent(id)}`;
}

function UpdateComparison({ changes, diff }: Comparison) {
  return (
    <>
      <section class="wf-update-summary">
        <h3>What replacement changes</h3>
        {changes.length ? <ul>{changes.map((change) => <li key={change}>{change}</li>)}</ul> : (
          <p>Review the file changes below.</p>
        )}
      </section>
      <section class="wf-update-diff">
        <h3 id="wf-update-diff-title">File changes</h3>
        <p><del>− Your workflow</del> <ins>+ Shipped version</ins></p>
        <div class="wf-update-lines" role="region" aria-labelledby="wf-update-diff-title" tabIndex={0}>
          {diff.map((line, index) => {
            const text = line.text || "\u00a0";
            if (line.kind === "removed") return <del key={index}><span role="img" aria-label="Removed">− </span>{text}</del>;
            if (line.kind === "added") return <ins key={index}><span role="img" aria-label="Added">+ </span>{text}</ins>;
            return <span key={index} class="wf-update-context">{text}</span>;
          })}
        </div>
      </section>
    </>
  );
}

function WorkflowUpdateDialog({ id, name, onClose, onResolved }: {
  id: string | null;
  name: string;
  onClose: () => void;
  onResolved: (action: "keep" | "reset") => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = useGuardedLoad<Comparison>(id, async (workflowId) => {
    const copies = await api<WorkflowCopies>(`${updatePath(workflowId)}/diff`);
    if (!copies?.runtimeBody || !copies.bundledBody) throw new Error("Both workflow versions are needed to review this update.");
    const { compareWorkflowUpdate: compare } = await import("./update-comparison.js");
    return compare(copies.runtimeBody, copies.bundledBody);
  });

  async function resolve(action: "keep" | "reset"): Promise<void> {
    if (!id || !preview.data || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${updatePath(id)}/${action}`, { method: "POST" });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
      return;
    }
    toast(action === "keep" ? `Kept your ${name} workflow.` : `Replaced ${name} and saved a backup.`, { tone: "success" });
    setBusy(false);
    onResolved(action);
  }

  return (
    <EditDialog
      open={id !== null}
      title={`Review ${name} update`}
      description={(
        <span class="wf-update-choices">
          <span><strong>Keep my version</strong> keeps this copy active and skips automatic updates for it.</span>
          <span><strong>Replace with shipped version</strong> replaces the whole workflow, including your edits. Mission Control will back up your current workflow first.</span>
        </span>
      )}
      busy={busy}
      error={error}
      readOnly={!preview.data}
      primaryLabel="Keep my version"
      onSubmit={() => resolve("keep")}
      onClose={() => {
        setError(null);
        onClose();
      }}
      {...(preview.data ? {
        destructive: {
          label: "Replace with shipped version",
          confirmText: `Replace ${name} with the shipped version? Mission Control will back up your current workflow first.`,
          confirmLabel: "Confirm replacement",
          onConfirm: () => resolve("reset")
        }
      } : {})}
    >
      <div class="wf-update-preview" tabIndex={-1} data-autofocus>
        {preview.status === "loading" ? <p role="status">Loading workflow comparison…</p> : null}
        {preview.status === "error" ? (
          <CatalogNotice title="Could not load workflow comparison." message={preview.error} onRetry={preview.retry} />
        ) : null}
        {preview.data ? <UpdateComparison {...preview.data} /> : null}
      </div>
    </EditDialog>
  );
}

export function WorkflowUpdates({ names, onReplaced }: {
  names: ReadonlyMap<string, string>;
  onReplaced: (id: string) => void;
}) {
  const [id, setId] = useState<string | null>(null);
  const pending = useGuardedLoad("workflow-updates", () => api<PendingUpdates>("/api/runtime-assets"));
  const { retry } = pending;
  useEffect(() => {
    document.addEventListener("harness:refresh", retry);
    return () => document.removeEventListener("harness:refresh", retry);
  }, [retry]);
  const ids = pending.data?.migration.pendingReview.workflows ?? [];

  function onResolved(action: "keep" | "reset"): void {
    if (id && action === "reset") onReplaced(id);
    setId(null);
    requestRefresh();
  }

  return (
    <>
      {ids.length ? (
        <section class="wf-updates" aria-label="Workflow updates">
          <h3>Workflow updates</h3>
          {ids.map((entry) => (
            <button type="button" class="btn btn-sm" aria-haspopup="dialog" key={entry} onClick={() => setId(entry)}>
              Review {names.get(entry) ?? entry} update
            </button>
          ))}
        </section>
      ) : null}
      {pending.status === "error" ? (
        <CatalogNotice title="Could not check for workflow updates." message={pending.error} onRetry={retry} />
      ) : null}
      <WorkflowUpdateDialog id={id} name={id ? names.get(id) ?? id : ""} onClose={() => setId(null)} onResolved={onResolved} />
    </>
  );
}
