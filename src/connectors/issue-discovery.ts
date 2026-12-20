import { withFileLock } from "../core/infra/fs.ts";
import { cachedDiscovery, requireConnection, scanDiscovery, verifyScope, type DiscoveryCache } from "./discovery-coverage.ts";
import { withProjectRegistryLock } from "../core/projects/registry.ts";
import { createTask, listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { CreateTaskInput, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { getConnectorAccessToken, importConnectorTasks } from "./connections.ts";
import { readIssueState } from "./issue-closure-provider.ts";
import { adoptLegacyIssueLinks, legacyLink } from "./legacy-issue-links.ts";
import { resolveIssueProject } from "./project-issue-binding.ts";
import { projectAssignmentForList } from "./providers/clickup-sync-state.ts";
import { bindIssueToLocalRepo } from "./repo-bind.ts";
import { listConnections } from "./store.ts";
import type { ConnectorVault } from "./vault/index.ts";

type LinkedInput = CreateTaskInput & { upstream: UpstreamIssue };

function issueKey(issue: UpstreamIssue): string {
  const project = issue.provider === "github" ? issue.project?.toLowerCase() : issue.project;
  return JSON.stringify([issue.connectionId, issue.provider, project, issue.id]);
}

function matches(task: HarnessTask, issue: UpstreamIssue): boolean {
  if (task.source !== issue.provider || task.upstream?.connectionId !== issue.connectionId) return false;
  if (task.upstream) return issueKey(task.upstream) === issueKey(issue) || task.upstream.url === issue.url;
  return legacyLink(task)?.url === issue.url;
}

function active(task: HarnessTask): boolean {
  return !task.upstream?.closedAt && (!task.resolution || (task.resolution === "completed" && Boolean(task.upstream)));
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
    const current = linked.filter(active);
    if (current.length > 1) throw new Error("Multiple local tickets link to this source. Resolve the duplicate before starting work.");
    const existing = current[0] ?? (options?.restartClosed ? undefined : linked.at(-1));
    if (existing) {
      if (existing.upstream || existing.resolution) return existing;
      return updateTask(root, existing.id, (task) => task.resolution ? task : { ...task, upstream: issue });
    }
    return options?.create ? options.create() : createTask(root, input);
  });
}

function candidateList({ inputs, checkedAt }: DiscoveryCache<LinkedInput>, tasks: HarnessTask[]) {
  const keys = new Set(inputs.map(({ upstream }) => issueKey(upstream)));
  const linkKey = (source: UpstreamIssue) => JSON.stringify([source.connectionId, source.url]);
  const keysByUrl = new Map(inputs.map(({ upstream }) => [linkKey(upstream), issueKey(upstream)]));
  const localIds = new Map<string, string | null>();
  const closedSinceDiscovery = new Set<string>();
  for (const task of tasks) {
    const source = task.upstream ?? legacyLink(task);
    if (!source) continue;
    const key = issueKey(source);
    const match = keys.has(key) ? key : keysByUrl.get(linkKey(source));
    if (!match) continue;
    if (source.closedAt && source.closedAt >= checkedAt) closedSinceDiscovery.add(match);
    if (active(task)) localIds.set(match, localIds.has(match) ? null : task.id);
  }
  return inputs.flatMap(({ title, upstream }) => {
    const key = issueKey(upstream);
    if (closedSinceDiscovery.has(key)) return [];
    const taskId = localIds.get(key);
    return [{ key, title, url: upstream.url, ...(taskId ? { taskId } : {}) }];
  });
}

export async function listDiscoveredIssues(root: string, id: string) {
  const connection = await requireConnection(root, id);
  const cache = await cachedDiscovery<LinkedInput>(root, connection, "issues");
  const items = cache ? candidateList(cache, await listTasks(root)) : [];
  await verifyScope(root, connection);
  return { items, coverage: cache?.coverage ?? null };
}

export async function discoverIssues(
  root: string, id: string, options: { vault?: ConnectorVault; detailed?: boolean }, continuation?: string
) {
  const connection = await requireConnection(root, id);
  const latest = await scanDiscovery<LinkedInput>(root, connection, "issues", continuation,
    item => issueKey(item.upstream), async scan => {
      const inputs = await importConnectorTasks(root, id, options, {
        ...scan,
        ...(options.detailed && { maxPages: 1 })
      });
      return inputs.map(input => {
        if (input.upstream?.connectionId !== id || input.upstream.provider !== connection.providerId) {
          throw new Error("Connector returned a ticket for a different account.");
        }
        return { ...input, upstream: input.upstream };
      });
    });
  await adoptLegacyIssueLinks(root);
  const items = candidateList(latest, await listTasks(root));
  await verifyScope(root, connection);
  return { items, coverage: latest.coverage ?? null };
}

export async function startDiscoveredIssue(root: string, id: string, key: unknown, options: { vault?: ConnectorVault }) {
  const connection = await requireConnection(root, id);
  const input = (await cachedDiscovery<LinkedInput>(root, connection, "issues"))?.inputs.find((candidate) => issueKey(candidate.upstream) === key);
  if (!input || input.upstream.connectionId !== id || input.upstream.provider !== connection.providerId) throw new Error("Ticket unavailable. Sync the connection to refresh the list.");
  const token = await getConnectorAccessToken(id, { root, ...options });
  if (!token) throw new Error("Reconnect this provider to start work.");
  const state = await readIssueState(input.upstream, token);
  await verifyScope(root, connection);
  if (state.closed) throw new Error("This ticket is closed upstream.");
  const withSourceDetails = (description: string) => state.description ? `${description}\n\n${state.description}` : description;
  const selected = { ...input, title: state.title ?? input.title, description: withSourceDetails(input.description) };
  const { provider, url } = input.upstream;
  if (provider === "clickup") {
    const config = connection.config.clickup;
    if (!state.listId || (state.listId !== config?.listId && !config?.subscribedListIds?.includes(state.listId))) {
      throw new Error("This ticket is outside the subscribed lists.");
    }
    const assignment = await projectAssignmentForList(root, state.listId, id);
    return pickupLinkedIssue(root, { ...selected, ...assignment }, { restartClosed: true });
  }
  return pickupLinkedIssue(root, selected, {
    restartClosed: true,
    // A project repoint must see the new task before it updates task paths.
    create: () => withProjectRegistryLock(root, async () => {
      const project = await resolveIssueProject(root, provider, url);
      await verifyScope(root, connection);
      if (!project) return createTask(root, selected);
      const bindings = (await listConnections(root)).filter(row => row.providerId === provider &&
        row.status === "connected" && row.config.projectIds?.includes(project.id));
      if (bindings.some(binding => binding.id !== id)) {
        throw new Error("This project uses a different account. Check its connection in Settings.");
      }
      const bound = bindIssueToLocalRepo(provider, url, project.repoPath);
      return createTask(root, {
        ...selected, ...bound, description: withSourceDetails(bound.description),
        projectId: project.id, repoPath: project.repoPath
      });
    })
  });
}
