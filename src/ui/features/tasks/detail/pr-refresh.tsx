import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import type { HarnessTask } from "@ui/app/types.js";

type RefreshResponse = { outcome: string };
const pending = new Map<string, Promise<RefreshResponse | null>>();

function refreshPr(id: string, url: string): Promise<RefreshResponse | null> {
  const key = JSON.stringify([id, url]);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = api<RefreshResponse>(`/api/tasks/${encodeURIComponent(id)}/refresh-pr`, { method: "POST" })
    .finally(() => { pending.delete(key); });
  pending.set(key, request);
  return request;
}

export function PrRefresh({ task }: { task: HarnessTask }) {
  const request = task.mergeRequest;
  if (!request || request.state === "merged" || request.mergedAt || task.resolution === "cancelled") return null;
  return <PrRefreshControl key={JSON.stringify([task.id, request.provider, request.number, request.url])} task={task} />;
}

function PrRefreshControl({ task }: { task: HarnessTask }) {
  const url = task.mergeRequest?.url;
  const label = task.mergeRequest?.provider === "gitlab" ? "MR" : "PR";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function refresh() {
    if (!url) return;
    setBusy(true);
    setError(false);
    try {
      const result = await refreshPr(task.id, url);
      if (!result || result.outcome === "unknown") setError(true);
      requestRefresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (url) void refresh();
  }, [task.id, url]);

  if (!url) return null;
  return <>
    <dt>{label} status</dt>
    <dd>
      <button type="button" class="tk-property" disabled={busy} onClick={() => void refresh()}>
        {busy ? "Refreshing…" : `Refresh ${label} status`}
      </button>
      {error && <span role="alert">Couldn’t refresh {label} status. Showing the last known state. Retry.</span>}
    </dd>
  </>;
}
