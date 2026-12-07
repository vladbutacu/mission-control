import { createHash } from "node:crypto";
import { readJsonFile, updateJsonFile, withFileLock } from "../core/infra/fs.ts";
import { withProjectRegistryLock } from "../core/projects/registry.ts";
import { createTask, listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { ConnectorConnection, CreateTaskInput, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { getConnectorAccessToken, importConnectorTasks } from "./connections.ts";
import { readIssueState } from "./issue-closure-provider.ts";
import { adoptLegacyIssueLinks, legacyLink } from "./legacy-issue-links.ts";
import { resolveIssueProject } from "./project-issue-binding.ts";
import { projectAssignmentForList } from "./providers/clickup-sync-state.ts";
import { bindIssueToLocalRepo } from "./repo-bind.ts";
import { getConnection } from "./store.ts";
import type { ConnectorVault } from "./vault/index.ts";

type LinkedInput = CreateTaskInput & { upstream: UpstreamIssue };

function issueKey(issue: UpstreamIssue): string {
  const project = issue.provider === "github" ? issue.project?.toLowerCase() : issue.project;
  return JSON.stringify([issue.provider, project, issue.id]);
}

function cachePath(connectionId: string): string {
  const id = createHash("sha256").update(connectionId).digest("hex");
  return `data/state/discovered-issues/${id}.json`;
}

function scopeKey(connection: ConnectorConnection): string {
  const { github, gitlab, clickup } = connection.config;
  return JSON.stringify([connection.providerId, connection.connectedAt, github?.owner, github?.repo, gitlab?.projectId,
    clickup?.teamId, clickup?.listId, clickup?.subscribedListIds, clickup?.listProjectBindings]);
}

async function requireConnection(root: string, id: string): Promise<ConnectorConnection> {
  const connection = await getConnection(root, id);
  if (!connection || connection.status !== "connected") throw new Error("Connection unavailable.");
  return connection;
}

function matches(task: HarnessTask, issue: UpstreamIssue): boolean {
  if (task.source !== issue.provider) return false;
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

interface DiscoveryCache {
  checkedAt: string;
  scope: string;
  inputs: LinkedInput[];
}

async function cachedDiscovery(root: string, connection: ConnectorConnection): Promise<DiscoveryCache | null> {
  const cached = await readJsonFile<DiscoveryCache | null>(root, cachePath(connection.id), null);
  return cached?.scope === scopeKey(connection) ? cached : null;
}

function candidateList({ inputs, checkedAt }: DiscoveryCache, tasks: HarnessTask[]) {
  const keys = new Set(inputs.map(({ upstream }) => issueKey(upstream)));
  const keysByUrl = new Map(inputs.map(({ upstream }) => [upstream.url, issueKey(upstream)]));
  const localIds = new Map<string, string | null>();
  const closedSinceDiscovery = new Set<string>();
  for (const task of tasks) {
    const source = task.upstream ?? legacyLink(task);
    if (!source) continue;
    const key = issueKey(source);
    const match = keys.has(key) ? key : keysByUrl.get(source.url);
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
  const cache = await cachedDiscovery(root, connection);
  return cache ? candidateList(cache, await listTasks(root)) : [];
}

export async function discoverIssues(root: string, id: string, options: { vault?: ConnectorVault }) {
  const connection = await requireConnection(root, id);
  const checkedAt = new Date().toISOString();
  const inputs = await importConnectorTasks(root, id, options);
  await adoptLegacyIssueLinks(root);
  const byKey = new Map<string, LinkedInput>();
  for (const input of inputs) {
    if (!input.upstream) throw new Error("Connector returned a ticket without its source.");
    byKey.set(issueKey(input.upstream), { ...input, upstream: input.upstream });
  }
  const snapshot = { checkedAt, scope: scopeKey(connection), inputs: [...byKey.values()] };
  const latest = await updateJsonFile<DiscoveryCache>(root, cachePath(id), snapshot, current =>
    current.checkedAt > checkedAt ? current : snapshot
  );
  return candidateList(latest, await listTasks(root));
}

export async function startDiscoveredIssue(root: string, id: string, key: unknown, options: { vault?: ConnectorVault }) {
  const connection = await requireConnection(root, id);
  const input = (await cachedDiscovery(root, connection))?.inputs.find((candidate) => issueKey(candidate.upstream) === key);
  if (!input) throw new Error("Ticket unavailable. Sync the connection to refresh the list.");
  const token = await getConnectorAccessToken(id, { root, ...options });
  if (!token) throw new Error("Reconnect this provider to start work.");
  const state = await readIssueState(input.upstream, token);
  if (state.closed) throw new Error("This ticket is closed upstream.");
  const withSourceDetails = (description: string) => state.description ? `${description}\n\n${state.description}` : description;
  const selected = { ...input, title: state.title ?? input.title, description: withSourceDetails(input.description) };
  const { provider, url } = input.upstream;
  if (provider === "clickup") {
    const config = connection.config.clickup;
    if (!state.listId || (state.listId !== config?.listId && !config?.subscribedListIds?.includes(state.listId))) {
      throw new Error("This ticket is outside the subscribed lists.");
    }
    const assignment = await projectAssignmentForList(root, state.listId);
    return pickupLinkedIssue(root, { ...selected, ...assignment }, { restartClosed: true });
  }
  return pickupLinkedIssue(root, selected, {
    restartClosed: true,
    // A project repoint must see the new task before it updates task paths.
    create: () => withProjectRegistryLock(root, async () => {
      const project = await resolveIssueProject(root, provider, url);
      if (!project) return createTask(root, selected);
      const bound = bindIssueToLocalRepo(provider, url, project.repoPath);
      return createTask(root, {
        ...selected, ...bound, description: withSourceDetails(bound.description),
        projectId: project.id, repoPath: project.repoPath
      });
    })
  });
}
