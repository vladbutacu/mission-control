import type { ConnectorConnection, ConnectorsState } from "../../../core/types.ts";
import { useSyncExternalStore } from "preact/compat";
import { useEffect } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";

export interface GhPreview {
  login: string;
  subject: string;
}

export async function previewGhSession(id: string) {
  const preview = await api<GhPreview>(`/api/connectors/${encodeURIComponent(id)}/gh-preview`, { method: "POST" });
  if (!preview || typeof preview.login !== "string" || !preview.login ||
      typeof preview.subject !== "string" || !/^[1-9]\d*$/.test(preview.subject)) {
    throw new Error("Could not read the GitHub CLI account. Close and try again.");
  }
  return preview;
}

// Save ownership outlives the selected account, provider and Settings panel. A failed
// dashboard refresh leaves the same cached row in place. Only the connector scope
// publishes new rows; changing selections or remounting Settings isn't a reload.
type SaveGuard = { status: "saving" } | { status: "unknown"; snapshot: ConnectorConnection }
  | { status: "saved"; generation: number };
export type GhSaveStatus = SaveGuard["status"];
const guards = new Map<string, SaveGuard>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setGuard(id: string, guard?: SaveGuard) {
  if (guard) guards.set(id, guard);
  else guards.delete(id);
  for (const listener of listeners) listener();
}

function dashboardRow(id: string) {
  return ui.data?.connectors.connections.find(row => row.id === id);
}

function blocked(connection: ConnectorConnection, guard?: SaveGuard) {
  if (guard?.status === "unknown") return guard.snapshot === connection || dashboardRow(connection.id) !== connection;
  if (guard?.status === "saved") return (connection.identity?.generation ?? 0) < guard.generation;
  return guard?.status === "saving";
}

export function useGhSaveStatus(connection?: ConnectorConnection) {
  const guard = useSyncExternalStore(subscribe, () => connection && guards.get(connection.id));
  const locked = connection && blocked(connection, guard);
  useEffect(() => {
    if (connection && guard && !locked && guards.get(connection.id) === guard) setGuard(connection.id);
  }, [connection, guard, locked]);
  return locked ? guard?.status : undefined;
}

export async function saveGhSession(connection: ConnectorConnection, subject: string) {
  const { id, identity } = connection;
  if (blocked(connection, guards.get(id))) throw new Error("Reload Settings before trying again.");
  const generation = identity?.generation ?? 0;
  const intent = identity ? { refreshGeneration: generation } : { verifySubject: subject };
  function saved(row?: ConnectorConnection | null) {
    return row?.id === id && row.providerId === "github" && row.status === "connected" &&
      row.authMethod === "gh_cli" && row.identity?.subject === subject && row.identity.generation === generation + 1;
  }
  setGuard(id, { status: "saving" });
  let next: SaveGuard | undefined = { status: "saved", generation: generation + 1 };
  try {
    const result = await api<ConnectorConnection>("/api/connectors/github/connect", {
      method: "POST", body: JSON.stringify({ method: "gh", connectionId: id, ...intent })
    });
    if (!saved(result)) throw new Error("Could not confirm the GitHub CLI update.");
  } catch (error) {
    // History delivery or the response can fail after publication. Read before allowing a retry.
    const page = await api<{ data: { connectors: ConnectorsState } }>("/api/state/scopes?scope=connectors").catch(() => null);
    const rows = page?.data?.connectors?.connections;
    const selected = Array.isArray(rows) ? rows.filter(row => row?.id === id) : [];
    const current = selected.length === 1 ? selected[0] : undefined;
    if (saved(current)) return;
    if (!current || current.providerId !== "github" || current.status !== "connected" || current.authMethod !== "gh_cli" ||
        current.connectedAt !== connection.connectedAt || current.accountLabel !== connection.accountLabel ||
        current.identity?.generation !== identity?.generation || current.identity?.subject !== identity?.subject) {
      next = { status: "unknown", snapshot: dashboardRow(id) ?? connection };
      throw new Error("Could not confirm the current account. Reload Settings before trying again.");
    }
    next = undefined;
    throw error;
  } finally {
    setGuard(id, next);
    requestRefresh();
  }
}
