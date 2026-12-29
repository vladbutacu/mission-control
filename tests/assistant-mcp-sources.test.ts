import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { toolSchema, type Binding } from "../src/connectors/mcp/contract.ts";
import { createMcpSources } from "../src/connectors/mcp/sources.ts";
import { mcpScope } from "../src/assistant/personal/mcp-read.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mc-source-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const input = { endpoint: "https://example.test/mcp", credential: "secret", account: "account",
  resource: "work", kind: "task" as const, start: "2026-01-01T00:00:00.000Z", end: "2026-01-08T00:00:00.000Z" };
function fixture() {
  let changed = false;
  let defer = false;
  let started = () => {};
  let release = () => {};
  const began = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const schema = toolSchema({ resource: input.resource, account: input.account } as Binding);
  const open = vi.fn(async () => ({
    async request(method: string) {
      calls.push(method);
      if (method === "initialize") return { protocolVersion: "2025-06-18", capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" } };
      if (method === "notifications/initialized") return null;
      if (method === "tools/list") return { tools: [
        { name: "read", ...schema, ...(changed && { inputSchema: {} }) },
        { name: "delete", inputSchema: {}, outputSchema: {} }
      ] };
      if (method === "tools/call") {
        if (defer) { started(); await paused; }
        return { content: [], structuredContent: { account: input.account,
        resource: input.resource, checkpoint: "rev", through: input.end, state: "complete", page: null,
        items: [{ id: "task-1", revision: "v1", start: input.start, end: input.end, zone: "UTC", status: "active" }] } };
      }
      throw Error("Unexpected request");
    },
    close() {},
  }));
  return { open, calls, change() { changed = true; }, defer() { defer = true; }, began, release() { release(); } };
}
it("reviews a bounded read, stores credentials privately and rechecks the schema on use", async () => {
  const remote = fixture();
  const vault = new MemoryConnectorVault();
  const sources = createMcpSources(root, { vault, open: remote.open });
  const discovery = await sources.discover(input);
  expect(discovery.tools).toEqual([{ name: "read", supported: true }, { name: "delete", supported: false }]);
  await expect(sources.probe(input, "delete")).rejects.toThrow();
  const review = await sources.probe(input, "read");
  expect(review.sample).toHaveLength(1);
  expect(await sources.list()).toEqual([]);
  const source = await sources.enable(review.review);
  const grantedScope = mcpScope(root, "Sam");
  expect(grantedScope).not.toBe("none");
  expect(JSON.stringify(await sources.list())).not.toContain("secret");
  expect((await vault.get(source.id))?.accessToken).toBe("secret");
  expect((await sources.read(source.id, new AbortController().signal)).state).toBe("complete");
  remote.change();
  expect((await sources.read(source.id, new AbortController().signal)).state).toBe("blocked");
  await sources.remove(source.id);
  expect(mcpScope(root, "Sam")).toBe("none");
  expect(mcpScope(root, "Sam")).not.toBe(grantedScope);
  expect(await vault.get(source.id)).toBeNull();
  expect(await sources.list()).toEqual([]);
});

it("requires a fresh review when the model destination changes or credentials are revoked", async () => {
  const remote = fixture();
  const vault = new MemoryConnectorVault();
  let destination = "Model A";
  const sources = createMcpSources(root, { vault, open: remote.open, destination: async () => destination,
    destinationLabel: async () => "GPT at https://api.example.test/v1 (openai-responses)" });
  const first = await sources.probe(input, "read");
  destination = "Model B";
  await expect(sources.enable(first.review)).rejects.toThrow();
  destination = "Model A";
  const reviewed = await sources.probe(input, "read");
  expect(reviewed.destination).toBe("GPT at https://api.example.test/v1 (openai-responses)");
  expect(reviewed.destination).not.toContain(destination);
  const source = await sources.enable(reviewed.review);
  expect(source.destination).toBe("GPT at https://api.example.test/v1 (openai-responses)");
  expect(JSON.stringify(await sources.list("Model A"))).not.toContain("Model A");
  expect((await sources.read(source.id, new AbortController().signal, "Model B")).state).toBe("blocked");
  const grantedScope = mcpScope(root, "Model A");
  await vault.delete(source.id);
  expect((await sources.read(source.id, new AbortController().signal, "Model A")).state).toBe("blocked");
  expect(await sources.list("Model A")).toMatchObject([{ authenticated: false, state: "review" }]);
  expect(mcpScope(root, "Model A")).not.toBe(grantedScope);
});

it("rejects unsafe endpoints and unsupported scope before opening a connection", async () => {
  const remote = fixture();
  const sources = createMcpSources(root, { vault: new MemoryConnectorVault(), open: remote.open });
  for (const endpoint of ["http://example.test/mcp", "https://127.0.0.1/mcp",
    "https://user:pass@example.test/mcp", "https://example.test/mcp?token=secret"]) {
    await expect(sources.discover({ ...input, endpoint })).rejects.toThrow();
  }
  await expect(sources.discover({ ...input, resource: "*" })).rejects.toThrow();
  expect(remote.open).not.toHaveBeenCalled();
});

it("removal during a source read invalidates the reply and its next-turn scope", async () => {
  const remote = fixture();
  const vault = new MemoryConnectorVault();
  const sources = createMcpSources(root, { vault, open: remote.open });
  const review = await sources.probe(input, "read");
  const source = await sources.enable(review.review);
  const grantedScope = mcpScope(root, "Sam");
  remote.defer();
  const reading = sources.read(source.id, new AbortController().signal);
  await remote.began;
  await sources.remove(source.id);
  expect(mcpScope(root, "Sam")).not.toBe(grantedScope);
  remote.release();
  await expect(reading).resolves.toMatchObject({ state: "blocked", reason: "denied" });
  expect(await sources.list()).toEqual([]);
});
