import { createHash } from "node:crypto";
import type { ProjectRecord } from "../core/projects/registry.ts";
import type { ConnectorConnection, UpstreamIssue } from "../core/types.ts";
import type { AssignmentGroup, PlacementReason } from "../shared/source-assignment.ts";
import { textContainsHarnessTrigger } from "./providers/clickup-markers.ts";
import { repositoryKey } from "./issue-links.ts";

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface SourceDecisions {
  bindings?: Record<string, { repository: string; projectId: string }>;
  deferred?: Record<string, string>;
}

export function sourceKey(connection: ConnectorConnection, source: string, project?: string) {
  const identity = connection.providerId === "gitlab" && project && /^\d+$/.test(project) ? project : source;
  return fingerprint([connection.providerId, connection.id, connection.identity?.subject, identity]);
}

export function repositoryMatches(projects: ProjectRecord[], origins: Map<string, string>, repo: string) {
  const explicit = projects.filter(p => p.repositoryUrl?.toLowerCase() === repo);
  return explicit.length ? explicit : projects.filter(p => !p.requireSourceBinding && !p.repositoryUrl && origins.get(p.id) === repo);
}

export function conflictingAccount(connections: ConnectorConnection[], account: ConnectorConnection, projectId: string) {
  return account.providerId !== "clickup" && connections.some(other => other.providerId === account.providerId &&
    other.status === "connected" && other.id !== account.id && other.config.projectIds?.includes(projectId));
}

interface Placement {
  id: string;
  source: string;
  projectId?: string;
  reason?: PlacementReason;
  repairProjectId?: string;
}

export function sourceResolver(projects: ProjectRecord[], origins: Map<string, string>, connections: ConnectorConnection[],
  decisions: SourceDecisions, unavailable: Set<string>) {
  const resolved = new Map<string, Placement>();
  const byId = new Map(projects.map(p => [p.id, p]));
  return (connection: ConnectorConnection, issue: UpstreamIssue): Placement => {
    const repo = repositoryKey(issue.provider, issue.url);
    const lists = issue.listIds ?? (issue.listId ? [issue.listId] : []);
    const source = repo ?? (issue.provider === "clickup" ? [...lists].sort().join(", ") : "");
    const id = sourceKey(connection, source, issue.project);
    const cached = resolved.get(id);
    if (cached && cached.source === source) return cached;
    const hold = (reason: PlacementReason, repairProjectId?: string): Placement =>
      ({ id, source, reason, ...(repairProjectId && { repairProjectId }) });
    function resolve(): Placement {
      if (!source || connection.lastError || (connection.authMethod === "gh_cli" && !connection.identity)) return hold("permissions");
      let target: string | undefined;
      if (issue.provider === "clickup") {
        const config = connection.config.clickup;
        const bindings = lists.map(list => (config?.listId === list || config?.subscribedListIds?.includes(list))
          ? config.listProjectBindings?.[list] : undefined);
        if (!bindings.every(value => value === bindings[0])) return hold("membership");
        target = bindings[0];
        if (!target && lists.length !== 1) return hold("membership");
      } else {
        const binding = decisions.bindings?.[id];
        if (binding) {
          const linked = byId.get(binding.projectId)?.repositoryUrl ?? origins.get(binding.projectId);
          if (binding.repository !== source || (linked && linked.toLowerCase() !== source)) return hold("changed", binding.projectId);
          target = binding.projectId;
        } else {
          const matches = repositoryMatches(projects, origins, source);
          if (matches.length > 1) return hold("ambiguous");
          target = matches[0]?.id;
        }
      }
      if (!target) return hold("unmatched");
      const project = byId.get(target);
      if (!project || unavailable.has(target)) return hold("missing", target);
      if (project.status !== "active") return hold("paused", target);
      if (conflictingAccount(connections, connection, target)) return hold("conflict", target);
      return { id, source, projectId: target };
    }
    const result = resolve();
    resolved.set(id, result);
    return result;
  };
}

export function groupAssignments(rows: Array<{ key: string; connectionId: string; projectId: string | undefined;
  title: string; labels: string[]; description: string | undefined; taskId: string | undefined; ambiguousLink: boolean;
  placement: Placement }>, connections: ConnectorConnection[], decisions: SourceDecisions) {
  const groups = new Map<string, AssignmentGroup>();
  for (const row of rows) {
    const { id, source, reason, repairProjectId } = row.placement;
    if (row.projectId || !reason || row.taskId || row.ambiguousLink) continue;
    const account = connections.find(c => c.id === row.connectionId)!;
    const group: AssignmentGroup = groups.get(id) ?? {
      id, source, reason, provider: account.providerId, connectionId: account.id, account: account.accountLabel || account.id,
      ...(repairProjectId && { repairProjectId }), count: 0, signals: 0, examples: [], deferred: decisions.deferred?.[id] === reason
    };
    group.count++;
    if (group.examples.length < 3) group.examples.push(row.title.slice(0, 140));
    if (row.labels.some(label => /^mc$/i.test(label)) || /(?:^|[^\w])@mc\b/i.test(row.description ?? "") ||
      (account.providerId === "clickup" && textContainsHarnessTrigger(row.description))) group.signals++;
    groups.set(id, group);
  }
  return [...groups.values()];
}
