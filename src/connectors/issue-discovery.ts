import { readStoredTasks } from "../core/tasks/store.ts";
import { withFileLock } from "../core/infra/fs.ts";
import { cachedDiscovery, requireConnection, scanDiscovery, verifyScope, type DiscoveryCache } from "./discovery-coverage.ts";
import { resolveGitTopLevel, withProjectRegistryLock } from "../core/projects/registry.ts";
import { createTask, listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { CreateTaskInput, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { getConnectorAccessToken, importConnectorTasks } from "./connections.ts";
import { readIssueState } from "./issue-closure-provider.ts";
import { readIssueDependencies } from "./issue-dependencies.ts";
import { backlogReadiness } from "./issue-readiness.ts";
import { enrichIssueDependencies } from "./issue-enrichment.ts";
import { activeLink, indexIssueLinks, issueKey } from "./issue-links.ts";
import { adoptLegacyIssueLinks, legacyLink } from "./legacy-issue-links.ts";
import { resolveIssueProject } from "./project-issue-binding.ts";
import { projectAssignmentForList } from "./providers/clickup-sync-state.ts";
import { bindIssueToLocalRepo } from "./repo-bind.ts";
import { readConnectionSnapshot } from "./store.ts";
import { conflictingAccount } from "./source-placement.ts";
import type { ConnectorVault } from "./vault/index.ts";

type LinkedInput = CreateTaskInput & { upstream: UpstreamIssue };

function matches(task: HarnessTask, issue: UpstreamIssue): boolean {
  if (task.source !== issue.provider || task.upstream?.connectionId !== issue.connectionId) return false;
  if (task.upstream) return issueKey(task.upstream) === issueKey(issue) || task.upstream.url === issue.url;
  return legacyLink(task)?.url === issue.url;
}

export async function pickupLinkedIssue(root: string, input: CreateTaskInput, options?: {
  restartClosed?: boolean;
  create?: () => Promise<HarnessTask>;
}): Promise<HarnessTask> {
  const issue = input.upstream;
  if (!issue || issue.provider !== input.source) throw new Error("A matching upstream ticket is required.");
  return withFileLock(root, "data/state/issue-pickup", async () => {
    await adoptLegacyIssueLinks(root);
    const linked = (await listTasks(root)).filter((task) => matches(task, issue));
    const current = linked.filter(activeLink);
    if (current.length > 1) throw new Error("Multiple local tickets link to this source. Resolve the duplicate before starting work.");
    const existing = current[0] ?? (options?.restartClosed ? undefined : linked.at(-1));
    if (existing) {
      if (existing.upstream || existing.resolution) return existing;
      return updateTask(root, existing.id, (task) => task.resolution ? task : { ...task, upstream: issue });
    }
    return options?.create ? options.create() : createTask(root, input);
  });
}

async function candidateList(root: string,
  { inputs, checkedAt, coverage, progress, verifiedAt }: DiscoveryCache<LinkedInput>, tasks: HarnessTask[]) {
  const { legacyIssueOwners } = await readConnectionSnapshot(root);
  const lookup = indexIssueLinks(tasks, new Map(Object.entries(legacyIssueOwners)));
  return inputs.flatMap(({ title, upstream }, index) => {
    const key = issueKey(upstream);
    const match = lookup(upstream, verifiedAt?.[key] ?? checkedAt);
    if (!match) return [];
    const { taskId, ambiguousLink } = match;
    const readiness = backlogReadiness(upstream).readiness;
    const stale = Date.now() - Date.parse(verifiedAt?.[key] ?? checkedAt) > 15 * 60 * 1000;
    return [{ key, title, url: upstream.url, readiness: stale ? "unverified" : readiness, verifiedAt: verifiedAt?.[key] ?? null,
      fetchedThisScan: coverage?.complete === true || index < (progress?.count ?? 0), ...(taskId && { taskId }), ...(ambiguousLink && { ambiguousLink }) }];
  });
}

export async function listDiscoveredIssues(root: string, id: string) {
  const connection = await requireConnection(root, id);
  const cache = await cachedDiscovery<LinkedInput>(root, connection, "issues");
  const items = cache ? await candidateList(root, cache, await readStoredTasks(root)) : [];
  await verifyScope(root, connection);
  return { items, coverage: cache?.coverage ?? null };
}

export async function discoverIssues(
  root: string, id: string, options: { vault?: ConnectorVault; detailed?: boolean; incremental?: boolean; refreshDependencies?: boolean }, continuation?: string
) {
  const connection = await requireConnection(root, id);
  const prior = await cachedDiscovery<LinkedInput>(root, connection, "issues");
  const latest = await scanDiscovery<LinkedInput>(root, connection, "issues", continuation,
    item => issueKey(item.upstream), async scan => {
      const inputs = await importConnectorTasks(root, id, options, scan);
      const linked = inputs.map(input => {
        if (input.upstream?.connectionId !== id || input.upstream.provider !== connection.providerId) {
          throw new Error("Connector returned a ticket for a different account.");
        }
        return { ...input, upstream: input.upstream };
      });
      const token = await getConnectorAccessToken(id, { root, ...options });
      return token ? enrichIssueDependencies(linked, prior?.inputs ?? [], token, options.refreshDependencies,
        [...(connection.config.clickup?.subscribedListIds ?? []), ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])]) : linked;
    });
  const candidates = await candidateList(root, latest, await readStoredTasks(root));
  const slice = options.incremental ? new Set(latest.sliceKeys) : null;
  const items = slice ? candidates.filter(item => slice.has(item.key)) : candidates;
  await verifyScope(root, connection);
  return { items, coverage: latest.coverage ?? null, ...(latest.coverage?.complete && { total: candidates.length }) };
}

