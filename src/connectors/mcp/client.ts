import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { bindingDigest, checked, toolSchema, type Binding, type Entry } from "./contract.ts";

type Connection = { input: Readable; output: Writable; server: string; account: string };
type Intent = "chat" | "monitor";
export type Batch = {
  state: "complete" | "partial"; scope: string; kind: Binding["kind"]; intent: Intent;
  items: Entry[]; checkpoint: string; through: string;
} | { state: "blocked"; reason: "denied" | "unsupported" | "invalid" | "retry" | "identity" | "schema" };

async function* frames(input: Readable) {
  let buffer = Buffer.alloc(0);
  let remaining = 128 * 1024;
  for await (const chunk of input) {
    remaining -= Buffer.byteLength(chunk);
    if (remaining < 0) throw Error("session limit");
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    let pos;
    while ((pos = buffer.indexOf(10)) !== -1) {
      if (pos > 32768) throw Error("frame limit");
      yield JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer.subarray(0, pos)));
      buffer = buffer.subarray(pos + 1);
    }
    if (buffer.length > 32768) throw Error("frame limit");
  }
  throw Error("incomplete exchange");
}

const protocolVersion = "2025-06-18";
export async function lookup(connection: Connection, binding: Binding, intent: Intent,
  currentGrant: () => string | null, signal: AbortSignal): Promise<Batch> {
  const { input, output } = connection;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const close = () => { input.destroy(); output.destroy(); };
  deadline.addEventListener("abort", close, { once: true });
  output.once("error", close);
  let reason: Extract<Batch, { state: "blocked" }>["reason"] = "invalid";
  try {
    const b = structuredClone(binding);
    const scope = bindingDigest(b);
    const name = intent === "chat" ? b.chat : intent === "monitor" ? b.monitor : undefined;
    if (!name) return { state: "blocked", reason: "unsupported" };
    if (connection.server !== b.server || connection.account !== b.account)
      return { state: "blocked", reason: "identity" };
    function guard() {
      deadline.throwIfAborted();
      if (currentGrant() !== scope) {
        reason = "denied";
        throw Error("denied");
      }
    }
    const reader = frames(input);
    let id = 0;
    async function request(method: string, params: object) {
      guard();
      output.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const { value } = await reader.next();
      guard();
      if (value.jsonrpc !== "2.0" || value.id !== id || !value.result || Object.keys(value).length !== 3)
        throw Error("invalid response");
      return value.result;
    }
    const hello = await request("initialize", { protocolVersion, capabilities: {},
      clientInfo: { name: "read-client", version: "1" } });
    if (hello.protocolVersion !== protocolVersion || !hello.capabilities.tools ||
      typeof hello.capabilities.tools !== "object" || Array.isArray(hello.capabilities.tools))
      return { state: "blocked", reason: "unsupported" };
    if (hello.serverInfo.name !== b.server || hello.serverInfo.version !== b.version)
      return { state: "blocked", reason: "identity" };
    output.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const catalog = await request("tools/list", {});
    if (catalog.nextCursor !== undefined || !Array.isArray(catalog.tools))
      return { state: "blocked", reason: "unsupported" };
    const matches = catalog.tools.filter((tool: { name: string }) => tool.name === name);
    if (matches.length !== 1) return { state: "blocked", reason: "unsupported" };
    const { inputSchema, outputSchema } = matches[0];
    if (!isDeepStrictEqual({ inputSchema, outputSchema }, toolSchema(b)))
      return { state: "blocked", reason: "schema" };

    const items: Entry[] = [];
    const seen = new Set<string>();
    let page: string | null = null;
    let snapshot: string | undefined;
    for (let n = 0; n < 8; n++) {
      const result = await request("tools/call", { name,
        arguments: { resource: b.resource, start: b.start, end: b.end, limit: 20, page } });
      if ((result.isError !== undefined && result.isError !== false) || !isDeepStrictEqual(result.content, []))
        throw Error("invalid content");
      const batch = checked(result.structuredContent, b);
      const { checkpoint, through, state } = batch;
      const key = JSON.stringify([checkpoint, through]);
      if (snapshot && snapshot !== key) throw Error("snapshot changed");
      snapshot = key;
      for (const item of batch.items) {
        if (items.some(other => other.id === item.id)) throw Error("duplicate");
        items.push(item);
      }
      guard();
      if (state !== "more") return { state, scope, kind: b.kind, intent, items, checkpoint, through };
      page = batch.page;
      if (!page || seen.has(page)) throw Error("invalid continuation");
      seen.add(page);
    }
  } catch {
    if (deadline.aborted) reason = "retry";
  } finally {
    deadline.removeEventListener("abort", close);
    close();
  }
  return { state: "blocked", reason };
}
