import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import type { HarnessTask } from "@ui/app/types.js";
import type { EvidenceHistory } from "../../../core/merge-request/evidence-history.ts";

export function RevisionPanel({ id, url, review }: { id: string; url: string; review?: HarnessTask["forgeReview"] }) {
  const [data, setData] = useState<EvidenceHistory>();
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let current = true;
    setBusy(true);
    void api<EvidenceHistory>("/api/tasks/" + encodeURIComponent(id) + "/revision-evidence",
      { method: attempt ? "POST" : "GET" }).then(value => {
      if (current && value?.history) setData(value);
    }).catch(() => {
      if (current) setData(previous => ({ history: previous?.history ?? [], error: "Cannot load checks." }));
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [id, url, attempt]);
  const entry = data?.history[0];
  useEffect(() => {
    if (expanded && data && !entry && !data.error && !busy && !attempt) setAttempt(1);
  }, [expanded, data, entry, busy, attempt]);
  const stale = data?.error || (entry && review && review.checkedAt >= entry.checkedAt && review.headRevision !== entry.head
    ? "Revision changed." : "");
  return <details onToggle={event => setExpanded(event.currentTarget.open)} class="backlog-details" style={{ overflowWrap: "anywhere" }}>
    <summary>Revision checks{stale ? " · Stale" : entry ? " · CI " + entry.ci.state : ""}</summary>
    <div class="backlog-meta">
      <button type="button" class="btn btn-sm" disabled={busy} onClick={() => setAttempt(n => n + 1)}>
        {busy ? "Loading…" : "Refresh checks"}
      </button>
      {/^https:\/\/(github|gitlab)\.com\//.test(url) && <a href={url} target="_blank" rel="noopener noreferrer">Open change</a>}
    </div>
    {stale && <div role="status">{stale}</div>}
    {entry && <>
      <div>{entry.repository} → {entry.target ?? "Unknown target"} · {entry.head.slice(0, 9)} · {new Date(entry.checkedAt).toLocaleString()}</div>
      <div class="backlog-meta">
        <span>Local checks · {entry.local}</span><span>Trusted checks · {entry.trusted}</span>
        <span>Automated review · {entry.automated}</span><span>Human review · {entry.human}</span><span>CI · {entry.ci.state}</span>
      </div>
      {entry.merged && <div>
        <strong>Delivery</strong>
        <div><a href={"https://" + entry.repository + (entry.repository.startsWith("github.com/") ? "/commit/" : "/-/commit/") + entry.merged}
          target="_blank" rel="noopener noreferrer">Merged · {entry.merged.slice(0,9)}</a>
          {entry.mergedAt && " · " + new Date(entry.mergedAt).toLocaleString()}</div>
        {entry.delivery ? <>
          <a href={entry.delivery.url} target="_blank" rel="noopener noreferrer">{entry.delivery.environment} · {entry.delivery.state}</a>
          {entry.delivery.revision && <div>Deployment #{entry.delivery.id} · {entry.delivery.revision.slice(0,9)}
            {entry.delivery.deployedAt && " · " + new Date(entry.delivery.deployedAt).toLocaleString()}</div>}
          {entry.delivery.replacementId && <div>Replaced by deployment #{entry.delivery.replacementId}</div>}
          {entry.delivery.check && <div>{entry.delivery.validationUrl
            ? <a href={entry.delivery.validationUrl} target="_blank" rel="noopener noreferrer">{entry.delivery.check}</a>
            : entry.delivery.check} · {entry.delivery.validatedAt
            ? new Date(entry.delivery.validatedAt).toLocaleString() : "No validation result"}</div>}
          {!entry.delivery.check && entry.delivery.state === "deployed" && <div>No validation check configured</div>}
        </> : <div>Deployment unknown · Check the project environment</div>}
      </div>}
      {entry.ci.failures.map((name, i) => <div key={i}>{entry.ci.links?.[i]
        ? <a href={entry.ci.links[i]!} target="_blank" rel="noopener noreferrer">{name}</a> : name}</div>)}
      {entry.ci.synthetic && <div>Synthetic merge · {entry.ci.synthetic.slice(0,9)}</div>}
      {data.history.length > 1 && <details><summary>Earlier checks</summary>
        {data.history.slice(1).map((prior, i) => <div key={i}>{prior.repository} · {prior.head.slice(0,9)} · CI {prior.ci.state} · {prior.delivery && prior.delivery.environment + " #" + (prior.delivery.id ?? "?") + " " + prior.delivery.state + " · " } {new Date(prior.checkedAt).toLocaleString()}</div>)}
      </details>}
    </>}
  </details>;
}

export function TaskRevision({ task }: { task: HarnessTask }) {
  return task.mergeRequest ? <RevisionPanel key={task.id + task.mergeRequest.url}
    id={task.id} url={task.mergeRequest.url} review={task.forgeReview} /> : null;
}
