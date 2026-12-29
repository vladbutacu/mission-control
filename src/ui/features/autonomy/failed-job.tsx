import "./failed-job.css";
import { useEffect, useRef, useState } from "preact/hooks";
import type { FailedJobInspection } from "../../../shared/failed-job.js";
import type { AutonomyJob } from "@ui/app/types.js";
import { ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { openArtifactViewer } from "@ui/overlays/slideover.js";
import { openProjectDialog } from "@ui/features/projects/project-dialog.js";

function HistoryEntry({ reason, runId }: { reason: string; runId?: string }) {
  return <p>{reason} {runId && <button class="btn btn-sm btn-ghost" type="button" onClick={() =>
    void openArtifactViewer(`/api/runs/${encodeURIComponent(runId)}/artifacts/summary.md`, "Run summary")
  }>Run summary</button>}</p>;
}

export function FailedJobDetails({ job, projectId }: { job: AutonomyJob; projectId?: string }) {
  const [detail, setDetail] = useState<FailedJobInspection>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const inFlight = useRef(false);
  const request = useRef<{ id: string; time: string } | undefined>(undefined);
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const endpoint = `/api/autonomy/failed-jobs/${encodeURIComponent(job.id)}`;
  async function inspect() {
    const value = await api<FailedJobInspection>(endpoint + query);
    if (!value) throw Error("Job inspection unavailable.");
    return value;
  }
  useEffect(() => {
    let active = true;
    setDetail(undefined);
    setError("");
    void inspect().then(value => { if (active) setDetail(value); })
      .catch(() => { if (active) setError("Job inspection unavailable. Refresh to try again."); });
    return () => { active = false; };
  }, [endpoint, query, job.lastRunAt, job.lastStatus, job.status, job.needsReview, job.reviewId]);

  async function retry() {
    if (inFlight.current || !detail?.time || detail.action !== "run") return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    if (!request.current || request.current.time !== detail.time) {
      request.current = { id: crypto.randomUUID(), time: detail.time };
    }
    try {
      const result = await api<{ status: string; summary: string }>(endpoint + "/retry" + query, {
        method: "POST", body: JSON.stringify({ requestId: request.current.id, failureAt: request.current.time })
      });
      if (result) toast(result.summary, { tone: result.status === "completed" ? "success" : "error" });
      request.current = undefined;
    } catch {
      setError("The response was lost or the job changed. Check the current status before retrying.");
    } finally {
      try { setDetail(await inspect()); }
      catch { setDetail(undefined); setError("Job status is unavailable. Refresh to check the outcome."); }
      document.dispatchEvent(new Event("harness:refresh"));
      inFlight.current = false;
      setBusy(false);
    }
  }

  function review() {
    if (!detail?.reviewId) return;
    document.dispatchEvent(new CustomEvent("harness:open-job", { detail: {
      id: detail.reviewId, jobId: job.id, ...(projectId ? { projectId } : {}), label: job.title
    } }));
  }

  const project = ui.data?.projects?.find(item => item.id === projectId);
  const time = detail?.time ?? job.lastRunAt;
  return <div class="failed-job-details">
    <p>{detail?.reason ?? job.lastSummary ?? "No reason was recorded."}
      {time && <> · <time dateTime={time}>{new Date(time).toLocaleString()}</time></>}</p>
    {error && <p role="alert">{error}</p>}
    {detail && <>
      {detail.run?.artifacts.includes("summary.md") &&
        <button class="btn btn-sm btn-ghost" type="button" onClick={() => void openArtifactViewer(
          `/api/runs/${encodeURIComponent(detail.run!.id)}/artifacts/summary.md`, "Run summary"
        )}>Run evidence</button>}
      {detail.correction === "agents" && <button class="btn btn-sm btn-ghost" type="button"
        onClick={() => navigate("settings", null, { settingsSection: "agents" })}>Agent settings</button>}
      {detail.correction === "project" && project && <button class="btn btn-sm btn-ghost" type="button"
        onClick={() => openProjectDialog(project)}>Edit project</button>}
      {!detail.run?.artifacts.includes("summary.md") && <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>Scoped diagnostics</summary>
        {!projectId && <button type="button" class="btn btn-sm btn-ghost" onClick={() => navigate("maintenance")}>Maintenance history</button>}
        {projectId && <button class="btn btn-sm btn-ghost" type="button"
          onClick={() => navigate("project", projectId, { projectTab: "runs" })}>Project run history</button>}
        {detail.history.length ? detail.history.map((entry, index) => <HistoryEntry key={index} {...entry} />)
          : <p>No additional run evidence is recorded.</p>}
      </details>}
      {detail.action === "run" && job.status === "active" && !job.needsReview && <button class="btn btn-sm btn-ghost" type="button" disabled={busy}
        onClick={() => void retry()}>{busy ? "Running…" : "Run again"}</button>}
      {detail.action === "review" && !job.needsReview && <button class="btn btn-sm btn-ghost" type="button" onClick={review}>Review</button>}
      {detail.action === "paused" && <p>Paused. Enable the job or project before starting.</p>}
      {detail.action === "running" && <p>The job is already running.</p>}
    </>}
  </div>;
}

export function FailedJobHistory({ jobId, projectId }: { jobId: string; projectId?: string }) {
  const [detail, setDetail] = useState<FailedJobInspection>();
  const [error, setError] = useState("");
  async function load() {
    if (detail) return;
    try {
      const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
      const value = await api<FailedJobInspection>(`/api/autonomy/failed-jobs/${encodeURIComponent(jobId)}` + query);
      if (!value) throw Error();
      setDetail(value);
    } catch { setError("Job history is unavailable."); }
  }
  return <div class="failed-job-details">
    <details onToggle={event => { if (event.currentTarget.open) void load(); }}>
      <summary>Failure history</summary>
      {error && <p role="alert">{error}</p>}
      {detail && (detail.history.length
        ? detail.history.map((entry, index) => <HistoryEntry key={index} {...entry} />)
        : <p>No failures recorded.</p>)}
    </details>
  </div>;
}
