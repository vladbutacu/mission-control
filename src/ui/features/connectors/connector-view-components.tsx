import { AutomationControl } from "./automation-control.js";
import { useCatalogRail } from "@ui/shared/components/catalog-session.js";
import { Fragment } from "preact";
import { useGhSaveStatus } from "./gh-session.js";
import type {
  ConnectorConnection,
  ProjectSelection,
  ConnectorProviderStatus,
  ConnectorResourceOption
} from "../../../core/types.ts";
import type { ProjectSummary } from "@ui/app/types.js";
import { icon } from "@ui/shell/icons.js";
import { CatalogEmpty, CatalogListHead, CatalogSearch, CatalogStatus } from "@ui/shared/components/catalog-controls.js";
import { IssueDiscoveryPanel, LegacyPullRequestPlans } from "./issue-discovery-panel.js";
import { ClickUpListControl } from "./clickup-list-control.js";
import { ClickUpTicketSyncPanel } from "./clickup-ticket-sync-panel.js";
import { ConnectSection, ConnectionSection } from "./connection-section.js";
import { AccountPicker, accountName, ProjectAssignments } from "./account-picker.js";
import { ConnectorLogo } from "./connector-logo.js";

export function subscribedListCount(connection?: ConnectorConnection): number {
  if (!connection) return 0;
  const ids = new Set([
    ...(connection.config.clickup?.subscribedListIds ?? []),
    ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])
  ]);
  return ids.size;
}

function SpinningIcon({ name, size = 16, spinning = false }: { name: string; size?: number; spinning?: boolean }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size, spinning ? "icon icon-spin" : "icon") }} />;
}

type CliState = Partial<Pick<ConnectorConnection, "authMethod" | "identity">>;
type AccountStatus = Pick<ConnectorConnection, "status" | "lastError"> & CliState;

function requiresVerification(account: CliState) {
  return account.authMethod === "gh_cli" && !account.identity;
}

function StatusBadge({ connection }: { connection?: AccountStatus }) {
  if (!connection) {
    return (
      <span class="catalog-badge is-off">
        <span class="catalog-badge-dot" />
        Not connected
      </span>
    );
  }
  if (requiresVerification(connection)) {
    return <span class="catalog-badge is-warn"><span class="catalog-badge-dot" />Verification required</span>;
  }
  if (connection.status === "error") {
    return (
      <span class="catalog-badge is-err">
        <span class="catalog-badge-dot" />
        Error
      </span>
    );
  }
  return (
    <span class="catalog-badge is-ok">
      <span class="catalog-badge-dot" />
      Connected
    </span>
  );
}

type CatalogAccount = CliState & { providerId: ConnectorProviderStatus["id"]; accountLabel?: string };

