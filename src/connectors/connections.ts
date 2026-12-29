import { scanDiscovery, type ScanOptions } from "./discovery-coverage.ts";
import type { DiscoveryResult } from "../shared/connector-coverage.ts";
import { isDeepStrictEqual } from "node:util";
import { identityFor, knownProvider } from "./enrollment.ts";
import { withCredentialStage } from "./rotation.ts";
import { readGhSession } from "./gh-session.ts";
import { isGhAuthenticated } from "./auth/gh-cli.ts";
import { CONNECTOR_PROVIDERS } from "./registry.ts";
import {
  deleteConnection,
  findConnectionByProvider,
  getConnection,
  listConnections,
  resolveConnection,
  retryRetirement,
  saveConnection,
  updateConnectionConfig
} from "./store.ts";
import { getConnectorVault, type ConnectorVault } from "./vault/index.ts";
import { fetchClickUpAccount, fetchClickUpResources, importClickUpTasks } from "./providers/clickup.ts";
import { fetchGithubAccount, fetchGithubResources, importGithubIssues } from "./providers/github.ts";
import { fetchGitlabAccount, fetchGitlabResources, importGitlabIssues } from "./providers/gitlab.ts";
import { setAutonomyJobStatus } from "../autonomy/jobs.ts";
import { loadHarnessSettings } from "../core/settings.ts";
import type {
  ConnectorConnection,
  ProjectSelection,
  ConnectorConnectionConfig,
  ConnectorProviderId,
  ConnectorResourceOption,
  ConnectorsState,
  CreateTaskInput
} from "../core/types.ts";

type FetchLike = typeof fetch;

const CLICKUP_TICKET_SYNC_JOB_ID = "clickup-ticket-sync";

async function setClickUpTicketSyncStatus(root: string, status: "active" | "paused"): Promise<void> {
  try {
    await setAutonomyJobStatus(root, CLICKUP_TICKET_SYNC_JOB_ID, status);
  } catch {
    // Best-effort: disconnect/connect must not fail if the job store is unavailable.
  }
}

interface ConnectOptions {
  fetchImpl?: FetchLike;
  vault?: ConnectorVault;
  actor?: string;
  enroll?: boolean;
  connectionId?: string;
}

interface ProviderAccount {
  id: unknown;
  accountLabel: string;
  teams?: { id: string; name: string }[];
}

async function resolveAccount(
  providerId: ConnectorProviderId,
  token: string,
  fetchImpl: FetchLike
): Promise<ProviderAccount> {
  if (providerId === "github") return fetchGithubAccount(token, fetchImpl);
  if (providerId === "gitlab") return fetchGitlabAccount(token, fetchImpl);
  if (providerId === "clickup") return fetchClickUpAccount(token, fetchImpl);
  throw new Error("Unknown provider.");
}

async function selectTarget(root: string, provider: ConnectorProviderId, options?: ConnectOptions) {
  if (!knownProvider(provider)) throw new Error("Unknown provider.");
  if (options?.connectionId !== undefined) {
    if (options.enroll) throw new Error("Select replacement or enrollment.");
    const selected = await resolveConnection(root, provider, options.connectionId);
    if (!selected) throw new Error("Connection unavailable.");
    return selected;
  }
  if (options?.enroll) return null;
  const active = await resolveConnection(root, provider);
  if (!active && (await listConnections(root)).some(row => row.providerId === provider && row.status === "connected")) {
    throw new Error("Explicit connection required.");
  }
  return active;
}

async function verifyAccount(provider: ConnectorProviderId, active: ConnectorConnection | null,
  account: ProviderAccount, fetchImpl: FetchLike, vault: ConnectorVault, method: ConnectorConnection["authMethod"]) {
  const identity = identityFor(provider, account.id, (active?.identity?.generation ?? 0) + 1);
  if (active) {
    let owner = active.identity;
    if (!owner) {
      if (active.authMethod === "gh_cli") throw new Error("Cannot verify legacy CLI account.");
      const prior = await vault.get(active.credentialId ?? active.id);
      if (!prior) throw new Error("Cannot verify existing account.");
      owner = identityFor(provider, (await resolveAccount(provider, prior.accessToken, fetchImpl)).id, 1);
    }
    if (owner.subject !== identity.subject) {
      throw new Error(method === "gh_cli"
        ? "GitHub CLI is signed in to a different account. Run `gh auth switch` to select the original account, then try again."
        : "Replacement belongs to a different account.");
    }
  }
  return identity;
}

