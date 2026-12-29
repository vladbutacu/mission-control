import { JobReviewDecision } from "./job-review-decision.js";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { JobReview } from "../../../shared/job-review.js";
import type { JobReviewInspection } from "../../../shared/job-review-inspection.js";
import { api } from "@ui/data/api.js";
import { navigate } from "@ui/app/router.js";
import { bindDialogDismiss } from "@ui/overlays/dialog.js";
import "./job-review.css";

function ReviewTime({ value }: { value: string }) {
  const date = new Date(value);
  return <time dateTime={value}>{Number.isNaN(date.valueOf()) ? value
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>;
}

function ReviewContent({ review, close }: { review: JobReview; close: () => void }) {
  const [detail, setDetail] = useState<JobReviewInspection>();
  const [error, setError] = useState("");
  const [artifact, setArtifact] = useState("");
  useEffect(() => {
    let active = true;
    void api<JobReviewInspection>(`/api/autonomy/reviews/${encodeURIComponent(review.id)}`)
      .then(value => {
        if (!active) return;
        if (value) setDetail(value);
        else setError("Inspection unavailable.");
      })
      .catch(() => { if (active) setError("Inspection unavailable. Refresh and try again."); });
    return () => { active = false; };
  }, [review.id]);
  async function readArtifact(runId: string, name: string) {
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}`);
      if (!response.ok) throw Error();
      setArtifact(await response.text());
    } catch { setArtifact("Artifact unavailable."); }
  }
  return <div class="job-review-panel">
    <div class="head"><h2 id="jobReviewTitle">{review.label}</h2><button class="btn btn-ghost" type="button" onClick={close}>Close</button></div>
    <div class="body">
      {error ? <p role="alert">{error}</p> : !detail ? <p role="status">Loading review…</p>
        : detail.status === "resolved" ? <p>This attempt has already been resolved.</p>
        : detail.status === "unavailable" ? <p>This review link is unavailable. Refresh to see current reviews.</p>
        : <>
          <dl><dt>Scope</dt><dd>{detail.scope}</dd><dt>Origin</dt><dd>{detail.origin}</dd>
            {detail.time && <><dt>Time</dt><dd><ReviewTime value={detail.time} /></dd></>}</dl>
          <p>{detail.uncertainty}</p>
          <div class="job-review-check"><h3>Next check</h3><p>{detail.nextCheck}</p></div>
          {detail.status === "inaccessible" && <p role="alert">Target inaccessible.</p>}
          {detail.comment && <p>{detail.comment.url
            ? <a href={detail.comment.url} target="_blank" rel="noreferrer">Open ClickUp task {detail.comment.taskId}</a>
            : <>ClickUp task {detail.comment.taskId}</>}</p>}
          {detail.evidence === "missing" && <p>No evidence is recorded for this attempt.</p>}
          {detail.projectId && (!detail.runs.some(run => run.artifacts.length) || !detail.tasks.length && !detail.debt.length) &&
            <button type="button" class="btn btn-ghost" onClick={() => {
              close(); navigate("project", detail.projectId!, { projectTab: "runs" });
            }}>Open project run history</button>}
          {detail.runs.map(run => <section key={run.id}>
            <h3>Run <code>{run.id}</code></h3>
            <p>{run.status} · <ReviewTime value={run.startedAt} /></p>
            {run.artifacts.map(name => <button class="btn btn-ghost" type="button" key={name}
              onClick={() => void readArtifact(run.id, name)}>{name}</button>)}
          </section>)}
          {artifact && <pre class="job-review-artifact">{artifact}</pre>}
          {detail.debt.map(item => <p key={item.id}>Captured debt: {item.title}</p>)}
          {detail.status === "pending" && detail.token && <JobReviewDecision id={review.id} token={detail.token} recoveryDecision={detail.recoveryDecision}
            onResolved={() => { document.dispatchEvent(new Event("harness:refresh")); close(); }} />}
          {detail.tasks.map(task => <p key={task.id}><button class="btn btn-ghost" type="button"
            onClick={() => { close(); navigate("task", task.id); }}>{task.title}</button></p>)}
        </>}
    </div>
  </div>;
}

export function openJobReview(review: JobReview) {
  const dialog = document.querySelector<HTMLDialogElement>("#slideDialog");
  if (!dialog) return;
  const existing = dialog.querySelector<HTMLElement>(".job-review-host");
  if (dialog.open && existing) {
    render(<ReviewContent key={review.id} review={review} close={() => dialog.close()} />, existing);
    existing.querySelector("button")?.focus();
    return;
  }
  if (dialog.open) {
    dialog.addEventListener("close", () => openJobReview(review), { once: true });
    dialog.close();
    return;
  }
  const previous = document.activeElement as HTMLElement | null;
  const host = document.createElement("div");
  host.className = "slideover-panel job-review-host";
  dialog.replaceChildren(host);
  bindDialogDismiss(dialog);
  dialog.setAttribute("aria-labelledby", "jobReviewTitle");
  render(<ReviewContent key={review.id} review={review} close={() => dialog.close()} />, host);
  dialog.addEventListener("close", () => {
    render(null, host);
    host.remove();
    dialog.removeAttribute("aria-labelledby");
    if (previous?.isConnected) previous.focus();
    else document.querySelector<HTMLElement>('[data-section="job_review"] button.queue-row, .autonomy-actions button')?.focus();
  }, { once: true });
  dialog.showModal();
}

export function bindJobReviewNavigation() {
  const handler = (event: Event) => openJobReview((event as CustomEvent<JobReview>).detail);
  document.addEventListener("harness:open-job", handler);
  return () => document.removeEventListener("harness:open-job", handler);
}
