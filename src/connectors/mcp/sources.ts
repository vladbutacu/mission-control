import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { McpInput, McpSource } from "../../shared/assistant-mcp.ts";
import { withFileLock, writeJsonFile } from "../../core/infra/fs.ts";
import { getConnectorVault, type ConnectorVault } from "../vault/index.ts";
import { lookup, type Batch } from "./client.ts";
import { bindingDigest, toolSchema, type Binding } from "./contract.ts";
import { endpointUrl, openHttp, type Open, type Rpc } from "./http.ts";

type Stored = { source: McpSource; binding: Binding; destinationId: string };
type Pending = { expires: number; entry: Stored; credential?: string };
type Options = { vault?: ConnectorVault; open?: Open; destination?: () => Promise<string>; destinationLabel?: () => Promise<string>; validateEndpoint?: (value: string) => URL };
const protocol = "2025-06-18";
const alias = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9._-]{1,96}$/.test(value);

function validate(value: McpInput, checkEndpoint = endpointUrl): McpInput {
  if (!value || typeof value !== "object" || Object.keys(value).some(key =>
    !["endpoint", "credential", "account", "resource", "kind", "start", "end"].includes(key)) ||
    !alias(value.account) || !alias(value.resource) || !["task", "appointment"].includes(value.kind) ||
    value.credential !== undefined && (typeof value.credential !== "string" || !/^[\x21-\x7e]{0,2048}$/.test(value.credential)))
    throw Error("Invalid source");
  checkEndpoint(value.endpoint);
  bindingDigest({ server: "validation", version: "1", account: value.account, resource: value.resource,
    kind: value.kind, chat: "read", enrollment: "validation", generation: 1, start: value.start, end: value.end });
  return { ...value };
}

async function catalog(rpc: Rpc, input: McpInput) {
  const hello = await rpc.request("initialize", { protocolVersion: protocol, capabilities: {},
    clientInfo: { name: "read-client", version: "1" } }) as {
      protocolVersion: string; capabilities: { tools?: object }; serverInfo: { name: string; version: string };
    };
  if (hello?.protocolVersion !== protocol || !hello.capabilities?.tools ||
      !alias(hello.serverInfo?.name) || !alias(hello.serverInfo?.version)) throw Error("Unsupported server");
  await rpc.request("notifications/initialized", {});
  const list = await rpc.request("tools/list", {}) as { tools: { name: string; inputSchema: unknown; outputSchema: unknown }[]; nextCursor?: unknown };
  if (!Array.isArray(list?.tools) || list.tools.length > 100 || list.nextCursor !== undefined) throw Error("Unsupported catalog");
  const schema = toolSchema({ account: input.account, resource: input.resource } as Binding);
  const names = new Set<string>();
  const tools = list.tools.map(tool => {
    if (!alias(tool?.name) || names.has(tool.name)) throw Error("Invalid catalog");
    names.add(tool.name);
    return { name: tool.name, supported: isDeepStrictEqual(
      { inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }, schema) };
  });
  return { server: hello.serverInfo.name, version: hello.serverInfo.version, tools };
}

// Adapt the bounded JSON-RPC client to streamable HTTP without granting it transport authority.
async function readBinding(open: Open, endpoint: string, credential: string | undefined, binding: Binding,
  grant: () => string | null, signal: AbortSignal): Promise<Batch> {
  const rpc = await open(endpoint, credential);
  const input = new PassThrough();
  let buffer = "";
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      const send = async () => {
        for (const line of lines) {
          const message = JSON.parse(line) as { id?: number; method: string; params: object };
          const result = await rpc.request(message.method, message.params, signal);
          if (message.id !== undefined) input.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
        }
      };
      void send().then(() => done(), error => { input.destroy(error as Error); done(error as Error); });
    },
  });
  // Streams may be destroyed after the caller has already returned.
  input.on("error", () => {});
  output.on("error", () => {});
  try {
    return await lookup({ input, output, server: binding.server, account: binding.account }, binding, "chat", grant, signal);
  } finally { rpc.close(); }
}

