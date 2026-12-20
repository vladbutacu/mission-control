import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export type Binding = {
  server: string; version: string; account: string; enrollment: string; generation: number;
  resource: string; kind: "appointment" | "task"; chat: string; monitor?: string;
  start: string; end: string;
};
export type Entry = {
  id: string; revision: string; start: string; end: string; zone: string; status: "active" | "cancelled";
};
export type Page = {
  account: string; resource: string; items: Entry[]; checkpoint: string; through: string;
  state: "more" | "complete" | "partial"; page: string | null;
};
function shape(properties: Record<string, unknown>) {
  return { type: "object", properties, additionalProperties: false, required: Object.keys(properties) };
}
export function toolSchema(binding: Binding) {
  const str = { type: "string" };
  const page = { type: ["string", "null"] };
  const resource = { type: "string", const: binding.resource };
  const entry = shape({ id: str, revision: str, start: str, end: str, zone: str,
    status: { type: "string", enum: ["active", "cancelled"] } });
  return {
    inputSchema: shape({ resource, start: str, end: str, page, limit: { type: "integer", const: 20 } }),
    outputSchema: shape({ account: { type: "string", const: binding.account }, resource,
      items: { type: "array", items: entry, maxItems: 20 }, checkpoint: str, through: str,
      state: { type: "string", enum: ["more", "complete", "partial"] }, page }),
  };
}
function exact(value: object, names: string) {
  return isDeepStrictEqual(Object.keys(value).sort(), names.split(" "));
}
function alias(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9._-]{1,96}$/.test(value);
}
function instant(value: string) {
  return typeof value === "string" && /^\d{4}-/.test(value) && new Date(value).toISOString() === value;
}
export function bindingDigest(b: Binding) {
  if (!exact(b, "account chat end enrollment generation kind " + (b.monitor === undefined ? "" : "monitor ") +
    "resource server start version") || ![b.server, b.version, b.account, b.enrollment, b.resource, b.chat].every(alias)
    || (b.monitor !== undefined && (!alias(b.monitor) || b.chat === b.monitor))
    || !Number.isSafeInteger(b.generation) || b.generation < 1 || !["appointment", "task"].includes(b.kind)
    || !instant(b.start) || !instant(b.end) || b.start >= b.end || Date.parse(b.end) - Date.parse(b.start) > 31 * 86400000)
    throw Error("invalid binding");
  return createHash("sha256").update(JSON.stringify([1, Object.entries(b).sort(), toolSchema(b)])).digest("hex");
}
export function checked(p: Page, b: Binding) {
  if (!exact(p, "account checkpoint items page resource state through") || p.account !== b.account ||
    p.resource !== b.resource || !alias(p.checkpoint) || !instant(p.through) ||
    !["complete", "partial", "more"].includes(p.state) || (p.state === "more" ? !alias(p.page) : p.page !== null)
    || !Array.isArray(p.items) || p.items.length > 20) throw Error("invalid page");
  for (const item of p.items) {
    if (!exact(item, "end id revision start status zone") || !alias(item.id) || !alias(item.revision) ||
      !instant(item.start) || !instant(item.end) || item.start >= item.end || item.start >= b.end ||
      item.end <= b.start || !["active", "cancelled"].includes(item.status) || typeof item.zone !== "string" ||
      !item.zone || !new Intl.DateTimeFormat("en", { timeZone: item.zone }).resolvedOptions().timeZone)
      throw Error("invalid record");
  }
  return p;
}
