import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import type { ConnectorConnection } from "../core/types.ts";
import type { DiscoveryCoverage } from "../shared/connector-coverage.ts";
import type { IssuePosition, PageProgress, ResourceBoundary, ResourceCoverage, ResourcePageOptions } from "./providers/resource-pages.ts";
import { getConnection, readConnectionSnapshot } from "./store.ts";

export type ScanOptions = ResourcePageOptions;
type Kind = "issues" | "resources";

export interface DiscoveryCache<T> {
  checkedAt: string;
  scope: string;
  inputs: T[];
  attempt?: string;
  attemptStartedAt?: number;
  coverage?: DiscoveryCoverage;
  verifiedAt?: Record<string, string>;
  polled?: Record<string, true>;
  progress?: { version?: 2; keys: string[]; count: number; started: string; page?: PageProgress; issue?: IssuePosition; boundary?: ResourceBoundary };
}

export function discoveryCachePath(connectionId: string, kind: Kind): string {
  const id = createHash("sha256").update(connectionId).digest("hex");
  return `data/state/discovered-${kind}/${id}.json`;
}

function scopeKey(connection: ConnectorConnection): string {
  const { github, gitlab, clickup } = connection.config;
  return JSON.stringify([connection.id, connection.identity, connection.providerId, connection.connectedAt,
    connection.config.projectIds, github?.owner, github?.repo, gitlab?.projectId,
    clickup?.teamId, clickup?.listId, clickup?.subscribedListIds, clickup?.listProjectBindings]);
}

// Project routing does not change the provider's authorized source.
function sourceScope(scope: string): string | null {
  const raw = scope.startsWith("partial:") ? scope.slice("partial:".length) : scope;
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return null;
    if (values.length === 12) return JSON.stringify([...values.slice(0, 4), ...values.slice(5, 11)]);
    if (values.length === 10) return JSON.stringify(values);
  } catch { /* Invalid cache scope. */ }
  return null;
}

function sameScope(left: string, right: string): boolean {
  const normalized = sourceScope(left);
  return normalized !== null && normalized === sourceScope(right);
}

function matchesCache<T>(cache: DiscoveryCache<T>, connection: ConnectorConnection) {
  const partial = cache.coverage?.complete === false;
  return cache.scope.startsWith("partial:") === partial && sameScope(cache.scope, scopeKey(connection));
}

export function discoveryScope(connection: ConnectorConnection) {
  return createHash("sha256").update(scopeKey(connection)).digest("hex");
}

export async function requireConnection(root: string, id: string, scope?: unknown): Promise<ConnectorConnection> {
  const connection = await getConnection(root, id);
  if (!connection || connection.status !== "connected") throw new Error("Connection unavailable.");
  if (scope !== undefined && scope !== discoveryScope(connection)) throw new Error("This account changed. Refresh its tickets.");
  return connection;
}

export async function verifyScope(root: string, previous: ConnectorConnection) {
  const active = await requireConnection(root, previous.id);
  if (!sameScope(scopeKey(active), scopeKey(previous))) throw new Error("This account changed. Refresh its tickets.");
}

// Older readers accept only the unprefixed scope and cannot display a partial snapshot.
function cacheScope(scope: string, coverage?: DiscoveryCoverage) {
  return coverage?.complete === false ? `partial:${scope}` : scope;
}

export async function cachedDiscovery<T>(root: string, connection: ConnectorConnection, kind: Kind, strict = false) {
  const matches = (await readConnectionSnapshot(root, strict)).connections.filter(row => row.id === connection.id);
  const active = matches.length === 1 ? matches[0] : undefined;
  if (!active || active.status !== "connected" || !sameScope(scopeKey(active), scopeKey(connection))) return null;
  const path = discoveryCachePath(connection.id, kind);
  const cached = strict
    ? await readFile(join(root, path), "utf8").then(text => JSON.parse(text) as DiscoveryCache<T>).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    })
    : await readJsonFile<DiscoveryCache<T> | null>(root, path, null);
  if (strict && cached && (typeof cached.scope !== "string" || typeof cached.checkedAt !== "string" || !Array.isArray(cached.inputs))) {
    throw new Error("Invalid discovery cache.");
  }
  if (!cached || !matchesCache(cached, connection)) return null;
  if (cached.coverage?.complete === false && cached.progress?.version !== 2) {
    const { progress: _progress, ...retained } = cached;
    return { ...retained, coverage: { complete: false, issueLimit: false, reason: "failure" as const,
      nextPage: null, continuation: null } };
  }
  return cached;
}

