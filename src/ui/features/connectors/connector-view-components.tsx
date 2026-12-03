import type {
  ConnectorConnection,
  ConnectorProviderStatus,
  ConnectorResourceOption
} from "../../../core/types.ts";
import type { ProjectSummary } from "@ui/app/types.js";
import { withPending } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { CatalogEmpty, CatalogListHead, CatalogSearch, CatalogStatus } from "@ui/shared/components/catalog-controls.js";
import { EditRowList } from "@ui/shared/components/edit-row.js";
import { ClickUpListControl } from "./clickup-list-control.js";
import { ClickUpTicketSyncPanel } from "./clickup-ticket-sync-panel.js";
import { ConnectSection, ConnectionSection } from "./connection-section.js";
import { ConnectorLogo } from "./connector-logo.js";

export function connectionForProvider(
  connections: ConnectorConnection[],
  providerId: ConnectorProviderStatus["id"]
): ConnectorConnection | undefined {
  return connections.find((connection) => connection.providerId === providerId && connection.status !== "disconnected");
}

export function subscribedListCount(connection?: ConnectorConnection): number {
  if (!connection) return 0;
  const ids = new Set([
    ...(connection.config.clickup?.subscribedListIds ?? []),
    ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])
  ]);
  return ids.size;
}

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function SpinningIcon({ name, size = 16, spinning = false }: { name: string; size?: number; spinning?: boolean }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size, spinning ? "icon icon-spin" : "icon") }} />;
}

function StatusBadge({ connection }: { connection?: ConnectorConnection }) {
  if (!connection) {
    return (
      <span class="catalog-badge is-off">
        <span class="catalog-badge-dot" />
        Not connected
      </span>
    );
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

function CatalogItem({
  provider,
  connection,
  selected,
  onSelect
}: {
  provider: ConnectorProviderStatus;
  connection?: ConnectorConnection;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const connected = connection?.status === "connected";
  const errored = connection?.status === "error";
  const sub = connected || errored ? connection?.accountLabel ?? "Connected" : "Not connected";
  const statusClass = errored ? "is-err" : connected ? "is-ok" : "is-off";

  return (
    <button
      type="button"
      class={`catalog-item${selected ? " is-selected" : ""}${connection ? "" : " is-available"}`}
      data-provider-id={provider.id}
      aria-pressed={selected}
      onClick={() => onSelect(provider.id)}
    >
      <span class="catalog-item-logo">
        <ConnectorLogo providerId={provider.id} />
      </span>
      <span class="catalog-item-meta">
        <span class="catalog-item-name">{provider.displayName}</span>
        <span class="catalog-item-sub">{sub}</span>
      </span>
      {connection ? (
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
  connections: ConnectorConnection[];
  selectedId: string;
  query: string;
  /** "2 connected · polling 3 lists" */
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
    if (connectionForProvider(connections, provider.id)) connected.push(provider);
    else available.push(provider);
  }

  return (
    <aside class="catalog-rail">
      <CatalogListHead title="Connectors" total={providers.length} {...(q ? { shown: connected.length + available.length } : {})}>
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
        scope="Searches connector names and ids."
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
            Connected <span class="catalog-group-count">{connected.length}</span>
          </div>
          {connected.map((provider) => {
            const conn = connectionForProvider(connections, provider.id);
            return (
              <CatalogItem
                key={provider.id}
                provider={provider}
                {...(conn ? { connection: conn } : {})}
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

function IdentityHeader({ provider, connection }: { provider: ConnectorProviderStatus; connection?: ConnectorConnection }) {
  return (
    <header class="catalog-id-head">
      <span class="catalog-id-logo">
        <ConnectorLogo providerId={provider.id} />
      </span>
      <div class="catalog-id-text">
        <div class="catalog-id-title-row">
          <h2 class="catalog-id-title">{provider.displayName}</h2>
          <StatusBadge {...(connection ? { connection } : {})} />
        </div>
        {connection?.status === "error" ? (
          <p class="catalog-id-account">Connection error: {connection.lastError ?? "reconnect to resume sync."}</p>
        ) : null}
      </div>
    </header>
  );
}

function ImportButton({ connectionId, disabled = false, onImport }: { connectionId: string; disabled?: boolean; onImport: (id: string) => Promise<void> }) {
  return (
    <button
      class="btn btn-primary"
      type="button"
      data-import={connectionId}
      disabled={disabled}
      onClick={(event) =>
        void withPending(event.currentTarget as HTMLButtonElement, async () => {
          await onImport(connectionId);
        })
      }
    >
      <Icon name="inbox" size={14} />
      <span>Import now</span>
    </button>
  );
}

export interface DetailHandlers {
  onConnectToken: (providerId: string, token: string) => Promise<void>;
  onConnectGh: () => Promise<void>;
  onDisconnect: (connectionId: string) => Promise<void>;
  onSync: (connectionId: string) => void;
  onImport: (connectionId: string) => Promise<void>;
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
  resources,
  projects,
  syncing,
  handlers
}: {
  provider: ConnectorProviderStatus;
  connection?: ConnectorConnection;
  resources: ConnectorResourceOption[];
  projects: ProjectSummary[];
  syncing: boolean;
  handlers: DetailHandlers;
}) {
  const connected = !!connection && connection.status !== "disconnected";
  const isClickUp = provider.id === "clickup";

  return (
    <div class="catalog-detail-inner">
      <IdentityHeader provider={provider} {...(connection ? { connection } : {})} />
      {connected && connection ? (
        <>
          <ConnectionSection
            provider={provider}
            connection={connection}
            onConnectToken={handlers.onConnectToken}
            onDisconnect={handlers.onDisconnect}
          />
          {isClickUp ? (
            <>
              <ClickUpTicketSyncPanel />
              <section class="edit-row-section">
                <div class="edit-row-section-head">
                  <div>
                    <h3 class="edit-row-section-title">Lists</h3>
                    <p class="edit-row-section-desc">Switch a list on to poll it. Click a list to bind it to a project.</p>
                  </div>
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
                    <ImportButton
                      connectionId={connection.id}
                      disabled={subscribedListCount(connection) === 0}
                      onImport={handlers.onImport}
                    />
                  </div>
                </div>
                <ClickUpListControl connection={connection} resources={resources} projects={projects} onChange={handlers.onListChange} />
              </section>
            </>
          ) : (
            <EditRowList title="Import">
              <div class="edit-row is-static connector-import-row">
                <span class="edit-row-main">
                  <span class="edit-row-label">Import open issues</span>
                  <span class="edit-row-hint">
                    Scans all accessible repos and binds open issues to local clones under your projects directory.
                  </span>
                </span>
                <ImportButton connectionId={connection.id} onImport={handlers.onImport} />
              </div>
            </EditRowList>
          )}
        </>
      ) : (
        <ConnectSection provider={provider} onConnectToken={handlers.onConnectToken} onConnectGh={handlers.onConnectGh} />
      )}
    </div>
  );
}
