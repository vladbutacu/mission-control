import { useCatalogState } from "@ui/shared/components/catalog-session.js";
import type {
  ConnectorConnection,
  ProjectSelection,
  ConnectorResourceOption,
  ConnectorsState
} from "../../../core/types.ts";
import { useEffect, useMemo, useState } from "preact/hooks";
import { GoogleDetail, useGoogleSettings, isGoogle } from "./google-detail.js";
import { api } from "@ui/data/api.js";
import { parseHash } from "@ui/app/router.js";
import { ui } from "@ui/app/state.js";
import { toast, errorToast } from "@ui/overlays/toast.js";
import {
  Catalog,
  DetailPanel,
  subscribedListCount
} from "./connector-view-components.js";

function connectorsState(): ConnectorsState {
  const raw = ui.data?.connectors;
  if (!raw || typeof raw !== "object") {
    return { providers: [], connections: [] };
  }
  return raw as ConnectorsState;
}

function connectorTarget() {
  const { query } = parseHash();
  return { provider: query.get("provider") ?? "", account: query.get("account") };
}

function ConnectorsView({ state }: { state: ConnectorsState }) {
  const [synced, setSynced] = useState(new Map<string, { account: ConnectorConnection; resources: ConnectorResourceOption[] }>());
  const [syncingClickUpConnectionIds, setSyncingClickUpConnectionIds] = useState<Set<string>>(new Set());
  const active = state.connections.filter(row => row.status === "connected");
  const [choices, setChoices] = useCatalogState<Record<string, string | null>>("connectors.accounts", () =>
    Object.fromEntries(state.providers.map(provider => {
      const accounts = active.filter(row => row.providerId === provider.id);
      return [provider.id, accounts.length === 1 ? accounts[0]?.id ?? "" : ""];
    }))
  );
  function choose(provider: string, id: string | null) {
    if (target.provider === provider) setTarget({ provider, account: null });
    setChoices(previous => ({ ...previous, [provider]: id }));
  }
  const [announcement, setAnnouncement] = useState("");
  const [query, setQuery] = useCatalogState("connectors.query", "");
  const [link] = useState(connectorTarget);
  const [target, setTarget] = useCatalogState("connectors.target", link, !!link.provider);
  const selectedId = target.provider;
  function setSelectedId(provider: string) { setTarget({ provider, account: null }); }

  const providers = state.providers;
  const google = useGoogleSettings(providers.some(provider => isGoogle(provider.id)));
  const catalogAccounts = [...active, ...(google.settings?.accounts ?? []).map(account => ({
    providerId: account.providerId, accountLabel: account.email
  }))];

  // Default selection: first connected provider, else first provider.
  useEffect(() => {
    if (!providers.length || providers.some((p) => p.id === selectedId)) return;
    const firstConnected = providers.find((p) => state.connections.some(row => row.providerId === p.id && row.status === "connected"));
    setSelectedId(firstConnected?.id ?? providers[0]?.id ?? "");
  }, [providers, state.connections, selectedId]);

  useEffect(() => {
    function selectFromHash() {
      const next = connectorTarget();
      if (next.provider) setTarget(next);
    }
    window.addEventListener("hashchange", selectFromHash);
    const { query: hashQuery } = parseHash();
    const connected = hashQuery.get("connected");
    if (connected) {
      toast(`${connected} connected.`, { tone: "success" });
      window.location.hash = "#/settings?section=connectors";
    }
    return () => window.removeEventListener("hashchange", selectFromHash);
  }, []);

  async function handleConnectToken(providerId: string, token: string): Promise<void> {
    const result = await api<ConnectorConnection>(`/api/connectors/${providerId}/connect`, {
      method: "POST",
      body: JSON.stringify({ method: "token", token, ...(selectedConnection ? { connectionId: selectedConnection.id } : { enroll: true }) })
    });
    if (!selectedConnection && result?.id) choose(providerId, result.id);
    toast(`${providerId} connected.`, { tone: "success" });
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  async function handleConnectGh(): Promise<void> {
    const result = await api<ConnectorConnection>("/api/connectors/github/connect", {
      method: "POST",
      body: JSON.stringify({ method: "gh", enroll: true })
    });
    if (result?.id) choose("github", result.id);
    toast("GitHub connected via CLI.", { tone: "success" });
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  // The connection dialog asks first (inline confirm) and shows any error itself.
  async function handleDisconnect(connectionId: string): Promise<void> {
    setAnnouncement("");
    await api(`/api/connectors/${encodeURIComponent(connectionId)}`, { method: "DELETE" });
    if (selectedProvider) choose(selectedProvider.id, "");
    setAnnouncement("Account disconnected.");
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  async function handleProjects(connectionId: string, projectIds: string[], expectedProjectIds: ProjectSelection) {
    setAnnouncement("");
    await api(`/api/connectors/${encodeURIComponent(connectionId)}`, {
      method: "PATCH", body: JSON.stringify({ config: { projectIds }, expectedProjectIds })
    });
    setAnnouncement("Projects saved.");
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  async function handleClickUpListChange(
    connectionId: string,
    listIds: string[],
    resources: ConnectorResourceOption[],
    projectBindings: Record<string, string>
  ): Promise<void> {
    const first = resources[0];
    if (selectedConnection?.id !== connectionId) throw new Error("Choose a ClickUp account.");
    const currentClickUp = selectedConnection.config.clickup ?? {};
    await api(`/api/connectors/${encodeURIComponent(connectionId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        config: {
          clickup: {
            ...currentClickUp,
            teamId: first?.meta?.["teamId"] ?? currentClickUp.teamId ?? "",
            listId: listIds[0] ?? "",
            subscribedListIds: listIds,
            listProjectBindings: projectBindings
          }
        }
      })
    });
    toast(listIds.length === 1 ? "ClickUp list saved." : "ClickUp lists saved.");
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  async function handleSyncClickUpLists(connectionId: string): Promise<void> {
    if (syncingClickUpConnectionIds.has(connectionId) || selectedConnection?.id !== connectionId) return;
    setSyncingClickUpConnectionIds(previous => new Set(previous).add(connectionId));
    try {
      const resources = await api<ConnectorResourceOption[]>(`/api/connectors/${encodeURIComponent(connectionId)}/resources?refresh=1`);
      setSynced(previous => new Map(previous).set(connectionId, { account: selectedConnection, resources: resources ?? [] }));
      toast("ClickUp lists synced.", { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      errorToast((err as Error).message);
    } finally {
      setSyncingClickUpConnectionIds(previous => {
        const next = new Set(previous);
        next.delete(connectionId);
        return next;
      });
    }
  }

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === selectedId) ?? providers[0],
    [providers, selectedId]
  );
  const accounts = active.filter(row => row.providerId === selectedProvider?.id);
  const choice = selectedProvider ? (selectedProvider.id === target.provider ? target.account : null) ?? choices[selectedProvider.id] : undefined;
  const selectedConnection = accounts.find(row => row.id === choice);
  const refreshed = selectedConnection && synced.get(selectedConnection.id);
  const clickUpResources = refreshed && refreshed.account === selectedConnection
    ? refreshed.resources : selectedConnection?.config.clickup?.cachedResources ?? [];

  const count = new Set(catalogAccounts.map(row => row.providerId)).size;
  const polledLists = active.reduce((sum, row) => sum + subscribedListCount(row), 0);
  const health = [
    `${count} provider${count === 1 ? "" : "s"}`,
    `${catalogAccounts.length} account${catalogAccounts.length === 1 ? "" : "s"}`,
    ...(polledLists ? [`polling ${polledLists} ${polledLists === 1 ? "list" : "lists"}`] : [])
  ].join(" · ");

  return (
    <div class="settings-embedded-panel catalog-view">
      <span class="sr-only" role="status">{announcement}</span>
      <div class="catalog-shell">
        <Catalog
          providers={providers}
          connections={catalogAccounts}
          selectedId={selectedProvider?.id ?? ""}
          query={query}
          health={health}
          onQuery={setQuery}
          onSelect={setSelectedId}
        />
        <main class="catalog-detail">
          {selectedProvider && isGoogle(selectedProvider.id) ? (
            <GoogleDetail key={selectedProvider.id + "/" + (target.account ?? "")}
              provider={selectedProvider} google={google} linked={selectedProvider.id === selectedId ? target.account : null} />
          ) : selectedProvider ? (
            <DetailPanel
              key={selectedProvider.id}
              provider={selectedProvider}
              {...(selectedConnection ? { connection: selectedConnection } : {})}
              {...(accounts.length ? { picker: {
                accounts,
                selected: choice === null ? null : selectedConnection?.id ?? "",
                onSelect: (id: string | null) => choose(selectedProvider.id, id)
              } } : {})}
              resources={clickUpResources}
              projects={ui.data?.projects ?? []}
              syncing={!!selectedConnection && syncingClickUpConnectionIds.has(selectedConnection.id)}
              handlers={{
                onConnectToken: handleConnectToken,
                onConnectGh: () => handleConnectGh().catch((err: unknown) => errorToast((err as Error).message)),
                onProjects: handleProjects,
                onDisconnect: handleDisconnect,
                onSync: (connectionId) => void handleSyncClickUpLists(connectionId),
                onListChange: handleClickUpListChange
              }}
            />
          ) : (
            <p class="catalog-empty">No connectors available.</p>
          )}
        </main>
      </div>
    </div>
  );
}

export function ConnectorsPanel() {
  return <ConnectorsView state={connectorsState()} />;
}