export class DiscoverySuperseded extends Error {}

export async function scanDiscovery<T>(
  root: string, connection: ConnectorConnection, kind: Kind, continuation: string | undefined,
  key: (item: T) => string, fetchSlice: (options: ScanOptions) => Promise<T[]>,
  selection?: { source: string; revision: string; assertCurrent: () => Promise<void> }
): Promise<DiscoveryCache<T> & { sliceKeys: string[] }> {
  const path = selection
    ? selectedDiscoveryPath(connection.id, selection.source, selection.revision)
    : discoveryCachePath(connection.id, kind);
  const scope = scopeKey(connection);
  const attempt = randomUUID();
  const empty: DiscoveryCache<T> = { checkedAt: new Date().toISOString(), scope, inputs: [] };
  const prior = await updateJsonFile(root, path, empty, async current => {
    await verifyScope(root, connection);
    const cached = matchesCache(current, connection) ? current : empty;
    if (continuation !== undefined && (cached.progress?.version !== 2 || !cached.coverage?.nextPage ||
        cached.coverage.continuation !== continuation)) throw new Error("Discovery changed. Refresh to start again.");
    return { ...cached, attempt, attemptStartedAt: Date.now() };
  });
  const progress = continuation && prior.progress?.version === 2 ? prior.progress : undefined;
  const started = progress?.started ?? empty.checkedAt;
  let keys: string[] = [];
  let page = progress?.page;
  let issue = progress?.issue;
  let boundary = progress?.boundary;
  let report: ResourceCoverage | undefined;
  const startPage = progress ? prior.coverage?.nextPage ?? 1 : 1;
  // A local closure while another page is in flight must win over the earlier read.
  const sliceStarted = new Date().toISOString();
  const items = await fetchSlice({
    startPage,
    ...(issue && { issuePosition: issue }),
    onIssueProgress: value => { issue = value; },
    ...(boundary && { resourceBoundary: boundary }),
    onResourceBoundary: value => { boundary = value; },
    ...(page && { previousPage: page }),
    onPageProgress: value => { page = value; },
    previousKeys: progress?.keys ?? [],
    onResourceKeys: value => { keys = value; },
    onCoverage: value => { report = value; }
  }).catch((error: unknown) => {
    if (!report || kind !== "issues") throw error;
    // The resource read finished, but its issues did not. Retry the whole slice.
    keys = progress?.keys ?? [];
    page = progress?.page;
    issue = progress?.issue;
    boundary = progress?.boundary;
    const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    report = { startPage, pages: 0, count: 0, complete: false, nextPage: startPage, reason: timeout ? "timeout" : "failure" };
    return [];
  });
  if (!report && connection.providerId !== "clickup") throw new Error("Missing resource coverage.");
  const nextPage = report?.nextPage ?? null;
  const complete = (report?.complete ?? connection.providerId === "clickup") && !nextPage;
  const coverage: DiscoveryCoverage = {
    complete, issueLimit: false, nextPage,
    reason: report && !report.complete ? report.reason : "complete",
    continuation: nextPage ? randomUUID() : null,
    ...(issue && { position: { resourcePage: issue.resourcePage, resourceIndex: issue.resourceIndex, issuePage: issue.issuePage } })
  };
  // Only the prefix belongs to this scan. Retained rows cannot prove coverage on resume.
  const rows = new Map((report?.restart ? [] : prior.inputs.slice(0, progress?.count ?? 0)).map(item => [key(item), item]));
  for (const item of items) {
    const id = key(item);
    const previous = rows.get(id);
    if (kind === "issues" && connection.providerId === "clickup" && previous) {
      const current = item as { upstream?: { listId?: string; listIds?: string[] } };
      const prior = previous as { upstream?: { listId?: string; listIds?: string[] } };
      if (current.upstream && prior.upstream) {
        const listIds = [...new Set([...(prior.upstream.listIds ?? []), ...(current.upstream.listIds ?? [])])];
        rows.set(id, { ...item, upstream: { ...current.upstream, listId: prior.upstream.listId, listIds } });
        continue;
      }
    }
    rows.set(id, item);
  }
  const count = rows.size;
  const verifiedAt = { ...prior.verifiedAt };
  for (const item of items) verifiedAt[key(item)] = sliceStarted;
  if (!complete) for (const item of prior.inputs) if (!rows.has(key(item))) rows.set(key(item), item);
  const saved = await updateJsonFile(root, path, empty, async current => {
    await verifyScope(root, connection);
    await selection?.assertCurrent();
    if (current.attempt !== attempt) throw new DiscoverySuperseded("A newer discovery started. Refresh to see the latest results.");
    return {
      scope: cacheScope(scope, coverage), inputs: [...rows.values()], coverage,
      verifiedAt: Object.fromEntries([...rows.keys()].flatMap(id => verifiedAt[id] ? [[id, verifiedAt[id]!]] : [])),
      checkedAt: complete || count === rows.size ? started : prior.checkedAt,
      ...(nextPage && { progress: { version: 2 as const, keys: report?.restart ? [] : keys, count, started, ...(page && !report?.restart && { page }), ...(issue && { issue }), ...(boundary && !report?.restart && { boundary }) } })
    };
  });
  return { ...saved, sliceKeys: items.map(key) };
}