function replacementLabel(current: ConnectorConnection | undefined, account: ProviderAccount): string {
  const teamId = current?.providerId === "clickup" && current.config.clickup?.teamId;
  if (!teamId) return account.accountLabel;
  const team = account.teams?.find(entry => entry.id === teamId);
  if (!team) throw new Error("Replacement belongs to a different account.");
  return team.name;
}

function checkTarget(rows: ConnectorConnection[], provider: ConnectorProviderId,
  active: ConnectorConnection | null, options?: ConnectOptions) {
  const live = rows.filter(row => row.providerId === provider && row.status === "connected");
  if (options?.enroll && live.some(row => !row.identity)) throw new Error("Verify legacy account before enrollment.");
  if (!options?.enroll && options?.connectionId === undefined && live.length !== Number(!!active)) {
    throw new Error("Connection changed during token validation.");
  }
  const current = live.find(row => row.id === active?.id);
  checkActive(current, active);
  return current;
}

export async function loadConnectorsState(root: string): Promise<ConnectorsState> {
  const ghCliAvailable = await isGhAuthenticated();
  const providers = CONNECTOR_PROVIDERS.map((provider) =>
    provider.id === "github" ? { ...provider, ghCliAvailable } : { ...provider }
  );
  return {
    providers,
    connections: await listConnections(root, true)
  };
}

async function retirePrevious(root: string, provider: ConnectorProviderId, vault: ConnectorVault): Promise<void> {
  try {
    await retryRetirement(root, provider, id => vault.delete(id));
  } catch {
    // The durable obligation blocks further rotations until deletion succeeds.
  }
}

function checkActive(current: ConnectorConnection | undefined, active: ConnectorConnection | null): void {
  if (current?.id !== active?.id || current?.credentialId !== active?.credentialId ||
      current?.authMethod !== active?.authMethod || current?.connectedAt !== active?.connectedAt ||
      current?.accountLabel !== active?.accountLabel || !isDeepStrictEqual(current?.identity, active?.identity)) {
    throw new Error("Connection changed during token validation.");
  }
}

export async function connectWithToken(
  root: string,
  providerId: ConnectorProviderId,
  token: string,
  options?: ConnectOptions
): Promise<ConnectorConnection> {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error("Token is required.");
  }
  const vault = options?.vault ?? getConnectorVault();
  const fetchImpl = options?.fetchImpl ?? fetch;
  const active = await selectTarget(root, providerId, options);
  let activate = false;
  const id = active?.id ?? crypto.randomUUID();
  const credentialId = active ? crypto.randomUUID() : id;
  let committed = false;
  try {
    const account = await resolveAccount(providerId, trimmed, fetchImpl);
    const identity = await verifyAccount(providerId, active, account, fetchImpl, vault, "token");
    await retirePrevious(root, providerId, vault);
    return await withCredentialStage(root, providerId, credentialId, vault, async (markPublished) => {
      await vault.set(credentialId, { accessToken: trimmed });
      if ((await vault.get(credentialId))?.accessToken !== trimmed) {
        throw new Error("Could not verify the staged credential.");
      }
      return saveConnection(root, (connections) => {
        const current = checkTarget(connections, providerId, active, options);
        activate = providerId === "clickup" && !connections.some(row => row.providerId === providerId && row.status === "connected");
        return {
          ...current,
          id, providerId, identity, accountLabel: replacementLabel(current, account),
          ...(active ? { credentialId } : {}),
          authMethod: "token",
          status: "connected",
          connectedAt: new Date().toISOString(),
          config: current?.config ?? {}
        };
      }, "connector_connected", "success", options?.actor, async () => {
        markPublished();
        committed = true;
        if (activate) await setClickUpTicketSyncStatus(root, "active");
      });
    });
  } catch (err) {
    const message = err instanceof Error && !err.message.includes(trimmed)
      ? err.message : "Provider authentication failed.";
    if (active || committed) throw new Error(message);
    await saveConnection(root, (connections) => {
      const current = connections.find((entry) => entry.providerId === providerId);
      if (connections.some((entry) => entry.providerId === providerId && entry.status === "connected")) {
        throw new Error(message);
      }
      return {
        id: current?.id ?? id,
        providerId,
        authMethod: "token",
        accountLabel: "Invalid token",
        status: "error",
        lastError: message,
        connectedAt: new Date().toISOString(),
        config: current?.config ?? {}
      };
    }, "connector_connected", "failed", options?.actor);
    throw new Error(message);
  } finally {
    // The metadata commit precedes history delivery. Never discard a published credential.
    if (committed && active) await retirePrevious(root, providerId, vault);
  }
}

