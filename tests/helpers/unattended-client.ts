// Emulate only the provider. MCP discovery, transport, storage and handlers are real.
export const unattendedClient = String.raw`#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
function verify(server) {
  const env = Array.isArray(server.env) ? Object.fromEntries(server.env.map(v => [v.name, v.value])) : server.env;
  assert.equal(env.HARNESS_UNATTENDED, "1");
  const requests = [
    ["list_tasks", {}], ["read_task", { id: "orchard" }], ["list_runs", {}], ["read_run", { runId: env.HARNESS_RUN_ID }]
  ].map(([name, args], id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const lines = execFileSync(server.command, server.args, {
    env: { ...process.env, ...env }, input: requests.join("\n") + "\n", encoding: "utf8", timeout: 10000
  }).trim().split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines) {
    const { result } = JSON.parse(line);
    assert.ok(result && !line.includes("foreign"));
    assert.match(result.content[0].text, /orchard/);
  }
}
const flag = process.argv.indexOf("--mcp-config");
if (flag >= 0) {
  assert.ok(process.argv.includes("--allowedTools"));
  verify(JSON.parse(readFileSync(process.argv[flag+1], "utf8")).mcpServers["mission-control"]);
  console.log(JSON.stringify({ type: "result", result: "verified" }));
} else if (process.argv.includes("acp")) {
  let session;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") {
      verify(params.mcpServers[0]);
      send({ id, result: { sessionId: "test" } });
    }
    if (method === "session/prompt") {
      session = id;
      send({ id: 1000, method: "session/request_permission", params: {
        toolCall: { kind: "other", title: "mission-control.list_tasks" },
        options: [{optionId:"yes", kind:"allow_once"}, {optionId:"no", kind:"reject_once"}]
      } });
    }
    if (id === 1000) {
      assert.equal(result.outcome.optionId, "yes");
      send({ method: "session/update", params: { sessionId: "test",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "verified" } } } });
      send({ id: session, result: { stopReason: "end_turn" } });
    }
  });
}
`;
