import type { SourceDecisions } from "./source-placement.ts";
import { isDeepStrictEqual } from "node:util";
import { knownProvider, validEnrollment, validateEnrollment } from "./enrollment.ts";
import { listProjects } from "../core/projects/registry.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { pathExists, readJsonFile, readJsonFileLocked, updateJsonFile, updateJsonFileWithCommit } from "../core/infra/fs.ts";
import { recordOperationalEvent, type OperationalHistoryInput } from "../core/tasks/history.ts";
import type { ConnectorAuthMethod, ConnectorConnection, ConnectorConnectionConfig, ProjectSelection } from "../core/types.ts";

function normalizeAuthMethod(connection: ConnectorConnection): ConnectorAuthMethod {
  return connection.authMethod ?? "token";
}

function normalizeConnection(connection: ConnectorConnection): ConnectorConnection {
  return {
    ...connection,
    authMethod: normalizeAuthMethod(connection)
  };
}

type Provider = ConnectorConnection["providerId"];

function publicConnection(connection: ConnectorConnection): ConnectorConnection {
  const result = normalizeConnection(connection);
  delete result.credentialId;
  delete result.defaultProjectAccess;
  return result;
}

interface ConnectorsFile {
  sourceDecisions?: SourceDecisions;
  retired?: Partial<Record<Provider, string>>;
  connections?: ConnectorConnection[];
  enrollments?: ConnectorConnection[];
  original?: Partial<Record<Provider, string | null>>;
  legacyOwner?: Partial<Record<Provider, string | null>>;
  blocked?: Provider[];
  revoked?: string[];
}

function rows(file: ConnectorsFile): ConnectorConnection[] {
  const entries = file.enrollments ?? file.connections;
  if (!Array.isArray(entries) || (file.enrollments && file.connections)) throw new Error("Invalid connector state.");
  return entries;
}

function recordOwnership(file: ConnectorsFile, provider: Provider, next: ConnectorConnection[]): ConnectorsFile {
  const previous = rows(file).filter(row => row.providerId === provider && row.status === "connected");
  const live = next.filter(row => row.providerId === provider && row.status === "connected");
  // Only an account that was present in the legacy format can own links without an ID.
  const legacyOwner = file.legacyOwner ??= {};
  if (!(provider in legacyOwner) && (previous.length || live.length)) {
    const source = previous.length ? previous : live;
    legacyOwner[provider] = source.length === 1 && !source[0]?.identity ? source[0]?.id ?? null : null;
  }
  const original = file.original ??= {};
  if (!(provider in original) && (previous.length || live.length)) {
    original[provider] = previous.length > 1 ? null : previous[0]?.id ?? live[0]?.id ?? null;
  }
  if (previous.length > 1 || live.length > 1 || (previous.length && !live.length)) {
    file.blocked = [...new Set([...(file.blocked ?? []), provider])];
  }
  // Old binaries require a connections array. Force them to stop once provider lookup is unsafe.
  if (file.blocked?.length || file.enrollments || next.some(row => row.config.projectIds !== undefined)) {
    delete file.connections;
    return { ...file, enrollments: next };
  }
  return { ...file, connections: next };
}

interface PendingConnectorEvent {
  event: OperationalHistoryInput;
  expectedConnectionsHash: string;
}

interface ConnectorEventOutbox {
  version: 1;
  events: PendingConnectorEvent[];
}

const CONNECTORS_PATH = "data/state/connectors.json";
const CONNECTOR_OUTBOX_PATH = "data/state/connector-history-outbox.json";

function connectionsHash(connections: ConnectorConnection[]): string {
  return createHash("sha256").update(JSON.stringify(connections)).digest("hex");
}

async function queueConnectorEvent(
  root: string,
  connections: ConnectorConnection[],
  event: OperationalHistoryInput
): Promise<void> {
  const expectedConnectionsHash = connectionsHash(connections);
  await updateJsonFile<ConnectorEventOutbox>(root, CONNECTOR_OUTBOX_PATH, { version: 1, events: [] }, (outbox) => ({
    version: 1,
    events: [...outbox.events, { event, expectedConnectionsHash }]
  }));
}

async function flushConnectorEvents(root: string, connections: ConnectorConnection[]): Promise<void> {
  const currentHash = connectionsHash(connections);
  await updateJsonFile<ConnectorEventOutbox>(root, CONNECTOR_OUTBOX_PATH, { version: 1, events: [] }, async (outbox) => {
    for (const pending of outbox.events) {
      if (pending.expectedConnectionsHash === currentHash) await recordOperationalEvent(root, pending.event);
    }
    return { version: 1, events: [] };
  });
}

function uniqueConnection(entries: ConnectorConnection[], id: string | null | undefined) {
  const matches = entries.filter(row => row.id === id);
  const row = matches[0];
  return row && matches.length === 1 && validEnrollment(row) ? normalizeConnection(row) : null;
}

async function storedConnections(root: string) {
  return readJsonFileLocked<ConnectorsFile, ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, rows(file));
    return file;
  });
}

