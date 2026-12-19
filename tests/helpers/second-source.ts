import { PassThrough } from "node:stream";
import { isDeepStrictEqual } from "node:util";

export type Snapshot = {
  phase: "initial" | "moved" | "cancelled" | "missing";
  misreport?: boolean;
  lookupOnly?: boolean;
  pending?: () => Promise<void>;
};

function object<T extends Record<string, unknown>>(properties: T) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const operations = [
  ["find_slots", "bookings"], ["snapshot_slots", "bookings"],
  ["find_tasks", "work"], ["snapshot_tasks", "work"],
] as const;

function catalog(snapshot: Snapshot) {
  const text = { type: "string" };
  const page = { type: ["string", "null"] };
  const record = object({ id: text, revision: text, start: text, end: text, zone: text,
    status: { ...text, enum: ["active", "cancelled"] } });
  return operations.filter(([name]) => !snapshot.lookupOnly || name.startsWith("find_")).map(([name, key]) => {
    const resource = { ...text, const: key };
    return { name,
      inputSchema: object({ resource, start: text, end: text, page, limit: { type: "integer", const: 20 } }),
      outputSchema: object({ account: { ...text, const: "example" }, resource,
        items: { type: "array", items: record, maxItems: 20 }, checkpoint: text, through: text,
        state: { ...text, enum: ["more", "complete", "partial"] }, page }),
    };
  });
}

function pageFor(snapshot: Snapshot, resource: string, last: boolean) {
  const { phase } = snapshot;
  const revision = { initial: 1, missing: 2, moved: 3, cancelled: 4 }[phase];
  const prefix = resource === "work" ? "task" : "slot";
  const record = { zone: "Europe/Amsterdam", status: "active", revision: "v1" };
  const early = { ...record, id: prefix + "-23", start: "2026-04-07T08:30:00.000Z", end: "2026-04-07T09:00:00.000Z" };
  const later = { ...record, id: prefix + "-47", revision: phase === "cancelled" ? "v3" : phase === "moved" ? "v2" : "v1",
    status: phase === "cancelled" ? "cancelled" : "active",
    start: revision >= 3 ? "2026-04-07T09:20:00.000Z" : "2026-04-07T09:00:00.000Z",
    end: revision >= 3 ? "2026-04-07T09:50:00.000Z" : "2026-04-07T09:30:00.000Z" };
  return { account: "example", resource, checkpoint: resource + revision, through: `2026-04-07T07:0${revision}:00.000Z`,
    items: !last ? [early] : phase === "missing" ? [] : [later],
    state: !last ? "more" : phase === "missing" && !snapshot.misreport ? "partial" : "complete",
    page: last ? null : "later" };
}

export function studio(snapshot: Snapshot, calls: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const tools = catalog(snapshot);
  let next: string | null = null;
  output.on("data", async chunk => {
    const { method, id, params } = JSON.parse(chunk.toString());
    if (method === "notifications/initialized") return;
    function reply(result: unknown) {
      input.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    }
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "studio", version: "2" } });
    if (method === "tools/list") return reply({ tools });
    const resource = tools.find(tool => tool.name === params.name)?.inputSchema.properties.resource;
    if (method !== "tools/call" || !resource || !isDeepStrictEqual(params.arguments, {
      resource: resource.const, start: "2026-04-07T00:00:00.000Z", end: "2026-04-08T00:00:00.000Z", limit: 20, page: next,
    })) return reply({ isError: true, content: [] });
    calls.push(params.name);
    if (next) await snapshot.pending?.();
    const structuredContent = pageFor(snapshot, resource.const, next !== null);
    next = structuredContent.page;
    reply({ content: [], structuredContent });
  });
  return { input, output, server: "studio", account: "example" };
}
