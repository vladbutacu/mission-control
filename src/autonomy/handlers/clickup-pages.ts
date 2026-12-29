import type { CreateTaskInput, UpstreamIssue } from "../../core/types.ts";
import { requireConnection, scanDiscovery } from "../../connectors/discovery-coverage.ts";
import { enrichIssueDependencies } from "../../connectors/issue-enrichment.ts";
import { issueKey } from "../../connectors/issue-links.ts";
import { clickUpInputs, openClickUpTask } from "../../connectors/providers/clickup.ts";
import { createHash } from "node:crypto";
import { readJsonFile, writeJsonFile } from "../../core/infra/fs.ts";
import { getConnection } from "../../connectors/store.ts";
import { listClickUpTasks, type ClickUpTaskSummary } from "../../connectors/providers/clickup-client.ts";
import type { PageProgress, ResourceCoverage } from "../../connectors/providers/resource-pages.ts";
import type { ClickUpSyncDeps } from "./clickup-enrollments.ts";

interface Cursor {
  tasks: ClickUpTaskSummary[];
  page: number;
  keys: string[];
  previous?: PageProgress;
}

// A partial list cannot establish whether a task also belongs to another project.
export async function scheduledList(root: string, options: ClickUpSyncDeps, finished: Array<() => Promise<void>>) {
  const { connectionId, listId } = options;
  const owner = await getConnection(root, connectionId);
  const scope = [connectionId, owner?.identity, listId, owner?.listEnrollments?.[listId]];
  const id = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const file = "data/state/clickup-pages/" + id + ".json";
  const cursor = await readJsonFile<Cursor | null>(root, file, null);
  let progress: PageProgress | undefined;
  let coverage: ResourceCoverage | undefined;
  let keys: string[] = [];
  const tasks = await listClickUpTasks({ ...options, scan: {
    startPage: cursor?.page ?? 1, previousKeys: cursor?.keys ?? [],
    ...(cursor?.previous && { previousPage: cursor.previous }),
    onResourceKeys: value => { keys = value; }, onPageProgress: value => { progress = value; },
    onCoverage: value => { coverage = value; }
  }, scheduled: true });
  await options.assertCurrent();
  const combined = [...(cursor?.tasks ?? []), ...tasks];
  if (!coverage?.complete) {
    const next = coverage?.nextPage;
    await writeJsonFile(root, file, next && coverage && !coverage.restart && coverage.reason !== "repeated" ?
      { tasks: combined, page: next, previous: progress, keys } : null);
    return null;
  }
  // Retain the prefix until all lists finish. Recheck the final slice on each intervening poll.
  if (cursor) finished.push(async () => { await writeJsonFile(root, file, null); });
  return combined;
}

export async function publishScheduledLists(root: string, batches: { options: ClickUpSyncDeps; tasks: ClickUpTaskSummary[] }[]) {
  const first = batches[0]?.options;
  if (!first) return;
  const { connectionId, token, fetchImpl, assertCurrent } = first;
  const owner = await requireConnection(root, connectionId);
  await assertCurrent();
  const lists = batches.map(batch => batch.options.listId).sort();
  const pairs = batches.flatMap(({ options, tasks }) => tasks.filter(openClickUpTask)
    .map(issue => ({ resource: options.listId, issue })));
  const summaries = new Map(pairs.map(({ issue }) => [issue.id, issue]));
  await scanDiscovery<CreateTaskInput & { upstream: UpstreamIssue }>(root, owner, "issues", undefined, row => issueKey(row.upstream), async () => {
    const rows = clickUpInputs(lists, pairs).flatMap(input => input.upstream
      ? [{ ...input, upstream: { ...input.upstream, connectionId } }] : []);
    const linked = rows.filter(row => summaries.get(row.upstream.id)?.dependencies?.length);
    const enriched = await enrichIssueDependencies(linked, [], token, false, lists, fetchImpl);
    const dependencies = new Map(enriched.map(row => [row.upstream.id, row]));
    await assertCurrent();
    return rows.map(row => {
      const summary = summaries.get(row.upstream.id);
      if (Array.isArray(summary?.dependencies) && !summary.dependencies.length && summary.list?.id === row.upstream.listId) {
        row.upstream.dependencies = { complete: true, blockers: [], blocking: [] };
      }
      return dependencies.get(row.upstream.id) ?? row;
    });
  });
}