export async function connectWithGhCli(
  root: string,
  options?: ConnectOptions & { verifySubject?: string; refreshGeneration?: number }
): Promise<ConnectorConnection> {
  const vault = options?.vault ?? getConnectorVault();
  const fetchImpl = options?.fetchImpl ?? fetch;
  const active = await selectTarget(root, "github", options);
  const verifying = options?.verifySubject !== undefined;
  if (options?.connectionId !== undefined && active?.authMethod !== "gh_cli") {
    throw new Error("Select a GitHub CLI connection. The sign-in method changed.");
  }
  if (options?.refreshGeneration !== undefined && (verifying || !options.connectionId ||
      active?.identity?.generation !== options.refreshGeneration)) {
    throw new Error("The GitHub CLI connection changed. Reload before refreshing.");
  }
  if (verifying && (!options.connectionId || !active || active.identity)) {
    throw Error("Select an unverified GitHub CLI connection.");
  }
  const { account, subject } = await readGhSession(fetchImpl);
  if (verifying && (options.verifySubject !== subject ||
      active?.accountLabel?.toLowerCase() !== account.accountLabel.toLowerCase())) {
    throw Error("The GitHub CLI login and account ID must match the original account. Run `gh auth switch` and try again.");
  }
  const identity = await verifyAccount("github", verifying ? null : active, account, fetchImpl, vault, "gh_cli");
  await retirePrevious(root, "github", vault);
  const connection = await saveConnection(root, (connections) => {
    const current = checkTarget(connections, "github", active, options);
    return {
      identity,
      id: current?.id ?? crypto.randomUUID(),
      providerId: "github",
      authMethod: "gh_cli",
      accountLabel: replacementLabel(current, account),
      status: "connected",
      connectedAt: new Date().toISOString(),
      config: current?.config ?? {}
    };
  }, "connector_connected", "success", options?.actor);
  await retirePrevious(root, "github", vault);
  return connection;
}

export async function disconnectConnector(
  root: string,
  connectionId: string,
  options?: { vault?: ConnectorVault; actor?: string }
): Promise<boolean> {
  const vault = options?.vault ?? getConnectorVault();
  const connection = await getConnection(root, connectionId);
  if (!connection) {
    return false;
  }
  const removed = await deleteConnection(root, connectionId, options?.actor, async (current, last) => {
    await vault.delete(current.credentialId ?? current.id);
    if (last && current.providerId === "clickup") await setClickUpTicketSyncStatus(root, "paused");
  });
  await retirePrevious(root, connection.providerId, vault);
  return removed;
}

export async function getProviderAccessToken(
  root: string,
  providerId: ConnectorProviderId,
  options?: { vault?: ConnectorVault; fetchImpl?: FetchLike }
): Promise<string | null> {
  const connection = await findConnectionByProvider(root, providerId);
  if (!connection || connection.status !== "connected") {
    return null;
  }
  return getConnectorAccessToken(connection.id, {
    root,
    ...options
  });
}

export async function getConnectorAccessToken(
  connectionId: string,
  options?: { root?: string; vault?: ConnectorVault; fetchImpl?: FetchLike }
): Promise<string | null> {
  if (!options?.root) {
    throw new Error("Connection root is required to resolve access tokens.");
  }
  const connection = await getConnection(options.root, connectionId);
  if (!connection || connection.status !== "connected") {
    return null;
  }
  let token: string | undefined;
  if (connection.authMethod === "gh_cli") {
    if (!connection.identity || connection.providerId !== "github") return null;
    const session = await readGhSession(options.fetchImpl ?? fetch);
    if (session.subject !== connection.identity.subject) return null;
    token = session.token;
  } else {
    const vault = options.vault ?? getConnectorVault();
    token = (await vault.get(connection.credentialId ?? connectionId))?.accessToken;
  }
  const current = await resolveConnection(options.root, connection.providerId, connectionId);
  if (!current) return null;
  if (current.credentialId !== connection.credentialId || current.authMethod !== connection.authMethod ||
      current.identity?.generation !== connection.identity?.generation) {
    return null;
  }
  return token ?? null;
}

export async function patchConnectorConfig(
  root: string,
  connectionId: string,
  config: ConnectorConnectionConfig,
  actor = "unknown",
  expectedProjectIds?: ProjectSelection
): Promise<ConnectorConnection> {
  return updateConnectionConfig(root, connectionId, config, actor, expectedProjectIds);
}

function missingAccess(connection: ConnectorConnection) {
  if (connection.authMethod !== "gh_cli") return new Error(`Missing token for connection: ${connection.id}`);
  return new Error(connection.identity
    ? "Switch to the original GitHub CLI account with `gh auth switch`, then refresh the connection."
    : "Verify the original GitHub CLI account in Settings before syncing issues.");
}

