import { useState } from "preact/hooks";
import type { HarnessTask } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";

type Team = NonNullable<HarnessTask["reviewTeamConfig"]>;
type Preview = { ref: string; config: Team };

function Cost({ billing, rates }: Team["roles"][number]["estimatedCost"]) {
  if (billing !== "metered" || !rates) return <>{billing}</>;
  return <>~${((rates.input * 10000 + rates.output * 1000) / 1e6).toFixed(3)} for 10k input and 1k output tokens</>;
}

export function ReviewTeamPanel({ task }: { task: HarnessTask }) {
  const [preview, show] = useState<Preview | null>(null);
  const [saved, pin] = useState<Team>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const team = task.reviewTeamConfig ?? saved;
  const config = team ?? preview?.config;
  const workflow = task.workflowRun;
  if (!team && (!workflow || !["code-feature", "code-feature-v2", "code-feature-v3"].includes(workflow.workflowId) ||
    task.resolution || task.upstream?.closedAt || workflow.completedSteps?.includes("review"))) return null;
  const url = "/api/tasks/" + encodeURIComponent(task.id) + "/review-team";
  async function submit() {
    wait(true);
    fail("");
    try {
      if (!preview) {
        const data = await api<Preview>(url);
        if (!data) throw Error("Preview unavailable.");
        show(data);
      } else {
        const data = await api<Team>(url, { method: "POST", body: JSON.stringify({ ref: preview.ref }) });
        if (!data) throw Error("Review team unavailable.");
        pin(data);
        document.dispatchEvent(new CustomEvent("harness:refresh"));
      }
    } catch (cause) {
      show(null);
      fail(cause instanceof Error ? cause.message : "Review team unavailable.");
    } finally { wait(false); }
  }
  return <section aria-label="Specialist reviews">
    <h3 class="tk-h">{team ? "Review team" : "Single reviewer"}</h3>
    {config && <>
      <p>Version {config.version} · {config.maxConcurrency} parallel reviews · Read only</p>
      {config.roles.map(role => <div key={role.id} class="tk-desc">
        <strong>{role.label}</strong> · {role.model.name ?? role.model.modelPoolId} · <Cost {...role.estimatedCost} />
        <p>{role.instructions}</p>
        <p>Skills · {role.skills.join(", ") || "None"}</p>
        <p>Evidence · {role.permittedEvidence.join(", ")}</p>
      </div>)}
    </>}
    {error && <p role="alert">{error}</p>}
    {!team && <>
      {preview && <p>This selection stays with the ticket for all code reviews.</p>}
      <button type="button" class="btn" disabled={busy} onClick={submit}>{preview ? "Use both reviewers" : "Preview review team"}</button>
      {preview && <button type="button" class="btn" disabled={busy} onClick={() => show(null)}>Cancel</button>}
    </>}
    {task.reviewTeamRuns?.map(run => <details class="tk-adv" key={run.id}>
      <summary>{run.snapshot.candidateRevision.slice(0, 10)} · {(run.decision ?? run.status).replaceAll("_", " ")}
        {run.disagreement && " · Reviewers disagree"}</summary>
      {run.findings?.map((finding, i) => <p key={i}><strong>{finding.title}</strong> · {finding.roles.join(", ")}
        <br />{finding.rationale}<br />{finding.filePath} {finding.startLine} {finding.evidence}</p>)}
      {config?.roles.map(role => {
        const result = run.roleResults[role.id];
        return <details key={role.id}>
          <summary>{role.label} · {result?.status === "completed" ? result.verdict.decision : result?.status ?? "missing"}</summary>
          {result?.status === "failed" && <p>{result.error}</p>}
          {result?.status === "completed" && <>
            <p>{result.verdict.summary}</p>
            {result.verdict.findings.map((item, i) => <p key={i}>{item.title} · {item.filePath} {item.startLine} {item.evidence}</p>)}
          </>}
        </details>;
      })}
    </details>)}
  </section>;
}
