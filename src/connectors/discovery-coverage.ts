import { createHash, randomUUID } from "node:crypto";
import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import type { ConnectorConnection } from "../core/types.ts";
import type { DiscoveryCoverage } from "../shared/connector-coverage.ts";
import type { PageProgress, ResourceCoverage, ResourcePageOptions } from "./providers/resource-pages.ts";
import { getConnection } from "./store.ts";

export type ScanOptions = ResourcePageOptions & { onIssueLimit?: () => void; totalLimit?: number };
type Kind = "issues" | "resources";

export interface DiscoveryCache<T> {
  checkedAt: string;
  scope: string;
  inputs: T[];
  attempt?: string;
  coverage?: DiscoveryCoverage;
  progress?: { keys: string[]; count: number; started: string; page?: PageProgress };
}

function cachePath(connectionId: string, kind: Kind): string {
  const id = createHash("sha256").update(connectionId).digest("hex");
  return `data/state/discovered-${kind}/${id}.json`;
}

function scopeKey(connection: ConnectorConnection): string {
  const { github, gitlab, clickup } = connection.config;
  return JSON.stringify([connection.id, connection.identity, connection.providerId, connection.connectedAt,
    connection.config.projectIds, github?.owner, github?.repo, gitlab?.projectId,
    clickup?.teamId, clickup?.listId, clickup?.subscribedListIds, clickup?.listProjectBindings]);
}

export async function requireConnection(root: string, id: string): Promise<ConnectorConnection> {
  const connection = await getConnection(root, id);
  if (!connection || connection.status !== "connected") throw new Error("Connection unavailable.");
  return connection;
}

export async function verifyScope(root: string, previous: ConnectorConnection) {
  const active = await requireConnection(root, previous.id);
  if (scopeKey(active) !== scopeKey(previous)) throw new Error("This account changed. Refresh its tickets.");
}

// Older readers accept only the unprefixed scope and cannot display a partial snapshot.
function cacheScope(scope: string, coverage?: DiscoveryCoverage) {
  return coverage?.complete === false ? `partial:${scope}` : scope;
}

export async function cachedDiscovery<T>(root: string, connection: ConnectorConnection, kind: Kind) {
  const cached = await readJsonFile<DiscoveryCache<T> | null>(root, cachePath(connection.id, kind), null);
  return cached && cached.scope === cacheScope(scopeKey(connection), cached.coverage) ? cached : null;
}

export async function scanDiscovery<T>(
  root: string, connection: ConnectorConnection, kind: Kind, continuation: string | undefined,
  key: (item: T) => string, fetchSlice: (options: ScanOptions) => Promise<T[]>
): Promise<DiscoveryCache<T>> {
  const path = cachePath(connection.id, kind);
  const scope = scopeKey(connection);
  const attempt = randomUUID();
  const empty: DiscoveryCache<T> = { checkedAt: new Date().toISOString(), scope, inputs: [] };
  const prior = await updateJsonFile(root, path, empty, async current => {
    await verifyScope(root, connection);
    const cached = current.scope === cacheScope(scope, current.coverage) ? current : empty;
    if (continuation !== undefined && (!cached.progress || !cached.coverage?.nextPage ||
        cached.coverage.continuation !== continuation)) throw new Error("Discovery changed. Refresh to start again.");
    return { ...cached, attempt };
  });
  const progress = continuation ? prior.progress : undefined;
  const started = progress?.started ?? empty.checkedAt;
  let keys: string[] = [];
  let page = progress?.page;
  let report: ResourceCoverage | undefined;
  let issueLimit = Boolean(progress && prior.coverage?.issueLimit);
  const startPage = progress ? prior.coverage?.nextPage ?? 1 : 1;
  const items = await fetchSlice({
    startPage,
    ...(kind === "issues" && { totalLimit: Math.max(0, 50 - (progress?.count ?? 0)) }),
    ...(page && { previousPage: page }),
    onPageProgress: value => { page = value; },
    previousKeys: progress?.keys ?? [],
    onResourceKeys: value => { keys = value; },
    onCoverage: value => { report = value; },
    onIssueLimit: () => { issueLimit = true; }
  }).catch((error: unknown) => {
    if (!report || kind !== "issues") throw error;
    // The resource read finished, but its issues did not. Retry the whole slice.
    keys = progress?.keys ?? [];
    page = progress?.page;
    issueLimit = Boolean(progress && prior.coverage?.issueLimit);
    const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    report = { startPage, pages: 0, count: 0, complete: false, nextPage: startPage, reason: timeout ? "timeout" : "failure" };
    return [];
  });
  if (!report && connection.providerId !== "clickup") throw new Error("Missing resource coverage.");
  const nextPage = report?.nextPage ?? null;
  const complete = !issueLimit && !nextPage;
  const coverage: DiscoveryCoverage = {
    complete, issueLimit, nextPage,
    reason: report && !report.complete ? report.reason : issueLimit ? "issue-limit" : "complete",
    continuation: nextPage ? randomUUID() : null
  };
  // Only the prefix belongs to this scan. Retained rows cannot prove coverage on resume.
  const rows = new Map(prior.inputs.slice(0, progress?.count ?? 0).map(item => [key(item), item]));
  for (const item of items) rows.set(key(item), item);
  const count = rows.size;
  if (!complete) for (const item of prior.inputs) if (!rows.has(key(item))) rows.set(key(item), item);
  return updateJsonFile(root, path, empty, async current => {
    await verifyScope(root, connection);
    if (current.attempt !== attempt) throw new Error("A newer discovery started. Refresh to see the latest results.");
    return {
      scope: cacheScope(scope, coverage), inputs: [...rows.values()], coverage,
      checkedAt: complete || count === rows.size ? started : prior.checkedAt,
      ...(nextPage && { progress: { keys, count, started, ...(page && { page }) } })
    };
  });
}