export function selectedDiscoveryPath(connectionId: string, source: string, revision: string) {
  const id = createHash("sha256").update(JSON.stringify([connectionId, source, revision])).digest("hex");
  return `data/state/selected-discovery/${id}.json`;
}

export async function selectedDiscovery<T>(connection: ConnectorConnection, source: string, revision: string, root: string) {
  const cache = await readJsonFile<DiscoveryCache<T> | null>(root, selectedDiscoveryPath(connection.id, source, revision), null);
  return cache && matchesCache(cache, connection) ? cache : null;
}

// Preserve a manual scan's progress and reject a concurrent manual writer.
export async function publishSelectedDiscovery<T>(
  root: string, connection: ConnectorConnection, inputs: T[],
  key: (item: T) => string, belongs: (item: T) => boolean, assertCurrent: () => Promise<void>, scanStartedAt: string
) {
  const scope = scopeKey(connection);
  const empty: DiscoveryCache<T> = { scope: cacheScope(scope, {
    complete: false, issueLimit: false, reason: "limit", nextPage: null, continuation: null
  }), checkedAt: new Date().toISOString(), inputs: [], coverage: {
    complete: false, issueLimit: false, reason: "limit", nextPage: null, continuation: null
  } };
  await updateJsonFile<DiscoveryCache<T>>(root, discoveryCachePath(connection.id, "issues"), empty, async current => {
    await verifyScope(root, connection);
    await assertCurrent();
    if (current.attempt && Date.now() - (current.attemptStartedAt ?? Date.now()) < 60_000) {
      throw Error("Manual discovery is running. Retry on the next poll.");
    }
    const cache = matchesCache(current, connection) ? current : empty;
    if ((cache.coverage?.complete && Date.parse(cache.checkedAt) > Date.parse(scanStartedAt)) ||
        cache.inputs.some(item => belongs(item) && Date.parse(cache.verifiedAt?.[key(item)] ?? "") > Date.parse(scanStartedAt))) {
      throw Error("A newer discovery updated this source. Retry on the next poll.");
    }
    const polled = { ...cache.polled };
    for (const old of cache.inputs.filter(belongs)) delete polled[key(old)];
    for (const item of inputs) polled[key(item)] = true;
    if (cache.progress) {
      // The manual scan owns the ordered prefix used by its continuation.
      const byKey = new Map(inputs.map(item => [key(item), item]));
      const merged = cache.inputs.map(item => {
        const next = byKey.get(key(item));
        byKey.delete(key(item));
        return next ?? item;
      });
      const verifiedAt = { ...cache.verifiedAt };
      for (const item of inputs) verifiedAt[key(item)] = scanStartedAt;
      const { attempt: _attempt, attemptStartedAt: _started, ...retained } = cache;
      return { ...retained, inputs: [...merged, ...byKey.values()], verifiedAt, polled };
    }
    const others = cache.inputs.filter(item => !belongs(item));
    const verifiedAt = { ...cache.verifiedAt };
    for (const old of cache.inputs.filter(belongs)) delete verifiedAt[key(old)];
    for (const item of inputs) verifiedAt[key(item)] = scanStartedAt;
    const { attempt: _attempt, attemptStartedAt: _started, ...retained } = cache;
    return { ...retained, inputs: [...others, ...inputs], verifiedAt, polled };
  });
}
