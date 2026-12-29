import { processDiscoveredAutomation } from "./issue-automation.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import { withFileLock } from "../core/infra/fs.ts";
import { cachedDiscovery, requireConnection, scanDiscovery, verifyScope, type DiscoveryCache } from "./discovery-coverage.ts";
import { withProjectRegistryLock } from "../core/projects/registry.ts";
import { createTask, listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { CreateTaskInput, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { getConnectorAccessToken, importConnectorTasks } from "./connections.ts";
import { readIssueState } from "./issue-closure-provider.ts";
import { readIssueDependencies } from "./issue-dependencies.ts";
import { backlogReadiness } from "./issue-readiness.ts";
import { enrichIssueDependencies } from "./issue-enrichment.ts";
import { activeLink, indexIssueLinks, issueKey } from "./issue-links.ts";
import { adoptLegacyIssueLinks, legacyLink } from "./legacy-issue-links.ts";
import { resolveEffectiveIssueProject } from "./project-issue-binding.ts";
import { bindIssueToLocalRepo } from "./repo-bind.ts";
import { readConnectionSnapshot } from "./store.ts";
import type { ConnectorVault } from "./vault/index.ts";

type LinkedInput = CreateTaskInput & { upstream: UpstreamIssue };

function matches(task: HarnessTask, issue: UpstreamIssue): boolean {
  if (task.source !== issue.provider || task.upstream?.connectionId !== issue.connectionId) return false;
  if (task.upstream) return issueKey(task.upstream) === issueKey(issue) || task.upstream.url === issue.url;
  return legacyLink(task)?.url === issue.url;
}

export async function pickupLinkedIssue(root: string, input: CreateTaskInput, options?: {
  restartClosed?: boolean | ((latest: HarnessTask) => boolean);
  automatic?: (retired: HarnessTask | undefined) => Promise<void>;
  create?: () => Promise<HarnessTask>;
}): Promise<HarnessTask> {
  const issue = input.upstream;
  if (!issue || issue.provider !== input.source) throw new Error("A matching upstream ticket is required.");
  return withFileLock(root, "data/state/issue-pickup", async () => {
    await adoptLegacyIssueLinks(root);
    const linked = (await listTasks(root)).filter((task) => matches(task, issue));
    const current = linked.filter(activeLink);
    if (current.length > 1) throw new Error("Multiple local tickets link to this source. Resolve the duplicate before starting work.");
    // Tasks are inserted newest first. The latest pickup sets the retirement boundary.
    const latest = linked[0];
    const restart = options?.restartClosed;
    let existing = current[0];
    if (!existing && latest) {
      const allowed = typeof restart === "function" ? restart(latest) : restart;
      if (!allowed) existing = latest;
    }
    if (existing) {
      if (existing.upstream || existing.resolution) return existing;
      return updateTask(root, existing.id, (task) => task.resolution ? task : { ...task, upstream: issue });
    }
    await options?.automatic?.(latest);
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
  root: string, id: string, options: { scope?: unknown; vault?: ConnectorVault; detailed?: boolean; incremental?: boolean; refreshDependencies?: boolean }, continuation?: string
) {
  const connection = await requireConnection(root, id, options.scope);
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
  await verifyScope(root, connection);
  const freshKeys = new Set(latest.sliceKeys);
  if (latest.coverage?.complete || connection.providerId !== "clickup") {
    const verified = latest.coverage?.complete ? latest.inputs : latest.inputs.filter(input => freshKeys.has(issueKey(input.upstream)));
    await processDiscoveredAutomation(root, connection, verified, options);
  }
  const candidates = await candidateList(root, latest, await readStoredTasks(root));
  const slice = options.incremental ? new Set(latest.sliceKeys) : null;
  const items = slice ? candidates.filter(item => slice.has(item.key)) : candidates;
  await verifyScope(root, connection);
  return { items, coverage: latest.coverage ?? null, ...(latest.coverage?.complete && { total: candidates.length }) };
}

export async function startDiscoveredIssue(root: string, id: string, key: unknown, options: { scope?: unknown; vault?: ConnectorVault; expectedProjectId?: unknown; fetchImpl?: typeof fetch; triggerCommentId?: string; triggerText?: string; automatic?: (retired: HarnessTask | undefined) => Promise<void> }) {
  const connection = await requireConnection(root, id, options.scope);
  const discovery = await cachedDiscovery<LinkedInput>(root, connection, "issues");
  if (connection.providerId === "clickup" && !discovery?.coverage?.complete) {
    throw Error("Finish syncing all ClickUp lists before starting.");
  }
  const input = discovery?.inputs.find(candidate => issueKey(candidate.upstream) === key);
  if (!input || input.upstream.connectionId !== id || input.upstream.provider !== connection.providerId) {
    throw new Error("Ticket unavailable. Sync the connection to refresh the list.");
  }
  const token = await getConnectorAccessToken(id, { root, ...options });
  if (!token) throw new Error("Reconnect this provider to start work.");
  const before = await readConnectionSnapshot(root);
  if (connection.lastError || (connection.authMethod === "gh_cli" && !connection.identity)) {
    throw new Error("Check this account's permissions before starting.");
  }
  const state = await readIssueState(input.upstream, token, options.fetchImpl ?? fetch);
  if (state.closed) throw new Error("This ticket is closed upstream.");
  const dependencies = await readIssueDependencies(input.upstream, token, options.fetchImpl ?? fetch, undefined,
    [...(connection.config.clickup?.subscribedListIds ?? []), ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])]);
  const { readiness, cycle } = backlogReadiness({ ...input.upstream, dependencies });
  if (readiness === "blocked") throw new Error(cycle ? "A dependency cycle blocks this ticket." : "Open blockers prevent starting this ticket.");
  if (readiness !== "ready") throw new Error("Dependencies could not be verified. Refresh before starting.");
  const upstream = { ...input.upstream, ...(options.automatic && options.triggerCommentId && { triggerCommentId: options.triggerCommentId }), description: state.description ?? "", dependencies: {
    ...dependencies, checkedAt: new Date().toISOString()
  } };
  const selected = { ...input, upstream, title: state.title ?? input.title,
    description: state.description ? `${input.description}\n\n${state.description}` : input.description };
  return pickupLinkedIssue(root, input, {
    restartClosed: true,
    ...(options.automatic && { automatic: options.automatic }),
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
      if (provider === "clickup") {
        if (!state.listId || (upstream.listIds?.length ? !upstream.listIds.includes(state.listId) : upstream.listId !== state.listId)) {
          throw new Error("ClickUp list membership changed. Refresh before starting.");
        }
      }
      const project = await resolveEffectiveIssueProject(root, connection, upstream);
      if (!project) throw new Error("Assign this issue to an active project with an available checkout before starting.");
      const bound = provider === "clickup" ? selected : bindIssueToLocalRepo(provider, url, project.repoPath);
      let task: CreateTaskInput = { ...selected, ...bound, projectId: project.id, repoPath: project.repoPath };
      if (provider !== "clickup" && state.description) task = { ...task, description: `${bound.description}\n\n${state.description}` };
      if (options.expectedProjectId !== undefined && task.projectId !== options.expectedProjectId) {
        throw new Error("Project changed. Refresh the backlog before starting.");
      }
      const details = [
        ...(options.automatic && options.triggerText ? ["Planning request", options.triggerText] : []),
        ...(upstream.labels?.length ? [`Labels: ${upstream.labels.join(", ")}`] : []),
        ...(upstream.priority ? [`Priority: ${upstream.priority}`] : []),
        ...dependencies.blockers.map(blocker => `Blocker (${blocker.state}): ${blocker.url ?? "Inaccessible"}`)
      ];
      if (details.length) task = { ...task, description: `${task.description}\n\n${details.join("\n")}` };
      return createTask(root, { ...task, reviewPreference: "plan_and_final" });
    })
  });
}
