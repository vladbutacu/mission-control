import { useState } from "preact/hooks";
import type { ConnectorProviderId } from "../../../core/types.ts";
import { navigate } from "@ui/app/router.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { confirm } from "@ui/overlays/confirm.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { CatalogNotice, useGuardedLoad } from "@ui/shared/components/catalog-controls.js";
import { EditRowList } from "@ui/shared/components/edit-row.js";
import { ticketLink } from "@ui/shared/ticket-link.js";

interface LegacyPlan {
  id: string;
  title: string;
  url: string;
}

function SourceTitle({ title, url, provider }: { title: string; url: string; provider: ConnectorProviderId }) {
  const link = ticketLink(provider, url);
  return (
    <span class="edit-row-main">
      <span class="edit-row-label">
        {link ? <a href={link.url} target="_blank" rel="noopener noreferrer">{title}</a> : title}
      </span>
    </span>
  );
}

interface Destination {
  id: string;
  checkedAt: string | null;
  partial: boolean;
  projects: Array<{ id: string; name: string }>;
}

export function BacklogLinks({ connectionId }: { connectionId: string }) {
  const snapshot = useGuardedLoad<Destination>(connectionId, async id => {
    const counts = await api<{ destinations: Destination[] }>("/api/projects/backlog/counts");
    return counts?.destinations?.find(entry => entry.id === id);
  });
  const destination = snapshot.data;
  return <section class="edit-row-section">
    <h3 class="edit-row-section-title">Project backlogs</h3>
    {snapshot.status === "error" && <CatalogNotice title="Sync status unavailable" message={snapshot.error} onRetry={snapshot.retry} />}
    {destination && <div class="muted">
      {destination.checkedAt ? "Last sync · " + new Date(destination.checkedAt).toLocaleString() : "No sync recorded"}
      {destination.partial && " · Partial results"}
    </div>}
    <div class="backlog-meta">
      {destination?.projects.map(project => <button key={project.id} type="button" class="btn"
        onClick={() => navigate("project", project.id, { projectTab: "backlog" })}>{project.name}</button>)}
      <button type="button" class="btn"
        onClick={() => navigate("project", "~unassigned", { projectTab: "backlog" })}>Unassigned</button>
    </div>
  </section>;
}

export function LegacyPullRequestPlans() {
  const base = "/api/connectors/legacy-pr-plans";
  const plans = useGuardedLoad<LegacyPlan[]>(base, (url) => api(url));
  const [busy, setBusy] = useState(false);
  if (plans.status === "error") {
    return <CatalogNotice title="Could not load imported PR plans" message={plans.error} onRetry={plans.retry} />;
  }
  if (!plans.data?.length) return null;
  const listed = plans.data;

  async function dismiss() {
    setBusy(true);
    try {
      const accepted = await confirm({
        title: "Dismiss imported PR plans?",
        message: `Close ${listed.length} local ${listed.length === 1 ? "plan" : "plans"} in Mission Control. This only affects local plans.`,
        confirmLabel: "Dismiss locally"
      });
      if (!accepted) return;
      const result = await api<{ dismissed: number }>(`${base}/dismiss`, {
        method: "POST", body: JSON.stringify({ ids: listed.map((plan) => plan.id) })
      });
      if (!result) throw new Error("No dismissal result was returned.");
      toast(`Dismissed ${result.dismissed} local ${result.dismissed === 1 ? "plan" : "plans"}.`);
      plans.retry();
      requestRefresh();
    } catch (error) {
      errorToast((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditRowList title="Imported PR plans" actions={
      <button class="btn" type="button" disabled={busy} onClick={() => void dismiss()}>Dismiss locally</button>
    }>
      {listed.map((plan) => (
        <div key={plan.id} class="edit-row is-static connector-import-row">
          <SourceTitle provider="github" url={plan.url} title={plan.title} />
          <button type="button" class="btn btn-sm" aria-label={`Review local plan for ${plan.title}`}
            onClick={() => navigate("task", plan.id)}>Review plan</button>
        </div>
      ))}
    </EditRowList>
  );
}
