import { useEffect, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import type { HarnessTask } from "@ui/app/types.js";

export function FinalArtifactPanel({ task }: { task: HarnessTask }) {
  const [content, setContent] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handoff = task.artifactHandoff;
  const visible = Boolean(handoff && task.resolution === "completed" && !task.mergeRequest);

  useEffect(() => {
    if (!visible || !handoff) return;
    const controller = new AbortController();
    void fetch(`/api/runs/${encodeURIComponent(handoff.runId)}/artifacts/${encodeURIComponent(handoff.file)}`, {
      signal: controller.signal
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Could not load the saved deliverable (${response.status}).`);
      setContent(await response.text());
      setLoadError(null);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setLoadError(error instanceof Error ? error.message : String(error));
    });
    return () => controller.abort();
  }, [handoff?.runId, handoff?.file, handoff?.version, visible]);

  if (!visible || !handoff) return null;
  const artifact = handoff;

  async function acknowledge(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/acknowledge-artifact`, {
        method: "POST",
        body: JSON.stringify({ version: artifact.version })
      });
      toast(`Deliverable version ${artifact.version} acknowledged`, { tone: "success" });
      requestRefresh();
    } catch (error) {
      errorToast((error as Error).message);
      requestRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="wf-final-artifact-card" aria-label="Final deliverable review">
      <div class="wf-plan-review-head">
        <strong>{`Deliverable version ${artifact.version}`}</strong>
        <span class={`chip wf-plan-decision wf-plan-decision-${artifact.status}`}>{artifact.status}</span>
      </div>
      <p class="muted">Saved from workflow step {artifact.stepId}.</p>
      {content ? <pre class="wf-final-artifact-content">{content}</pre> : null}
      {loadError ? <p class="wf-plan-missing">{loadError}</p> : null}
      {!content && !loadError ? <p class="wf-plan-missing muted">Review the saved deliverable while it loads.</p> : null}
      {artifact.status === "pending" ? (
        <button class="btn btn-primary" type="button" disabled={busy || !content || Boolean(loadError)} onClick={() => void acknowledge()}>
          {`Acknowledge version ${artifact.version}`}
        </button>
      ) : null}
    </section>
  );
}
