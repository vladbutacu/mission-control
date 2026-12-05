import { getClickUpSyncState, type ClickUpSyncedTask } from "./providers/clickup-sync-state.ts";
import { listTasks, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask, UpstreamIssue } from "../core/types.ts";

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
  const pattern = provider === "github"
    ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/
    : /^https:\/\/gitlab\.com\/([\w.-]+(?:\/[\w.-]+)+)\/-\/issues\/([1-9]\d*)\/?$/;
  const match = pattern.exec(url);
  if (match?.[1] && match[2]) return { provider, project: match[1], id: match[2], url };
}

export async function adoptLegacyIssueLinks(root: string): Promise<void> {
  const state = await getClickUpSyncState(root);
  const triggers = new Map<string, ClickUpSyncedTask | null>();
  for (const record of Object.values(state.tasks)) {
    triggers.set(record.harnessTaskId, triggers.has(record.harnessTaskId) ? null : record);
  }
  const links = new Map<string, { task: HarnessTask; ref: UpstreamIssue } | null>();
  for (const task of await listTasks(root)) {
    const trigger = triggers.get(task.id);
    const ref = task.upstream ?? (trigger && task.source === "clickup" ? {
      provider: "clickup" as const, id: trigger.clickUpTaskId,
      url: trigger.taskUrl ?? `https://app.clickup.com/t/${encodeURIComponent(trigger.clickUpTaskId)}`
    } : legacyLink(task));
    if (!ref) continue;
    const key = ref.provider === "clickup" ? `clickup:${ref.id}` : ref.url.replace(/\/$/, "").toLowerCase();
    links.set(key, links.has(key) ? null : { task, ref });
  }
  for (const entry of links.values()) {
    if (!entry || entry.task.resolution || entry.task.upstream) continue;
    await updateTask(root, entry.task.id, (current) =>
      current.resolution || current.upstream || (!triggers.get(current.id) && legacyLink(current)?.url !== entry.ref.url)
        ? current : { ...current, upstream: entry.ref }
    );
  }
}
