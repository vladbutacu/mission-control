import { clickUpTaskKey, readClickUpTaskPage, type ClickUpTaskSummary } from "./clickup-client.ts";
import { scanIssuePages } from "./issue-pages.ts";
import { listResourcePages, type ResourcePageOptions } from "./resource-pages.ts";
import type { ConnectorResourceOption, CreateTaskInput } from "../../core/types.ts";

type FetchLike = typeof fetch;

interface ClickUpTeam {
  id: string;
  name: string;
}

interface ClickUpList {
  id: string;
  name: string;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: token };
}

export async function fetchClickUpAccount(
  token: string,
  fetchImpl: FetchLike = fetch
): Promise<{ id: unknown; accountLabel: string; teams: ClickUpTeam[] }> {
  const response = await fetchImpl("https://api.clickup.com/api/v2/team", {
    headers: authHeaders(token)
  });
  if (!response.ok) {
    throw new Error(`ClickUp account lookup failed with status ${response.status}`);
  }
  const data = (await response.json()) as { teams?: ClickUpTeam[] };
  const profile = await fetchImpl("https://api.clickup.com/api/v2/user", { headers: authHeaders(token) });
  if (!profile.ok) throw new Error(`ClickUp user lookup failed with status ${profile.status}`);
  const { user } = await profile.json() as { user?: { id?: unknown } };
  const firstTeam = data.teams?.[0];
  return { id: user?.id, accountLabel: firstTeam?.name ?? "ClickUp workspace", teams: data.teams ?? [] };
}

export async function fetchClickUpResources(
  token: string,
  teamId?: string,
  fetchImpl: FetchLike = fetch
): Promise<ConnectorResourceOption[]> {
  const teamsResponse = await fetchImpl("https://api.clickup.com/api/v2/team", {
    headers: authHeaders(token)
  });
  if (!teamsResponse.ok) {
    throw new Error(`ClickUp team lookup failed with status ${teamsResponse.status}`);
  }
  const teamsData = (await teamsResponse.json()) as { teams?: ClickUpTeam[] };
  const teams = teamsData.teams ?? [];
  const selectedTeam = teamId ? teams.find((team) => team.id === teamId) : teams[0];
  if (!selectedTeam) {
    return [];
  }

  const spacesResponse = await fetchImpl(`https://api.clickup.com/api/v2/team/${selectedTeam.id}/space?archived=false`, {
    headers: authHeaders(token)
  });
  if (!spacesResponse.ok) {
    throw new Error(`ClickUp space lookup failed with status ${spacesResponse.status}`);
  }
  const spacesData = (await spacesResponse.json()) as { spaces?: Array<{ id: string; name: string }> };
  const resources: ConnectorResourceOption[] = [];
  for (const space of spacesData.spaces ?? []) {
    const foldersResponse = await fetchImpl(
      `https://api.clickup.com/api/v2/space/${space.id}/folder?archived=false`,
      { headers: authHeaders(token) }
    );
    if (!foldersResponse.ok) {
      continue;
    }
    const foldersData = (await foldersResponse.json()) as { folders?: Array<{ id: string; name: string }> };
    for (const folder of foldersData.folders ?? []) {
      const listsResponse = await fetchImpl(
        `https://api.clickup.com/api/v2/folder/${folder.id}/list?archived=false`,
        { headers: authHeaders(token) }
      );
      if (!listsResponse.ok) {
        continue;
      }
      const listsData = (await listsResponse.json()) as { lists?: ClickUpList[] };
      for (const list of listsData.lists ?? []) {
        resources.push({
          id: list.id,
          label: `${selectedTeam.name} / ${space.name} / ${folder.name} / ${list.name}`,
          meta: {
            teamId: selectedTeam.id,
            listId: list.id
          }
        });
      }
    }

    const folderlessResponse = await fetchImpl(
      `https://api.clickup.com/api/v2/space/${space.id}/list?archived=false`,
      { headers: authHeaders(token) }
    );
    if (folderlessResponse.ok) {
      const folderlessData = (await folderlessResponse.json()) as { lists?: ClickUpList[] };
      for (const list of folderlessData.lists ?? []) {
        resources.push({
          id: list.id,
          label: `${selectedTeam.name} / ${space.name} / ${list.name}`,
          meta: {
            teamId: selectedTeam.id,
            listId: list.id
          }
        });
      }
    }
  }
  return resources;
}

export async function importClickUpTasks(options: ResourcePageOptions & {
  listId?: string;
  listIds?: string[];
  token?: string;
  fetchImpl?: FetchLike;
}): Promise<CreateTaskInput[]> {
  const lists = [...new Set([...(options.listIds ?? []), ...(options.listId ? [options.listId] : [])])].sort();
  if (!options.token) throw new Error("ClickUp token is required.");
  const pairs = await scanIssuePages<string, ClickUpTaskSummary>(options, {
    resources: scan => listResourcePages(scan, async page => {
      const start = (page - 1) * 100;
      const pages = Math.ceil(lists.length / 100);
      return Response.json(lists.slice(start, start + 100), { headers: { "x-total-pages": String(Math.max(1, pages)),
        ...(page < pages && { "x-next-page": String(page + 1) }) } });
    }, list => [list]),
    resourceKey: list => list,
    selected: () => true,
    request: (listId, page, signal) => readClickUpTaskPage({
      token: options.token!, listId, page, signal, ...(options.fetchImpl && { fetchImpl: options.fetchImpl })
    }),
    issueKey: task => clickUpTaskKey(task)[0]!,
    include: openClickUpTask
  });
  return clickUpInputs(lists, pairs);
}

export function openClickUpTask(task: ClickUpTaskSummary) {
  return !(typeof task.status === "object" && task.status && "type" in task.status && task.status.type === "closed");
}

export function clickUpInputs(lists: string[], pairs: Array<{ resource: string; issue: ClickUpTaskSummary }>) {
  const inputs = new Map<string, CreateTaskInput>();
  for (const { resource: listId, issue: task } of pairs) {
    const existing = inputs.get(task.id);
    if (existing?.upstream) {
      existing.upstream.listIds = [...new Set([...(existing.upstream.listIds ?? []), listId])];
      continue;
    }
    const url = task.url || `https://app.clickup.com/t/${encodeURIComponent(task.id)}`;
    inputs.set(task.id, {
      title: `ClickUp ${task.id}: ${task.name}`,
      description: `Imported from ClickUp task ${task.id}`,
      source: "clickup",
      upstream: { provider: "clickup", id: task.id, url, listId: task.list?.id && lists.includes(task.list.id) ? task.list.id : listId, listIds: [listId],
        description: task.markdown_description ?? task.text_content ?? task.description ?? "",
        labels: (task.tags ?? []).map(tag => tag.name),
        ...(task.priority?.priority ? { priority: task.priority.priority } : {}),
        ...(task.date_updated && Math.abs(Number(task.date_updated)) <= 8640000000000000 && { updatedAt: new Date(Number(task.date_updated)).toISOString() }) },
      links: [{ label: task.id, url }]
    });
  }
  return [...inputs.values()];
}
