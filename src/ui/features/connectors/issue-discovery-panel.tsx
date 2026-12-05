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

interface DiscoveredIssue {
  key: string;
  title: string;
  url: string;
  taskId?: string;
}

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

export function IssueDiscoveryPanel({ connectionId, provider, disabled }: {
  connectionId: string; provider: ConnectorProviderId; disabled: boolean;
}) {
  const base = `/api/connectors/${encodeURIComponent(connectionId)}`;
  const issues = useGuardedLoad<DiscoveredIssue[]>(base, (url) => api(`${url}/issues`));
  const [syncing, setSyncing] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const noun = provider === "clickup" ? "tasks" : "issues";

  async function sync() {
    setSyncing(true);
    try {
      const results = await api<DiscoveredIssue[]>(`${base}/import`, { method: "POST" });
      if (!results) throw new Error("No response from the connector.");
      issues.setData(results);
      toast(`Synced ${noun}.`);
    } catch (error) {
      errorToast((error as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  async function start(issue: DiscoveredIssue) {
    setStarting(issue.key);
    try {
      const task = await api<{ id: string }>(`${base}/issues/start`, {
        method: "POST", body: JSON.stringify({ key: issue.key })
      });
      if (!task) throw new Error("No ticket was returned.");
      requestRefresh();
      navigate("task", task.id);
    } catch (error) {
      errorToast((error as Error).message);
      issues.retry();
    } finally {
      setStarting(null);
    }
  }

  return (
    <EditRowList title={`Open ${noun}`} actions={
      <button class="btn" type="button" disabled={disabled || syncing || starting !== null || issues.status === "loading"}
        aria-busy={syncing} onClick={() => void sync()}>
        {syncing ? "Syncing…" : `Sync ${noun}`}
      </button>
    }>
      {issues.status === "error" ? (
        <CatalogNotice title={`Could not load ${noun}`} message={issues.error} onRetry={issues.retry} />
      ) : issues.status === "loading" ? (
        <div class="catalog-empty" role="status">Loading {noun}…</div>
      ) : issues.data?.length ? issues.data.map((issue) => (
        <div key={issue.key} class="edit-row is-static connector-import-row">
          <SourceTitle provider={provider} url={issue.url} title={issue.title} />
          {issue.taskId ? (
            <button type="button" class="btn btn-sm" aria-label={`Open local ticket for ${issue.title}`}
              onClick={() => navigate("task", issue.taskId)}>Open ticket</button>
          ) : (
            <button type="button" class="btn btn-sm" aria-label={`Start work on ${issue.title}`}
              disabled={starting !== null || syncing} aria-busy={starting === issue.key} onClick={() => void start(issue)}>
              {starting === issue.key ? "Starting…" : "Start work"}
            </button>
          )}
        </div>
      )) : <div class="catalog-empty">No discovered {noun}.</div>}
    </EditRowList>
  );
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