function CatalogItem({
  provider,
  accounts = [],
  selected,
  onSelect
}: {
  provider: ConnectorProviderStatus;
  accounts?: CatalogAccount[];
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const connected = accounts.length > 0;
  const sub = accounts.length > 1 ? `${accounts.length} accounts` : accounts[0]?.accountLabel ?? (connected ? "Connected" : "Not connected");
  const verify = accounts.some(requiresVerification);
  const statusClass = verify ? "is-warn" : "is-ok";

  return (
    <button
      type="button"
      class={`catalog-item${selected ? " is-selected" : ""}${connected ? "" : " is-available"}`}
      data-provider-id={provider.id}
      aria-pressed={selected}
      onClick={() => onSelect(provider.id)}
    >
      <span class="catalog-item-logo">
        <ConnectorLogo providerId={provider.id} />
      </span>
      <span class="catalog-item-meta">
        <span class="catalog-item-name">{provider.displayName}</span>
        <span class="catalog-item-sub">{verify ? "Verification required" : sub}</span>
      </span>
      {connected ? (
        <span class={`catalog-item-status ${statusClass}`} aria-hidden="true" />
      ) : (
        <span class="catalog-item-add">Add</span>
      )}
    </button>
  );
}

export function Catalog({
  providers,
  connections,
  selectedId,
  query,
  health,
  onQuery,
  onSelect
}: {
  providers: ConnectorProviderStatus[];
  connections: CatalogAccount[];
  selectedId: string;
  query: string;
  health: string;
  onQuery: (value: string) => void;
  onSelect: (id: string) => void;
}) {
  const q = query.trim().toLowerCase();
  const matches = (provider: ConnectorProviderStatus) =>
    !q || provider.displayName.toLowerCase().includes(q) || provider.id.toLowerCase().includes(q);

  const connected: ConnectorProviderStatus[] = [];
  const available: ConnectorProviderStatus[] = [];
  for (const provider of providers) {
    if (!matches(provider)) continue;
    if (connections.some(row => row.providerId === provider.id)) connected.push(provider);
    else available.push(provider);
  }

  return (
    <aside ref={useCatalogRail("connectors")} class="catalog-rail connector-rail">
      <CatalogListHead title="Providers" total={providers.length} {...(q ? { shown: connected.length + available.length } : {})}>
        <span class="catalog-health-line">
          <span class="catalog-health-dot" aria-hidden="true" />
          {health}
        </span>
      </CatalogListHead>
      <CatalogSearch
        label="Search connectors"
        placeholder="Search connectors"
        value={query}
        onInput={onQuery}
      />
      <CatalogStatus
        message={
          q
            ? connected.length + available.length
              ? `${connected.length + available.length} connector${connected.length + available.length === 1 ? "" : "s"} match “${query.trim()}”.`
              : `No connectors match “${query.trim()}”.`
            : ""
        }
      />

      {connected.length ? (
        <div class="catalog-group">
          <div class="catalog-group-head">
            {connections.some(requiresVerification) ? "Configured" : "Connected"} <span class="catalog-group-count">{connected.length}</span>
          </div>
          {connected.map((provider) => {
            const accounts = connections.filter(row => row.providerId === provider.id);
            return (
              <CatalogItem
                key={provider.id}
                provider={provider}
                accounts={accounts}
                selected={selectedId === provider.id}
                onSelect={onSelect}
              />
            );
          })}
        </div>
      ) : null}

      {available.length ? (
        <div class="catalog-group">
          <div class="catalog-group-head">
            Available to add <span class="catalog-group-count">{available.length}</span>
          </div>
          {available.map((provider) => (
            <CatalogItem
              key={provider.id}
              provider={provider}
              selected={selectedId === provider.id}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}

      {q && !connected.length && !available.length ? (
        <CatalogEmpty
          noun="connectors"
          query={query}
          searched="connector names and ids"
          onClear={() => onQuery("")}
        />
      ) : null}
    </aside>
  );
}

export function IdentityHeader({ provider, connection, choosing }: { choosing: boolean; provider: ConnectorProviderStatus; connection?: AccountStatus }) {
  return (
    <header class="catalog-id-head">
      <span class="catalog-id-logo">
        <ConnectorLogo providerId={provider.id} />
      </span>
      <div class="catalog-id-text">
        <div class="catalog-id-title-row">
          <h2 class="catalog-id-title">{provider.displayName}</h2>
          {!choosing ? <StatusBadge {...(connection ? { connection } : {})} /> : null}
        </div>
        {connection?.status === "error" ? (
          <p class="catalog-id-account">Connection error: {connection.lastError ?? "reconnect to resume sync."}</p>
        ) : null}
      </div>
    </header>
  );
}

export interface DetailHandlers {
  onConnectToken: (providerId: string, token: string) => Promise<void>;
  onConnectGh: () => Promise<void>;
  onDisconnect: (connectionId: string) => Promise<void>;
  onProjects?: (connectionId: string, ids: string[], expectedProjectIds: ProjectSelection) => Promise<void>;
  onSync: (connectionId: string) => void;
  onListChange: (
    connectionId: string,
    listIds: string[],
    resources: ConnectorResourceOption[],
    projectBindings: Record<string, string>
  ) => Promise<void>;
}

export function DetailPanel({
  provider,
  connection,
  picker,
  resources,
  projects,
  syncing,
  handlers
}: {
  provider: ConnectorProviderStatus;
  connection?: ConnectorConnection;
  picker?: Parameters<typeof AccountPicker>[0] & { accounts: ConnectorConnection[] };
  resources: ConnectorResourceOption[];
  projects: ProjectSummary[];
  syncing: boolean;
  handlers: DetailHandlers;
}) {
  const connected = !!connection && connection.status === "connected";
  const isClickUp = provider.id === "clickup";
  const saveStatus = useGhSaveStatus(connection);
  // A session change invalidates any open confirmation and the old issue discovery scope.
  const sessionKey = connection?.authMethod === "gh_cli"
    ? JSON.stringify([connection.id, connection.accountLabel, connection.identity?.generation, connection.connectedAt])
    : connection?.id;

  return (
    <div class="catalog-detail-inner">
      <IdentityHeader provider={provider} choosing={!!picker && !connection} {...(connection ? { connection } : {})} />
      {picker ? <AccountPicker {...picker} /> : null}
      {connected && connection ? (
        <Fragment key={connection.id}>
          <ConnectionSection
            sessionKey={sessionKey}
            saveStatus={saveStatus}
            provider={provider}
            connection={connection}
            name={accountName(connection, picker?.accounts ?? [])}
            onConnectToken={handlers.onConnectToken}
            onDisconnect={handlers.onDisconnect}
          >
            {!isClickUp && picker && handlers.onProjects ? (
              <ProjectAssignments connection={connection} accounts={picker.accounts} projects={projects} onSave={handlers.onProjects} />
            ) : null}
          </ConnectionSection>
          {isClickUp ? (
            <>
              <ClickUpTicketSyncPanel />
              <section class="edit-row-section">
                <div class="edit-row-section-head">
                  <h3 class="edit-row-section-title">Lists</h3>
                  <div class="edit-row-section-actions">
                    <button
                      class="btn"
                      type="button"
                      data-sync-clickup-lists={connection.id}
                      disabled={syncing}
                      onClick={() => handlers.onSync(connection.id)}
                    >
                      <SpinningIcon name="refresh" size={14} spinning={syncing} />
                      <span>Sync lists</span>
                    </button>
                  </div>
                </div>
                <ClickUpListControl connection={connection} resources={resources} projects={projects} onChange={handlers.onListChange} />
              </section>
            </>
          ) : null}
          {!requiresVerification(connection) && connection.identity && (
            <AutomationControl key={sessionKey + "-automation"} id={connection.id} provider={connection.providerId}
              account={connection.accountLabel || connection.identity.subject} />
          )}
          {!requiresVerification(connection) && (
            <IssueDiscoveryPanel key={sessionKey} connectionId={connection.id} provider={connection.providerId}
              disabled={!!saveStatus || (isClickUp && subscribedListCount(connection) === 0)} />
          )}
        </Fragment>
      ) : picker && picker.selected !== null ? null : (
        <ConnectSection provider={provider} onConnectToken={handlers.onConnectToken} onConnectGh={handlers.onConnectGh} />
      )}
      {provider.id === "github" ? <LegacyPullRequestPlans /> : null}
    </div>
  );
}