export function createMcpSources(root: string, options: Options = {}) {
  const vault = options.vault ?? getConnectorVault(root);
  const open = options.open ?? openHttp;
  const destination = options.destination ?? (async () => "Sam");
  const destinationLabel = options.destinationLabel ?? destination;
  const checkEndpoint = options.validateEndpoint ?? endpointUrl;
  const file = path.join(root, "data", "state", "assistant-mcp.json");
  const pending = new Map<string, Pending>();
  async function entries(): Promise<Stored[]> {
    try {
      const data: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(data)) throw Error("Invalid source store");
      return data as Stored[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  async function discover(value: McpInput) {
    const input = validate(value, checkEndpoint);
    const rpc = await open(input.endpoint, input.credential);
    try {
      const { server, version, tools } = await catalog(rpc, input);
      return { identity: server + " " + version, tools };
    } finally { rpc.close(); }
  }
  async function probe(value: McpInput, tool: string) {
    const input = validate(value, checkEndpoint);
    if (!alias(tool)) throw Error("Invalid tool");
    const rpc = await open(input.endpoint, input.credential);
    let info: Awaited<ReturnType<typeof catalog>>;
    try { info = await catalog(rpc, input); } finally { rpc.close(); }
    if (!info.tools.some(t => t.name === tool && t.supported)) throw Error("Unsupported read");
    const id = randomUUID();
    const binding: Binding = { server: info.server, version: info.version, account: input.account,
      resource: input.resource, kind: input.kind, chat: tool, enrollment: id, generation: 1,
      start: input.start, end: input.end };
    const digest = bindingDigest(binding);
    const result = await readBinding(open, input.endpoint, input.credential, binding, () => digest, AbortSignal.timeout(15000));
    if (result.state === "blocked") throw Error("Read could not be verified");
    const destinationId = await destination();
    const source: McpSource = { id, endpoint: input.endpoint, identity: info.server + " " + info.version,
      account: input.account, resource: input.resource, kind: input.kind, tool, destination: await destinationLabel(),
      authenticated: !!input.credential, testedAt: new Date().toISOString(), state: "active" };
    for (const [key, item] of pending) if (item.expires < Date.now()) pending.delete(key);
    if (pending.size >= 32) throw Error("Too many pending reviews");
    const review = randomUUID();
    pending.set(review, { expires: Date.now() + 300000, entry: { source, binding, destinationId },
      ...(input.credential && { credential: input.credential }) });
    return { review, identity: source.identity, tool, destination: source.destination, sample: result.items.slice(0, 5),
      partial: result.state === "partial" || result.items.length > 5 };
  }
  async function enable(review: string) {
    const item = pending.get(review);
    pending.delete(review);
    if (!item || item.expires < Date.now()) throw Error("Review expired");
    const { entry, credential } = item;
    if (entry.destinationId !== await destination()) throw Error("Destination changed");
    return withFileLock(root, file, async () => {
      const all = await entries();
      if (credential) await vault.set(entry.source.id, { accessToken: credential });
      try { await writeJsonFile(root, file, [...all, entry]); }
      catch (error) { if (credential) await vault.delete(entry.source.id); throw error; }
      return entry.source;
    });
  }
  async function remove(id: string) {
    await withFileLock(root, file, async () => {
      const all = await entries();
      if (!all.some(e => e.source.id === id)) throw Error("Unknown source");
      await vault.delete(id);
      await writeJsonFile(root, file, all.filter(e => e.source.id !== id));
    });
  }
  async function read(id: string, signal: AbortSignal, target?: string): Promise<Batch> {
    const row = (await entries()).find(e => e.source.id === id);
    if (!row || row.source.state !== "active" || row.destinationId !== (target ?? await destination())) return { state: "blocked", reason: "denied" };
    const digest = bindingDigest(row.binding);
    const credential = await vault.get(id);
    if (row.source.authenticated && !credential) return { state: "blocked", reason: "denied" };
    function grant() {
      try {
        const all = JSON.parse(readFileSync(file, "utf8")) as Stored[];
        const current = all.find(e => e.source.id === id);
        return current?.source.state === "active" && bindingDigest(current.binding) === digest &&
          current.source.endpoint === row!.source.endpoint ? digest : null;
      } catch { return null; }
    }
    const result = await readBinding(open, row.source.endpoint, credential?.accessToken, row.binding, grant, signal);
    if (!grant() || row.source.authenticated && (await vault.get(id))?.accessToken !== credential?.accessToken)
      return { state: "blocked", reason: "denied" };
    if (result.state === "blocked" && ["identity", "schema", "unsupported"].includes(result.reason)) {
      await withFileLock(root, file, async () => {
        const all = await entries();
        const match = all.find(e => e.source.id === id);
        if (match) { match.source.state = "review"; await writeJsonFile(root, file, all); }
      });
    }
    return result;
  }
  async function list(target?: string) {
    const selected = target ?? await destination().catch(() => "");
    const snapshot = await entries();
    const credentials = await Promise.all(snapshot.map(async entry =>
      entry.source.authenticated && !!(await vault.get(entry.source.id))?.accessToken));
    const needsReview = snapshot.some((entry, index) => entry.source.state === "active" &&
      (entry.destinationId !== selected || entry.source.authenticated && !credentials[index]));
    const all = needsReview ? await withFileLock(root, file, async () => {
      const current = await entries();
      for (const entry of current) {
        const credential = entry.source.authenticated && !!(await vault.get(entry.source.id))?.accessToken;
        if (entry.source.state === "active" && (entry.destinationId !== selected || entry.source.authenticated && !credential))
          entry.source.state = "review";
      }
      await writeJsonFile(root, file, current);
      return current;
    }) : snapshot;
    return Promise.all(all.map(async ({ source }) => ({ ...source,
      authenticated: source.authenticated && !!(await vault.get(source.id))?.accessToken })));
  }
  return { discover, probe, enable, remove, read, list };
}
export type McpSources = ReturnType<typeof createMcpSources>;
