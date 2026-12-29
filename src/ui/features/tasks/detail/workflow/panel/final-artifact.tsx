import { useEffect, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import type { HarnessTask } from "@ui/app/types.js";
import { ArtifactDocument, artifactTables, compareArtifacts, downloadArtifact, tableCsv } from "./artifact-document.js";

type Handoff = NonNullable<HarnessTask["artifactHandoff"]>;

function artifactUrl(artifact: Handoff) {
  return `/api/runs/${encodeURIComponent(artifact.runId)}/artifacts/${encodeURIComponent(artifact.file)}`;
}

export function FinalArtifactPanel({ task }: { task: HarnessTask }) {
  const [selected, setSelected] = useState<number>();
  const [base, setBase] = useState<number>();
  const [content, setContent] = useState("");
  const [contentLoaded, setContentLoaded] = useState(false);
  const [previous, setPrevious] = useState("");
  const [previousLoaded, setPreviousLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [compareError, setCompareError] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [feedbackVersion, setFeedbackVersion] = useState<number>();
  const [requesting, setRequesting] = useState(false);
  const handoff = task.artifactHandoff;
  const history = task.artifactHistory ?? [];
  const versions = [...history.filter(item => item.version !== handoff?.version), ...(handoff ? [handoff] : [])]
    .sort((a, b) => b.version - a.version);
  const artifact = versions.find(item => item.version === selected) ?? handoff;
  const comparison = versions.find(item => item.version === base && item.version !== artifact?.version);
  const visible = Boolean(handoff && !task.mergeRequest && (task.resolution === "completed" || history.length));

  useEffect(() => {
    setContent("");
    setContentLoaded(false);
    setLoadError(null);
    if (!visible || !artifact) return;
    const controller = new AbortController();
    void fetch(artifactUrl(artifact), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(`Could not load the saved deliverable (${response.status}).`);
      const text = await response.text();
      if (!controller.signal.aborted) { setContent(text); setContentLoaded(true); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "Could not load the saved deliverable.");
    });
    return () => controller.abort();
  }, [artifact?.runId, artifact?.file, visible]);

  useEffect(() => {
    setPrevious("");
    setPreviousLoaded(false);
    setCompareError("");
    if (!visible || !comparison) return;
    const controller = new AbortController();
    void fetch(artifactUrl(comparison), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("Could not load the comparison version.");
      const text = await response.text();
      if (!controller.signal.aborted) { setPrevious(text); setPreviousLoaded(true); }
    }).catch(() => { if (!controller.signal.aborted) setCompareError("Could not load the comparison version."); });
    return () => controller.abort();
  }, [comparison?.runId, comparison?.file, visible]);

  if (!visible || !artifact || !handoff) return null;
  const feedbackMatchesVersion = feedbackVersion === artifact.version && artifact.version === handoff.version;
  const actionable = artifact.version === handoff.version && handoff.status === "pending" && task.resolution === "completed";
  const tables = artifactTables(content);
  const diff = previous && content ? compareArtifacts(previous, content) : undefined;

  async function decide(action: "acknowledge-artifact" | "request-artifact-changes") {
    if (busy || !artifact || (action === "request-artifact-changes" && !feedback.trim())) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, {
        method: "POST",
        body: JSON.stringify({ version: artifact.version, ...(action === "request-artifact-changes" && { feedback }) })
      });
      toast(action === "acknowledge-artifact" ? `Deliverable version ${artifact.version} acknowledged` : "Revision requested", { tone: "success" });
      setRequesting(false);
      setFeedback("");
    } catch (error) {
      errorToast((error as Error).message);
    } finally {
      setBusy(false);
      requestRefresh();
    }
  }

  return <section class="wf-final-artifact-card" aria-label="Final deliverable review">
    <div class="wf-plan-review-head">
      <strong>{`Deliverable version ${artifact.version}`}</strong>
      <span class={`chip wf-plan-decision wf-plan-decision-${artifact.status}`}>{artifact.status}</span>
    </div>
    <p class="muted">Saved from workflow step {artifact.stepId}. <a href={artifactUrl(artifact)} target="_blank" rel="noopener noreferrer">Open saved run summary</a></p>
    {versions.length > 1 && <div>
      <label>Version <select class="select" value={artifact.version} onChange={event => {
        setSelected(Number(event.currentTarget.value)); setBase(undefined); setRequesting(false); setFeedback("");
      }}>{versions.map(item => <option key={item.version} value={item.version}>Version {item.version}</option>)}</select></label>
      <label> Compare with <select class="select" value={base ?? ""} onChange={event => setBase(Number(event.currentTarget.value) || undefined)}>
        <option value="">Select a version</option>
        {versions.filter(item => item.version !== artifact.version).map(item =>
          <option key={item.version} value={item.version}>Version {item.version}</option>)}
      </select></label>
    </div>}
    {contentLoaded && content ? <ArtifactDocument source={content} /> : null}
    {loadError ? <p role="alert">{loadError}</p> : null}
    {!contentLoaded && !loadError ? <p class="wf-plan-missing muted">Review the saved deliverable while it loads.</p> : null}
    {contentLoaded && !content && <p class="wf-plan-missing muted">This saved deliverable is empty.</p>}
    {compareError && <p role="alert">{compareError}</p>}
    {comparison && !previousLoaded && !compareError && <p role="status">Loading comparison…</p>}
    {diff && <details open><summary>Version comparison</summary>
      <p>Added lines</p><pre class="wf-final-artifact-content">{diff.added.join("\n") || "None"}</pre>
      <p>Removed lines</p><pre class="wf-final-artifact-content">{diff.removed.join("\n") || "None"}</pre>
      <p>Added sources</p><ul>{diff.sources.added.map(url => <li><a href={url} target="_blank" rel="noopener noreferrer">{url}</a></li>)}</ul>
      <p>Removed sources</p><ul>{diff.sources.removed.map(url => <li><a href={url} target="_blank" rel="noopener noreferrer">{url}</a></li>)}</ul>
    </details>}
    {contentLoaded && content && <div class="backlog-meta">
      <button class="btn" type="button" onClick={() => downloadArtifact(content, `deliverable-v${artifact.version}.md`, "text/markdown")}>Export Markdown</button>
      {tables.map((table, i) => <button key={i} class="btn" type="button" onClick={() =>
        downloadArtifact(tableCsv(table), `deliverable-v${artifact.version}-table-${i + 1}.csv`, "text/csv")}>Export table {i + 1} CSV</button>)}
    </div>}
    {actionable && (requesting && feedbackMatchesVersion ? <form onSubmit={event => { event.preventDefault(); void decide("request-artifact-changes"); }}>
      <label>Revision feedback
        <textarea required value={feedback} onInput={event => setFeedback(event.currentTarget.value)} />
      </label>
      <button class="btn btn-primary" type="submit" disabled={busy || !feedback.trim()}>Submit revision request</button>
      <button class="btn" type="button" disabled={busy} onClick={() => setRequesting(false)}>Cancel</button>
    </form> : <div class="backlog-meta">
      <button class="btn btn-primary" type="button" disabled={busy || !contentLoaded || Boolean(loadError)}
        onClick={() => void decide("acknowledge-artifact")}>{`Acknowledge version ${artifact.version}`}</button>
      <button class="btn" type="button" disabled={busy || !contentLoaded || Boolean(loadError)} onClick={() => { setFeedbackVersion(artifact.version); setFeedback(""); setRequesting(true); }}>Request changes</button>
    </div>)}
  </section>;
}
