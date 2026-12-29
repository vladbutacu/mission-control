import { mcpReads } from "../src/assistant/personal/mcp-read.ts";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { Agent } from "node:https";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createHttpOpen, endpointUrl } from "../src/connectors/mcp/http.ts";
import { toolSchema } from "../src/connectors/mcp/contract.ts";
import { createMcpSources } from "../src/connectors/mcp/sources.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture(mode = "ok") {
  const cert = await readFile(path.join(here, "fixtures/mcp/cert.pem"));
  const key = await readFile(path.join(here, "fixtures/mcp/key.pem"));
  const input = { account: "acct", resource: "work", kind: "task" as const,
    start: "2026-01-01T00:00:00.000Z", end: "2026-01-08T00:00:00.000Z" };
  const schema = toolSchema({ account: input.account, resource: input.resource } as never);
  let calls = 0;
  const server = createServer({ cert, key }, (req, res) => {
    if (mode === "redirect") { res.writeHead(302, { location: "/elsewhere" }).end(); return; }
    if (mode === "timeout") return;
    if (req.headers.authorization !== "Bearer fixture-token") { res.writeHead(401).end(); return; }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const message = JSON.parse(body) as { id?: number; method: string };
      if (message.method === "notifications/initialized") { res.writeHead(202).end(); return; }
      calls++;
      let result: unknown;
      if (message.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} },
        serverInfo: { name: "Fixture", version: "1" } };
      else if (message.method === "tools/list") result = { tools: [{ name: "read", ...schema }] };
      else if (message.method === "tools/call") result = { content: [], structuredContent: { account: input.account,
        resource: input.resource, checkpoint: "c1", through: input.end, state: "complete", page: null,
        items: [{ id: "task", revision: "r1", start: input.start, end: input.end, zone: "UTC", status: "active" }] } };
      if (mode === "oversized") result = { value: "x".repeat(140_000) };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No fixture address");
  const agent = new Agent({ ca: cert, servername: "mcp.test" });
  const open = createHttpOpen({ resolve: async () => ["127.0.0.1"], allowAddress: () => true, agent, timeoutMs: 200, allowPort: true });
  return { endpoint: `https://mcp.test:${address.port}/rpc`, open, get calls() { return calls; }, input, agent };
}

it("discovers, probes and reads through the local HTTPS fixture, then blocks after vault revocation", async () => {
  const remote = await fixture();
  const root = await mkdtemp(path.join(tmpdir(), "mcp-http-")); roots.push(root);
  await ensureHarnessRepository(root);
  const vault = new MemoryConnectorVault();
  const sources = createMcpSources(root, { vault, destination: async () => "binding-id", destinationLabel: async () => "Model at example.test", open: remote.open, validateEndpoint: value => endpointUrl(value, true) });
  const input = { ...remote.input, endpoint: remote.endpoint, credential: "fixture-token" };
  expect((await sources.discover(input)).tools).toEqual([{ name: "read", supported: true }]);
  const review = await sources.probe(input, "read");
  const source = await sources.enable(review.review);
  expect((await sources.read(source.id, new AbortController().signal)).state).toBe("complete");
  let citation = "";
  const [reader] = await mcpReads(root, "binding-id", value => { citation = value; }, sources);
  expect(reader?.name).toBe("read_mcp_source");
  expect(await reader!.execute({ source: source.id }, new AbortController().signal)).toMatchObject({
    source: { endpoint: remote.endpoint }, state: "complete", items: [{ id: "task" }]
  });
  expect(citation).toContain(remote.endpoint);
  expect(await mcpReads(root, "another-model", () => {}, sources)).toEqual([]);
  await vault.delete(source.id);
  const count = remote.calls;
  expect((await sources.read(source.id, new AbortController().signal)).state).toBe("blocked");
  expect(await reader!.execute({ source: source.id }, new AbortController().signal)).toMatchObject({ state: "blocked" });
  expect(await mcpReads(root, "binding-id", () => {}, sources)).toEqual([]);
  expect(remote.calls).toBe(count);
  remote.agent.destroy();
});

it("rejects redirects, bounds response size and times out", async () => {
  for (const [mode, message] of [["redirect", /unsupported response/i], ["oversized", /too large/i], ["timeout", /timed out|aborted/i]] as const) {
    const remote = await fixture(mode);
    const rpc = await remote.open(remote.endpoint, "fixture-token");
    const op = rpc.request("initialize", {});
    await expect(op).rejects.toThrow(message);
    rpc.close(); remote.agent.destroy();
  }
});

it("keeps production DNS policy rejecting private address results", async () => {
  const open = createHttpOpen({ resolve: async () => ["127.0.0.1"] });
  const rpc = await open("https://mcp.test/rpc");
  await expect(rpc.request("initialize", {})).rejects.toThrow("Endpoint is not public");
});