// Inspection must not flush the connector event outbox.
export async function readConnectionSnapshot(root: string, strict = false) {
  let file: ConnectorsFile;
  if (strict) {
    let contents: string;
    try { contents = await readFile(join(root, CONNECTORS_PATH), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      contents = '{"connections":[]}';
    }
    const value: unknown = JSON.parse(contents);
    if (!isRecord(value)) throw new Error("Invalid connector state.");
    file = value as ConnectorsFile;
    const entries = rows(file);
    if (entries.some(row => !isRecord(row) || typeof row.id !== "string" ||
      typeof row.status !== "string" || !isRecord(row.config) || !validEnrollment(row)) ||
      new Set(entries.map(row => row.id)).size !== entries.length || !validDecisions(file.sourceDecisions)) {
      throw new Error("Invalid connector state.");
    }
  } else file = await readJsonFile<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] });
  return {
    sourceDecisions: file.sourceDecisions ?? {},
    connections: rows(file).filter(row => uniqueConnection(rows(file), row.id) !== null).map(publicConnection),
    originalClickUpId: selected(file, "clickup", undefined, "original")?.id ?? file.original?.clickup ?? undefined,
    legacyIssueOwners: {
      github: selected(file, "github", undefined, "legacy")?.id,
      gitlab: selected(file, "gitlab", undefined, "legacy")?.id,
      clickup: selected(file, "clickup", undefined, "legacy")?.id
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validDecisions(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  for (const [key, fields] of [["bindings", ["repository", "projectId"]], ["overrides", ["projectId", "source"]]] as const) {
    const entries = value[key];
    if (entries !== undefined && (!isRecord(entries) || Object.values(entries).some(entry =>
      !isRecord(entry) || fields.some(field => typeof entry[field] !== "string")))) return false;
  }
  return value["deferred"] === undefined || (isRecord(value["deferred"]) && Object.values(value["deferred"]).every(entry => typeof entry === "string"));
}

export async function listConnections(root: string, projectDefaults = false): Promise<ConnectorConnection[]> {
  const file = await storedConnections(root);
  return rows(file).filter(validEnrollment).map(row => {
    const view = publicConnection(row);
    if (projectDefaults && projectSelection(file, row) === "automatic") view.defaultProjectAccess = true;
    return view;
  });
}

export async function retryRetirement(root: string, provider: Provider, remove: (id: string) => Promise<void>): Promise<void> {
  await updateJsonFile<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    const retired = file.retired?.[provider];
    if (retired && file.retired) {
      await remove(retired);
      delete file.retired[provider];
    }
    return file;
  });
}

export async function getConnection(root: string, connectionId: string): Promise<ConnectorConnection | null> {
  return uniqueConnection(rows(await storedConnections(root)), connectionId);
}

export async function saveConnection(
  root: string,
  input: ConnectorConnection | ((connections: ConnectorConnection[], file: ConnectorsFile) => ConnectorConnection),
  action: "connector_connected" | "connector_configured" = "connector_connected",
  outcome: "success" | "failed" = "success",
  actor = "unknown",
  onCommit?: () => void | Promise<void>
): Promise<ConnectorConnection> {
  let connection!: ConnectorConnection;
  let nextConnections: ConnectorConnection[] = [];
  const eventTime = new Date().toISOString();
  await updateJsonFileWithCommit<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, rows(file));
    nextConnections = rows(file).map(normalizeConnection);
    connection = typeof input === "function" ? input(nextConnections, file) : input;
    if (file.revoked?.includes(connection.id)) throw new Error("Connection ID was revoked.");
    validateEnrollment(nextConnections, connection);
    if (connection.providerId === "clickup" && file.original?.clickup === undefined &&
        !nextConnections.some(row => row.providerId === "clickup" && row.status === "connected") &&
        await pathExists(root, "data/state/clickup-sync.json")) {
      file.original = { ...file.original, clickup: null };
    }
    if (action === "connector_connected" && outcome === "success") {
      const current = nextConnections.find(entry => entry.id === connection.id && entry.status === "connected");
      if (current?.authMethod === "token" && (connection.authMethod !== "token" || current.credentialId !== connection.credentialId)) {
        if (file.retired?.[connection.providerId]) throw new Error("Previous credential cleanup pending.");
        file.retired = { ...file.retired, [connection.providerId]: current.credentialId ?? current.id };
      }
      nextConnections = nextConnections.filter(entry => entry.providerId !== connection.providerId || entry.status !== "error");
    }
    const index = nextConnections.findIndex((entry) => entry.id === connection.id);
    if (connection.providerId === "clickup") {
      const current = nextConnections[index]?.listEnrollments;
      const config = connection.config.clickup;
      const lists = new Set([...(config?.subscribedListIds ?? []), ...(config?.listId ? [config.listId] : [])]);
      connection = { ...connection, listEnrollments: Object.fromEntries([...lists].map(id =>
        [id, current?.[id] ?? randomUUID()])) };
    }
    if (index >= 0) nextConnections[index] = connection;
    else nextConnections.push(connection);
    await queueConnectorEvent(root, nextConnections, {
      id: `connector:${connection.id}:${connection.connectedAt}:${randomUUID()}`,
      eventTime,
      actor,
      action,
      outcome,
      summary: outcome === "success" ? "Updated a provider connection." : "Provider authentication failed.",
      targetId: connection.id,
      targetTitle: connection.providerId
    });
    return recordOwnership(file, connection.providerId, nextConnections);
  }, async (committed) => {
    await onCommit?.();
    await flushConnectorEvents(root, rows(committed));
  });
  return publicConnection(connection);
}

