import { identityFor } from "../../src/connectors/enrollment.ts";
import { listConnections, saveConnection } from "../../src/connectors/store.ts";
import { updateJsonFile } from "../../src/core/infra/fs.ts";
import { runClickUpTicketSync as sync } from "../../src/autonomy/handlers/clickup-ticket-sync.ts";
import type { AutomationSource } from "../../src/connectors/automation-sources.ts";
import type { ClickUpSyncOptions } from "../../src/autonomy/handlers/clickup-enrollments.ts";

// Fixture provider responses include the author and creation evidence required for automatic planning.
export async function runEnrolledClickUpSync(root: string, options: ClickUpSyncOptions = {}) {
  const connections = (await listConnections(root)).filter(row => row.providerId === "clickup" && row.status === "connected");
  const sources: AutomationSource[] = [];
  for (const [index, connection] of connections.entries()) {
    const subject = String(100 + index);
    const verified = connection.identity ? connection
      : await saveConnection(root, { ...connection, identity: identityFor("clickup", subject, 1) });
    const config = connection.config.clickup;
    for (const source of new Set([...(config?.subscribedListIds ?? []), ...(config?.listId ? [config.listId] : [])])) {
      sources.push({ connectionId: connection.id, provider: "clickup", account: connection.identity?.subject ?? subject,
        source, authors: ["42"], since: 0, revision: "fixture", paused: false,
        ...(verified.listEnrollments?.[source] && { listEnrollment: verified.listEnrollments[source] }) });
    }
  }
  await updateJsonFile<AutomationSource[]>(root, "data/state/issue-automation.json", [], () => sources);
  const fetchImpl = options.fetchImpl ?? fetch;
  const tasks = new Map<string, Record<string, unknown>>();
  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const response = await fetchImpl(input, init);
    if (!response.ok || init?.method && init.method !== "GET") return response;
    const list = /\/list\/([^/]+)\/task$/.exec(url.pathname)?.[1];
    const task = /\/task\/([^/]+)$/.exec(url.pathname)?.[1];
    const comment = /\/task\/[^/]+\/comment$/.test(url.pathname);
    if (!list && !task && !comment) return response;
    let data: Record<string, unknown>;
    try { data = await response.clone().json() as Record<string, unknown>; } catch { return response; }
    const token = new Headers(init?.headers).get("Authorization") ?? "";
    if (list && Array.isArray(data["tasks"])) {
      for (const row of data["tasks"] as Array<Record<string, unknown>>) {
        tasks.set(token + ":" + String(row["id"]), { ...row, list: row["list"] ?? { id: list } });
      }
      return response;
    }
    if (task) {
      const row = tasks.get(token + ":" + task);
      if (!row) return response;
      return Response.json({ ...row, ...data, id: task, creator: { id: 42 }, date_created: "1", date_updated: "1" });
    }
    if (comment && data["comments"] === undefined) return Response.json({ comments: [] });
    if (comment && Array.isArray(data["comments"])) {
      return Response.json({ ...data, comments: (data["comments"] as Array<Record<string, unknown>>)
        .map(row => ({ user: { id: 42 }, ...row })) });
    }
    return response;
  };
  return sync(root, { ...options, fetchImpl: wrapped });
}
