import { automationReasons } from "./issue-automation.ts";
import { backlogReadiness, markDependencyCycles } from "./issue-readiness.ts";
import { groupAssignments, sourceResolver, type SourceDecisions } from "./source-placement.ts";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readStoredProjects, type ProjectRecord } from "../core/projects/registry.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import type { DiscoveryCoverage } from "../shared/connector-coverage.ts";
import type { ConnectorConnection, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { cachedDiscovery } from "./discovery-coverage.ts";
import { indexIssueLinks, issueIdentity, issueKey, repositoryKey } from "./issue-links.ts";
import { parseRemoteRepoRef, readOriginRemote } from "./repo-bind.ts";
import { readConnectionSnapshot } from "./store.ts";

type Input = { title: string; upstream: UpstreamIssue };
type Snapshot = { polled?: Record<string, true> | undefined; connection: ConnectorConnection; checkedAt: string; complete: boolean; inputs: Input[]; verifiedAt?: Record<string, string> | undefined; count?: number | undefined };

export function projectBacklogRows(snapshots: Snapshot[], projects: ProjectRecord[], tasks: HarnessTask[], origins: Map<string, string>, legacyOwners = new Map<string, string>(),
  decisions: SourceDecisions = {}, unavailable = new Set<string>(), connections = snapshots.map(s => s.connection)) {
  const lookup = indexIssueLinks(tasks, legacyOwners);
  const resolve = sourceResolver(projects, origins, connections, decisions, unavailable);
  const resolveDefault = sourceResolver(projects, origins, connections, { ...decisions, overrides: {} }, unavailable);
  const rows = new Map<string, ReturnType<typeof backlogReadiness> & {
    placement: ReturnType<typeof resolve>; description: string | undefined;
    key: string; startKey: string; connectionId: string; source: UpstreamIssue["provider"]; number: string; title: string;
    url: string; labels: string[]; priority: string | undefined; updatedAt: string | undefined; checkedAt: string;
    stale: boolean; projectId: string | undefined; overrideProjectId: string | undefined; defaultProjectId: string | undefined;
    projectName: string | undefined; defaultProjectName: string | undefined; automationReason?: string; taskId: string | undefined; ambiguousLink: boolean;
  }>();
  for (const snapshot of snapshots) for (const [index, input] of snapshot.inputs.entries()) {
    const issue = input.upstream;
    if (issue.connectionId !== snapshot.connection.id || issue.provider !== snapshot.connection.providerId) continue;
    const key = issueIdentity(issue);
    const placement = resolve(snapshot.connection, issue);
    const projectId = placement.projectId;
    const verifiedAt = snapshot.verifiedAt?.[issueKey(issue)];
    const checkedAt = verifiedAt ?? snapshot.checkedAt;
    const stale = (!snapshot.complete && !snapshot.polled?.[issueKey(issue)] && (issue.provider === "clickup" || index >= (snapshot.count ?? 0))) ||
      Date.now() - Date.parse(checkedAt) > 15 * 60 * 1000;
    const match = lookup(issue, checkedAt);
    if (!match) continue;
    const row = { key, startKey: issueKey(issue), connectionId: snapshot.connection.id, source: issue.provider, number: issue.id,
      title: input.title, url: issue.url, labels: issue.labels ?? [], priority: issue.priority,
      updatedAt: issue.updatedAt, checkedAt, stale,
      projectId, placement, overrideProjectId: placement.overrideProjectId,
      defaultProjectId: resolveDefault(snapshot.connection, issue).projectId,
      projectName: projects.find(p => p.id === projectId)?.name,
      defaultProjectName: projects.find(p => p.id === resolveDefault(snapshot.connection, issue).projectId)?.name,
      description: issue.description, ...backlogReadiness(issue), ...match };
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
    if (origin && !ref) origins.set(p.id, "unsupported");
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
  const unavailable = new Set<string>();
  if (snapshots.some(s => s.cache?.inputs.length)) {
    await Promise.all(projects.map(async project => {
      const marker = await stat(join(project.repoPath, ".git")).catch(() => undefined);
      if (!marker?.isDirectory() && !marker?.isFile()) unavailable.add(project.id);
    }));
  }
  const rows = projectBacklogRows(snapshots.flatMap(({ connection, cache }) => cache ? [{
    connection, checkedAt: cache.checkedAt, complete: cache.coverage?.complete === true,
    inputs: markDependencyCycles(cache.inputs), verifiedAt: cache.verifiedAt, polled: cache.polled, count: cache.progress?.count
  }] : []), projects, tasks, origins, legacyOwners, connectionSnapshot.sourceDecisions, unavailable, connections);
  const reasons = await automationReasons(root);
  for (const row of rows) {
    const reason = reasons[row.startKey];
    if (reason) row.automationReason = reason;
  }
  const sources: Array<{ id: string; source: ConnectorConnection["providerId"]; coverage: DiscoveryCoverage | null }> =
    snapshots.map(({ connection, cache }) => ({ id: connection.id, source: connection.providerId, coverage: cache?.coverage ?? null }));
  const groups = groupAssignments(rows, connections, connectionSnapshot.sourceDecisions);
  return { rows, connections: sources, groups, projects, connectionSnapshot };
}
