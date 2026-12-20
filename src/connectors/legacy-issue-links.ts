import { isDeepStrictEqual } from "node:util";
import { resolveIssueConnection } from "./store.ts";
import { listClickUpSyncStates, type ClickUpSyncedTask } from "./providers/clickup-sync-state.ts";
import { listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { ConnectorProviderId, HarnessTask, UpstreamIssue } from "../core/types.ts";
import { parseGitIssueUrl } from "./repo-bind.ts";

export function legacyLink(task: HarnessTask): UpstreamIssue | undefined {
  if (task.links.length !== 1) return;
  const url = task.links[0]?.url;
  if (!url) return;
  if (task.source === "clickup") {
    const id = /^https:\/\/app\.clickup\.com\/t\/([\w-]+)\/?$/.exec(url)?.[1];
    if (id && task.description === `Imported from ClickUp task ${id}`) return { provider: "clickup", id, url };
    return;
  }
  const provider = task.source;
  if (provider !== "github" && provider !== "gitlab") return;
  const name = provider === "github" ? "GitHub" : "GitLab";
  if (task.description.split("\n", 1)[0] !== `Imported from ${name} issue ${url}`) return;
  const match = parseGitIssueUrl(provider, url);
  if (match) return { provider, project: match.slug, id: match.id, url };
}

export async function adoptLegacyIssueLinks(root: string): Promise<void> {
  type Trigger = ClickUpSyncedTask & { connectionId?: string };
  const triggers = new Map<string, Trigger | null>();
  for (const { state, connectionId } of await listClickUpSyncStates(root)) {
    for (const record of Object.values(state.tasks)) {
      const match = connectionId ? { ...record, connectionId } : record;
      triggers.set(record.harnessTaskId, triggers.has(record.harnessTaskId) ? null : match);
    }
  }
  const owners = new Map<ConnectorProviderId, string | undefined>();
  const links = new Map<string, { task: HarnessTask; ref: UpstreamIssue } | null>();
  for (const task of await listTasks(root)) {
    const trigger = triggers.get(task.id);
    const source = task.upstream ?? (trigger && task.source === "clickup" ? {
      provider: "clickup" as const, id: trigger.clickUpTaskId,
      url: trigger.taskUrl ?? `https://app.clickup.com/t/${encodeURIComponent(trigger.clickUpTaskId)}`
    } : legacyLink(task));
    if (!source) continue;
    if (!task.upstream?.connectionId && !owners.has(source.provider)) {
      owners.set(source.provider, (await resolveIssueConnection(root, source.provider))?.id);
    }
    const tracked = source.provider === "clickup" && trigger?.clickUpTaskId === source.id ? trigger.connectionId : undefined;
    const connectionId = task.upstream?.connectionId ?? tracked ?? owners.get(source.provider);
    const ref = connectionId ? { ...source, connectionId } : source;
    const target = ref.provider === "clickup" ? ref.id : ref.url.replace(/\/$/, "").toLowerCase();
    const key = JSON.stringify([connectionId, ref.provider, target]);
    links.set(key, links.has(key) ? null : { task, ref });
  }
  for (const entry of links.values()) {
    if (!entry || entry.task.upstream?.connectionId || (!entry.task.upstream && entry.task.resolution) ||
        isDeepStrictEqual(entry.task.upstream, entry.ref)) continue;
    await updateTask(root, entry.task.id, current => {
      if (!isDeepStrictEqual(current.upstream, entry.task.upstream) || current.source !== entry.task.source) return current;
      if (!current.upstream && (current.resolution ||
          (!triggers.get(current.id) && legacyLink(current)?.url !== entry.ref.url))) return current;
      return { ...current, upstream: entry.ref };
    });
  }
}
