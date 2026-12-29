import { readStoredProjects, type ProjectRecord } from "../core/projects/registry.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import type { DiscoveryCoverage } from "../shared/connector-coverage.ts";
import type { ConnectorConnection, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { cachedDiscovery } from "./discovery-coverage.ts";
import { indexIssueLinks, issueIdentity, issueKey, repositoryKey } from "./issue-links.ts";
import { parseRemoteRepoRef, readOriginRemote } from "./repo-bind.ts";
import { readConnectionSnapshot } from "./store.ts";

type Input = { title: string; upstream: UpstreamIssue };
type Snapshot = { connection: ConnectorConnection; checkedAt: string; complete: boolean; inputs: Input[]; verifiedAt?: Record<string, string> | undefined; count?: number | undefined };

export function projectBacklogRows(snapshots: Snapshot[], projects: ProjectRecord[], tasks: HarnessTask[], origins: Map<string, string>, legacyOwners = new Map<string, string>()) {
  const lookup = indexIssueLinks(tasks, legacyOwners);
  const defaults = new Map<string, string | undefined>();
  const resolveRepo = (key: string) => {
    if (defaults.has(key)) return defaults.get(key);
    const explicit = projects.filter(p => p.repositoryUrl?.toLowerCase() === key);
    const matches = explicit.length ? explicit : projects.filter(p => !p.repositoryUrl && origins.get(p.id) === key);
    const id = matches.length === 1 && matches[0]?.status === "active" ? matches[0].id : undefined;
    defaults.set(key, id);
    return id;
  };
  const rows = new Map<string, {
    key: string; connectionId: string; source: UpstreamIssue["provider"]; number: string; title: string;
    url: string; labels: string[]; priority: string | undefined; updatedAt: string | undefined; checkedAt: string;
    stale: boolean; projectId: string | undefined; taskId: string | undefined; ambiguousLink: boolean;
  }>();
  for (const snapshot of snapshots) for (const [index, input] of snapshot.inputs.entries()) {
    const issue = input.upstream;
    if (issue.connectionId !== snapshot.connection.id || issue.provider !== snapshot.connection.providerId) continue;
    const key = issueIdentity(issue);
    const repo = repositoryKey(issue.provider, issue.url);
    const config = snapshot.connection.config.clickup;
    const memberships = issue.listIds ?? (issue.listId ? [issue.listId] : []);
    const bindings = memberships.map(listId => {
      const subscribed = config?.listId === listId || config?.subscribedListIds?.includes(listId);
      return subscribed ? config?.listProjectBindings?.[listId] : undefined;
    });
    const bound = bindings.length && bindings.every(id => id === bindings[0]) ? bindings[0] : undefined;
    const projectId = issue.provider === "clickup"
      ? projects.find(p => p.id === bound && p.status === "active")?.id
      : repo ? resolveRepo(repo) : undefined;
    const verifiedAt = snapshot.verifiedAt?.[issueKey(issue)];
    const checkedAt = verifiedAt ?? snapshot.checkedAt;
    const stale = (!snapshot.complete && index >= (snapshot.count ?? 0)) ||
      Date.now() - Date.parse(checkedAt) > 15 * 60 * 1000;
    const match = lookup(issue, checkedAt);
    if (!match) continue;
    const row = { key, connectionId: snapshot.connection.id, source: issue.provider, number: issue.id,
      title: input.title, url: issue.url, labels: issue.labels ?? [], priority: issue.priority,
      updatedAt: issue.updatedAt, checkedAt, stale,
      projectId, ...match };
    const previous = rows.get(key);
    // A task in multiple lists cannot be routed when their bindings disagree.
    if (previous && previous.projectId !== projectId) row.projectId = undefined;
    rows.set(key, row);
  }
  return [...rows.values()];
}

// Bound Git subprocesses across concurrent requests and reuse results for unchanged checkouts.
const originCache = new Map<string, { expires: number; value: Promise<string | null> }>();
let activeOrigins = 0;
const originWaiters: Array<() => void> = [];

async function boundedOrigin(path: string) {
  if (activeOrigins >= 4) await new Promise<void>(resolve => originWaiters.push(resolve));
  else activeOrigins++;
  try {
    return await readOriginRemote(path);
  } finally {
    const next = originWaiters.shift();
    if (next) next();
    else activeOrigins--;
  }
}

function cachedOrigin(project: ProjectRecord) {
  const key = JSON.stringify([project.repoPath, project.updatedAt]);
  const prior = originCache.get(key);
  if (prior && prior.expires > Date.now()) return prior.value;
  const value = boundedOrigin(project.repoPath);
  originCache.delete(key);
  if (originCache.size >= 512) originCache.delete(originCache.keys().next().value!);
  originCache.set(key, { value, expires: Date.now() + 30_000 });
  return value;
}

export async function projectBacklogSnapshot(root: string) {
  const projects = await readStoredProjects(root);
  const connectionSnapshot = await readConnectionSnapshot(root);
  const connections = connectionSnapshot.connections.filter(c => c.status === "connected" && ["github", "gitlab", "clickup"].includes(c.providerId));
  const snapshots = await Promise.all(connections.map(async connection => {
    const cache = await cachedDiscovery<Input>(root, connection, "issues");
    return { connection, cache };
  }));
  const explicit = new Set(projects.flatMap(p => p.repositoryUrl ? [p.repositoryUrl.toLowerCase()] : []));
  const needsOrigins = snapshots.some(({ cache }) => cache?.inputs.some(({ upstream }) => {
    const repo = repositoryKey(upstream.provider, upstream.url);
    return repo && !explicit.has(repo);
  }));
  const origins = new Map<string, string>();
  if (needsOrigins) await Promise.all(projects.filter(p => !p.repositoryUrl).map(async p => {
    const origin = await cachedOrigin(p);
    const ref = origin && parseRemoteRepoRef(origin);
    if (ref) origins.set(p.id, `https://${ref.host}/${ref.slug}`.toLowerCase());
  }));
  const tasks = await readStoredTasks(root);
  const legacyOwners = new Map<string, string>(Object.entries(connectionSnapshot.legacyIssueOwners)
    .flatMap(([provider, id]) => id ? [[provider, id] as const] : []));
  const currentConnections = await readConnectionSnapshot(root);
  if (JSON.stringify(connectionSnapshot) !== JSON.stringify(currentConnections)) {
    throw new Error("Connections changed. Refresh the backlog.");
  }
  const current = await readStoredProjects(root);
  if (JSON.stringify(projects) !== JSON.stringify(current)) throw new Error("Projects changed. Refresh the backlog.");
  const rows = projectBacklogRows(snapshots.flatMap(({ connection, cache }) => cache ? [{
    connection, checkedAt: cache.checkedAt, complete: cache.coverage?.complete === true,
    inputs: cache.inputs, verifiedAt: cache.verifiedAt, count: cache.progress?.count
  }] : []), projects, tasks, origins, legacyOwners);
  const sources: Array<{ id: string; source: ConnectorConnection["providerId"]; coverage: DiscoveryCoverage | null }> =
    snapshots.map(({ connection, cache }) => ({ id: connection.id, source: connection.providerId, coverage: cache?.coverage ?? null }));
  return { rows, connections: sources };
}