export async function startDiscoveredIssue(root: string, id: string, key: unknown, options: { vault?: ConnectorVault; expectedProjectId?: unknown }) {
  const connection = await requireConnection(root, id);
  const input = (await cachedDiscovery<LinkedInput>(root, connection, "issues"))?.inputs.find(candidate => issueKey(candidate.upstream) === key);
  if (!input || input.upstream.connectionId !== id || input.upstream.provider !== connection.providerId) {
    throw new Error("Ticket unavailable. Sync the connection to refresh the list.");
  }
  const token = await getConnectorAccessToken(id, { root, ...options });
  if (!token) throw new Error("Reconnect this provider to start work.");
  const before = await readConnectionSnapshot(root);
  if (connection.lastError || (connection.authMethod === "gh_cli" && !connection.identity)) {
    throw new Error("Check this account's permissions before starting.");
  }
  const state = await readIssueState(input.upstream, token);
  if (state.closed) throw new Error("This ticket is closed upstream.");
  const dependencies = await readIssueDependencies(input.upstream, token, fetch, undefined,
    [...(connection.config.clickup?.subscribedListIds ?? []), ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])]);
  const { readiness, cycle } = backlogReadiness({ ...input.upstream, dependencies });
  if (readiness === "blocked") throw new Error(cycle ? "A dependency cycle blocks this ticket." : "Open blockers prevent starting this ticket.");
  if (readiness !== "ready") throw new Error("Dependencies could not be verified. Refresh before starting.");
  const upstream = { ...input.upstream, description: state.description ?? "", dependencies: {
    ...dependencies, checkedAt: new Date().toISOString()
  } };
  const selected = { ...input, upstream, title: state.title ?? input.title,
    description: state.description ? `${input.description}\n\n${state.description}` : input.description };
  return pickupLinkedIssue(root, input, {
    restartClosed: true,
    create: () => withProjectRegistryLock(root, async () => {
      await verifyScope(root, connection);
      if (JSON.stringify(before) !== JSON.stringify(await readConnectionSnapshot(root))) {
        throw new Error("Source permissions or assignment changed. Refresh before starting.");
      }
      const cached = await cachedDiscovery<LinkedInput>(root, connection, "issues");
      const current = cached?.inputs.find(candidate => issueKey(candidate.upstream) === key);
      if (!current || JSON.stringify(current) !== JSON.stringify(input)) {
        throw new Error("Source changed. Refresh before starting.");
      }
      const { provider, url } = upstream;
      let task: CreateTaskInput;
      if (provider === "clickup") {
        const config = connection.config.clickup;
        const lists = [...new Set([...(input.upstream.listIds ?? []), ...(state.listId ? [state.listId] : [])])];
        const bindings = lists.map(list => (list === config?.listId || config?.subscribedListIds?.includes(list))
          ? config.listProjectBindings?.[list] : undefined);
        if (!state.listId || !bindings.length || !bindings[0] || !bindings.every(value => value === bindings[0])) {
          throw new Error("Assign this ticket to one active project for all subscribed lists before starting.");
        }
        const assignment = await projectAssignmentForList(root, state.listId, id);
        if (!assignment.projectId || !assignment.repoPath || resolveGitTopLevel(assignment.repoPath) !== assignment.repoPath) {
          throw new Error("Assign this ticket to an active project with an available checkout before starting.");
        }
        task = { ...selected, ...assignment };
      } else {
        const project = await resolveIssueProject(root, provider, url, id, upstream.project);
        if (!project) throw new Error("Assign this repository to an active project before starting.");
        if (conflictingAccount(before.connections, connection, project.id)) {
          throw new Error("This project uses a different account. Check its connection in Settings.");
        }
        const bound = bindIssueToLocalRepo(provider, url, project.repoPath);
        task = { ...selected, ...bound, description: state.description ? `${bound.description}\n\n${state.description}` : bound.description,
          projectId: project.id, repoPath: project.repoPath };
      }
      if (options.expectedProjectId !== undefined && task.projectId !== options.expectedProjectId) {
        throw new Error("Project changed. Refresh the backlog before starting.");
      }
      const details = [
        ...(upstream.labels?.length ? [`Labels: ${upstream.labels.join(", ")}`] : []),
        ...(upstream.priority ? [`Priority: ${upstream.priority}`] : []),
        ...dependencies.blockers.map(blocker => `Blocker (${blocker.state}): ${blocker.url ?? "Inaccessible"}`)
      ];
      if (details.length) task = { ...task, description: `${task.description}\n\n${details.join("\n")}` };
      return createTask(root, { ...task, reviewPreference: "plan_and_final" });
    })
  });
}
