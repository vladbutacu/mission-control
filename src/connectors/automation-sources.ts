import { randomUUID } from "node:crypto";
import { readJsonFile, updateJsonFile, withFileLock } from "../core/infra/fs.ts";
import type { ConnectorConnection } from "../core/types.ts";
import type { ConnectorVault } from "./vault/index.ts";
import { requireConnection, verifyScope } from "./discovery-coverage.ts";
import { getConnectorAccessToken } from "./connections.ts";

export interface AutomationSource {
  connectionId: string;
  provider: ConnectorConnection["providerId"];
  account: string;
  source: string;
  authors: string[];
  since: number;
  revision: string;
  paused: boolean;
  listEnrollment?: string;
}

const file = "data/state/issue-automation.json";

function sameAccount(source: AutomationSource, connection: ConnectorConnection) {
  return connection.status === "connected" && source.connectionId === connection.id &&
    (source.provider !== "clickup" || source.listEnrollment === connection.listEnrollments?.[source.source]) &&
    source.provider === connection.providerId && source.account === connection.identity?.subject;
}

export async function automationSources(root: string, connection: ConnectorConnection) {
  const sources = await readJsonFile<AutomationSource[]>(root, file, []);
  return sources.filter(source => sameAccount(source, connection));
}

function sourceEndpoint(connection: ConnectorConnection, source: string) {
  const { github, gitlab, clickup } = connection.config;
  if (connection.providerId === "github" && /^[\w.-]+\/[\w.-]+$/.test(source)) {
    const [owner, repo] = source.split("/");
    if (source.split("/").some(part => /^\.{1,2}$/.test(part)) ||
      github?.owner && github.owner.toLowerCase() !== owner || github?.repo && github.repo.toLowerCase() !== repo) return;
    return "https://api.github.com/repos/" + source;
  }
  if (connection.providerId === "gitlab" && /^[1-9]\d*$/.test(source) &&
    (!gitlab?.projectId || gitlab.projectId === source)) return "https://gitlab.com/api/v4/projects/" + source;
  if (connection.providerId === "clickup" && /^[\w-]+$/.test(source) &&
    (clickup?.listId === source || clickup?.subscribedListIds?.includes(source))) return "https://api.clickup.com/api/v2/list/" + source;
}

export function enrolledFor(row: AutomationSource, connection: ConnectorConnection, source: string) {
  return sameAccount(row, connection) && row.source === source && !!sourceEndpoint(connection, source) && !row.paused;
}

async function enrollmentBoundary(connection: ConnectorConnection, source: string, token: string) {
  const endpoint = sourceEndpoint(connection, source);
  if (!endpoint) throw Error("Select an accessible source for this account.");
  const response = await fetch(endpoint, { headers: { Authorization: connection.providerId === "clickup" ? token : "Bearer " + token },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000) });
  const since = Date.parse(response.headers.get("date") ?? "");
  if (!response.ok || !Number.isFinite(since)) throw Error("Could not verify the provider time. Retry enrollment.");
  const identity = await response.json() as { full_name?: string; id?: string | number };
  const actual = connection.providerId === "github" ? identity.full_name?.toLowerCase() : String(identity.id);
  if (actual !== source) throw Error("The selected source changed.");
  return since;
}

export async function configureAutomation(root: string, id: string,
  input: { source: string; enabled: boolean; authors: string[]; revision?: string | null; paused?: boolean }, options: { vault?: ConnectorVault }) {
  const connection = await requireConnection(root, id);
  const owner = connection.identity?.subject;
  if (!owner || connection.lastError) throw Error("Verify the connected account before enabling automation.");
  if (!input || typeof input.source !== "string" || !input.source.trim() || typeof input.enabled !== "boolean" ||
    !Array.isArray(input.authors) || input.authors.length > 100 ||
    input.authors.some(author => typeof author !== "string" || !/^[1-9]\d*$/.test(author)) ||
    input.paused !== undefined && typeof input.paused !== "boolean") throw Error("Choose a source and valid numeric author IDs.");
  const source = input.source.trim().toLowerCase();
  const matches = (entry: AutomationSource) => sameAccount(entry, connection) && entry.source === source;
  const previous = (await automationSources(root, connection)).find(matches);
  if (input.revision !== undefined && input.revision !== (previous?.revision ?? null)) {
    throw Error("Enrollment changed. Refresh and retry.");
  }
  let since = previous?.since;
  if (input.enabled && !sourceEndpoint(connection, source)) throw Error("Check this source and account in Connectors.");
  if (input.enabled && since === undefined) {
    const token = await getConnectorAccessToken(id, { root, ...options });
    if (!token) throw Error("Reconnect this account.");
    since = await enrollmentBoundary(connection, source, token);
  }
  return withFileLock(root, "data/state/issue-pickup", async () => {
    await verifyScope(root, connection);
    const saved = await updateJsonFile<AutomationSource[]>(root, file, [], rows => {
      if (rows.find(matches)?.revision !== previous?.revision) throw Error("Enrollment changed. Refresh and retry.");
      const next = rows.filter(row => row.connectionId !== id || row.source !== source);
      const listEnrollment = connection.listEnrollments?.[source];
      if (input.enabled && since !== undefined) next.push({
        ...(listEnrollment && { listEnrollment }), connectionId: id, provider: connection.providerId, source, account: owner, since,
        authors: [...new Set([owner,...input.authors])], revision: randomUUID(), paused: input.paused ?? previous?.paused ?? false
      });
      return next;
    });
    return saved.filter(row => sameAccount(row, connection));
  });
}
