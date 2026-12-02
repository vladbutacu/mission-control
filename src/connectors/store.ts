import { createHash, randomUUID } from "node:crypto";

import { readJsonFileLocked, updateJsonFile, updateJsonFileWithCommit } from "../core/infra/fs.ts";
import { recordOperationalEvent, type OperationalHistoryInput } from "../core/tasks/history.ts";
import type { ConnectorAuthMethod, ConnectorConnection, ConnectorConnectionConfig } from "../core/types.ts";

function normalizeAuthMethod(connection: ConnectorConnection): ConnectorAuthMethod {
  return connection.authMethod ?? "token";
}

function normalizeConnection(connection: ConnectorConnection): ConnectorConnection {
  return {
    ...connection,
    authMethod: normalizeAuthMethod(connection)
  };
}

interface ConnectorsFile {
  connections: ConnectorConnection[];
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

export async function listConnections(root: string): Promise<ConnectorConnection[]> {
  return readJsonFileLocked<ConnectorsFile, ConnectorConnection[]>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, file.connections);
    return file.connections.map(normalizeConnection);
  });
}

export async function getConnection(root: string, connectionId: string): Promise<ConnectorConnection | null> {
  const connections = await listConnections(root);
  return connections.find((connection) => connection.id === connectionId) ?? null;
}

export async function saveConnection(
  root: string,
  connection: ConnectorConnection,
  action: "connector_connected" | "connector_configured" = "connector_connected",
  outcome: "success" | "failed" = "success",
  actor = "unknown"
): Promise<ConnectorConnection> {
  let nextConnections: ConnectorConnection[] = [];
  const eventTime = new Date().toISOString();
  await updateJsonFileWithCommit<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, file.connections);
    nextConnections = file.connections.map(normalizeConnection);
    const index = nextConnections.findIndex((entry) => entry.id === connection.id);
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
    return { connections: nextConnections };
  }, async (committed) => flushConnectorEvents(root, committed.connections));
  return connection;
}

export async function deleteConnection(root: string, connectionId: string, actor = "unknown"): Promise<boolean> {
  let removed = false;
  await updateJsonFileWithCommit<ConnectorsFile>(root, CONNECTORS_PATH, { connections: [] }, async (file) => {
    await flushConnectorEvents(root, file.connections);
    const connection = file.connections.find((entry) => entry.id === connectionId);
    if (!connection) return file;
    const next = file.connections.filter((entry) => entry.id !== connectionId);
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
    removed = true;
    return { connections: next };
  }, async (committed) => flushConnectorEvents(root, committed.connections));
  return removed;
}

export async function updateConnectionConfig(
  root: string,
  connectionId: string,
  config: ConnectorConnectionConfig,
  actor = "unknown"
): Promise<ConnectorConnection> {
  const connection = await getConnection(root, connectionId);
  if (!connection) {
    throw new Error(`Connection not found: ${connectionId}`);
  }
  return saveConnection(root, {
    ...connection,
    config: {
      ...connection.config,
      ...config
    }
  }, "connector_configured", "success", actor);
}

export async function findConnectionByProvider(
  root: string,
  providerId: ConnectorConnection["providerId"]
): Promise<ConnectorConnection | null> {
  const connections = await listConnections(root);
  return (
    connections.find((connection) => connection.providerId === providerId && connection.status === "connected") ??
    null
  );
}