export async function listConnectorResources(
  root: string, connectionId: string,
  options?: { fetchImpl?: FetchLike; vault?: ConnectorVault; refresh?: boolean }
): Promise<ConnectorResourceOption[]> {
  const result = await discoverResources(root, connectionId, options);
  if (result.coverage?.complete === false) throw new Error("Incomplete resource discovery. Refresh to retry.");
  return result.items;
}

export async function discoverResources(
  root: string,
  connectionId: string,
  options?: { fetchImpl?: FetchLike; vault?: ConnectorVault; refresh?: boolean },
  continuation?: string
): Promise<DiscoveryResult<ConnectorResourceOption>> {
  const connection = await getConnection(root, connectionId);
  if (!connection || connection.status !== "connected") {
    throw new Error(`Connection not available: ${connectionId}`);
  }
  const token = await getConnectorAccessToken(connectionId, {
    root,
    ...options
  });
  if (!token) throw missingAccess(connection);
  const fetchImpl = options?.fetchImpl ?? fetch;
  if (connection.providerId === "github" || connection.providerId === "gitlab") {
    const github = connection.providerId === "github";
    const load = github ? fetchGithubResources : fetchGitlabResources;
    const cache = await scanDiscovery<ConnectorResourceOption>(root, connection, "resources", continuation,
      row => github ? row.id.toLowerCase() : row.id, scan => load(token, fetchImpl, scan));
    return { items: cache.inputs, coverage: cache.coverage ?? null };
  }
  if (continuation !== undefined) throw new Error("ClickUp resources do not support continuation.");
  if (!options?.refresh && connection.config.clickup?.cachedResources) {
    return { items: connection.config.clickup.cachedResources, coverage: null };
  }
  const resources = await fetchClickUpResources(token, connection.config.clickup?.teamId, fetchImpl);
  await saveConnection(root, connections => {
    const current = connections.find(row => row.id === connectionId);
    if (!current || !isDeepStrictEqual(current, connection)) {
      throw new Error("Connection changed during resource refresh.");
    }
    const clickup = { ...current.config.clickup, cachedResources: resources, resourcesSyncedAt: new Date().toISOString() };
    return { ...current, config: { ...current.config, clickup } };
  }, "connector_configured");
  return { items: resources, coverage: null };
}

export async function importConnectorTasks(
  root: string,
  connectionId: string,
  options?: { fetchImpl?: FetchLike; vault?: ConnectorVault },
  scan: ScanOptions = {}
): Promise<CreateTaskInput[]> {
  const connection = await getConnection(root, connectionId);
  if (!connection || connection.status !== "connected") {
    throw new Error(`Connection not available: ${connectionId}`);
  }
  const token = await getConnectorAccessToken(connectionId, {
    root,
    ...options
  });
  if (!token) throw missingAccess(connection);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const inputs = await importTasks(root, connection, token, fetchImpl, scan);
  return inputs.map(task => task.upstream ? { ...task, upstream: { ...task.upstream, connectionId } } : task);
}

async function importTasks(root: string, connection: ConnectorConnection, token: string, fetchImpl: FetchLike, scan: ScanOptions) {
  const settings = await loadHarnessSettings(root);
  if (connection.providerId === "github") {
    return importGithubIssues({
      ...scan,
      token,
      projectsRoot: settings.projectsRoot,
      ...(connection.config.github ? { scope: connection.config.github } : {}),
      fetchImpl
    });
  }
  if (connection.providerId === "gitlab") {
    return importGitlabIssues({
      ...scan,
      token,
      projectsRoot: settings.projectsRoot,
      ...(connection.config.gitlab?.projectId ? { projectId: connection.config.gitlab.projectId } : {}),
      fetchImpl
    });
  }
  const config = connection.config.clickup;
  const lists = new Set([...(config?.subscribedListIds ?? []), ...(config?.listId ? [config.listId] : [])]);
  const inputs = new Map<string, CreateTaskInput>();
  for (const listId of lists) {
    for (const input of await importClickUpTasks({ token, fetchImpl, listId })) {
      if (!input.upstream) continue;
      const previous = inputs.get(input.upstream.id);
      if (previous?.upstream) {
        previous.upstream.listIds = [...new Set([...(previous.upstream.listIds ?? []), listId])];
      } else {
        inputs.set(input.upstream.id, { ...input, upstream: { ...input.upstream, listIds: [listId] } });
      }
    }
  }
  return [...inputs.values()];
}