export async function deleteConnection(root: string, connectionId: string, actor = "unknown",
  beforeDelete?: (connection: ConnectorConnection, last: boolean) => Promise<void>
): Promise<boolean> {
  let removed = false;
  await updateJsonFileWithCommit<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, rows(file));
    const connection = rows(file).find((entry) => entry.id === connectionId);
    if (!connection) return file;
    const next = rows(file).filter((entry) => entry.id !== connectionId);
    await queueConnectorEvent(root, next, {
      id: `connector:${connectionId}:disconnected:${randomUUID()}`,
      eventTime: new Date().toISOString(),
      actor,
      action: "connector_disconnected",
      outcome: "success",
      summary: "Disconnected a provider connection.",
      targetId: connectionId,
      targetTitle: connection.providerId
    });
    await beforeDelete?.(connection, !next.some(row => row.providerId === connection.providerId && row.status === "connected"));
    (file.revoked ??= []).push(connectionId);
    removed = true;
    return recordOwnership(file, connection.providerId, next);
  }, async (committed) => flushConnectorEvents(root, rows(committed)));
  return removed;
}

function projectSelection(file: ConnectorsFile, row: ConnectorConnection): ProjectSelection {
  if (row.config.projectIds !== undefined) return row.config.projectIds;
  return row.providerId !== "clickup" && selected(file, row.providerId)?.id === row.id ? "automatic" : null;
}

export class ProjectSelectionChanged extends Error {}

export async function updateConnectionConfig(
  root: string,
  connectionId: string,
  config: ConnectorConnectionConfig,
  actor = "unknown",
  expectedProjectIds?: ProjectSelection
): Promise<ConnectorConnection> {
  if (Object.hasOwn(config, "projectIds")) {
    const ids = config.projectIds;
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== "string" || !id.trim() || id.trim() !== id)) throw new Error("Invalid project IDs.");
    const projects = await listProjects(root);
    if (ids.some(id => !projects.some(project => project.id === id && project.status === "active"))) {
      throw new Error("Unknown or inactive project.");
    }
  }
  return saveConnection(root, (connections, file) => {
    const current = connections.find((entry) => entry.id === connectionId);
    if (!current) throw new Error(`Connection not found: ${connectionId}`);
    if (expectedProjectIds !== undefined && !isDeepStrictEqual(projectSelection(file, current), expectedProjectIds)) {
      throw new ProjectSelectionChanged("Project access changed. Reopen Projects to review the latest selection.");
    }
    if (current.providerId === "clickup" && config.projectIds) throw new Error("Expected a forge connection.");
    return { ...current, config: { ...current.config, ...config } };
  }, "connector_configured", "success", actor);
}

type Selection = "active" | "original" | "legacy";

function selected(file: ConnectorsFile, provider: Provider, id?: string, mode: Selection = "active") {
  const entries = rows(file);
  const live = entries.filter(row => row.providerId === provider && row.status === "connected");
  if (id === undefined && mode !== "original" && (file.blocked?.includes(provider) || live.length !== 1)) return null;
  const target = id !== undefined ? id : file.original?.[provider] === undefined && live.length === 1
    ? live[0]?.id : file.original?.[provider];
  if (mode === "legacy") {
    const prior = file.legacyOwner?.[provider];
    if (prior === undefined ? live[0]?.identity !== undefined : prior !== target) return null;
  }
  const row = uniqueConnection(entries, target);
  return row?.providerId === provider && row.status === "connected" ? row : null;
}

async function selectConnection(root: string, provider: Provider, id?: string, mode: Selection = "active") {
  if (!knownProvider(provider)) return null;
  return selected(await storedConnections(root), provider, id, mode);
}

export async function originalConnectionId(root: string, provider: Provider): Promise<string | null> {
  return (await selectConnection(root, provider, undefined, "original"))?.id ?? null;
}

export async function resolveIssueConnection(root: string, provider: Provider, connectionId?: string) {
  return selectConnection(root, provider, connectionId, connectionId === undefined ? "legacy" : "active");
}

export async function resolveConnection(root: string, provider: Provider, connectionId?: string) {
  return selectConnection(root, provider, connectionId);
}

export async function findConnectionByProvider(root: string, provider: Provider) {
  return resolveConnection(root, provider);
}

export async function isPublishedCredential(root: string, slot: string): Promise<boolean> {
  return readJsonFileLocked<ConnectorsFile | null, boolean>(root, CONNECTORS_PATH, null, (file) => {
    if (!file) throw new Error("Cannot verify credential publication.");
    return rows(file).some(entry => (entry.credentialId ?? entry.id) === slot && entry.status === "connected");
  });
}
