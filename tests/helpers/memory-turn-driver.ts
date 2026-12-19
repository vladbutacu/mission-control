// Disposable CLI that consumes the generated provider config and uses the real stdio server.
export const memoryTurnDriver = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const flag = process.argv.indexOf("--mcp-config");
if (flag < 0) process.exit(0);
const config = readFileSync(process.argv[flag + 1], "utf8");
const ticket = process.env.HARNESS_PROJECT_SESSION;
if (!ticket || config.includes(ticket) || process.argv.join(" ").includes(ticket)) process.exit(2);
const [server] = Object.values(JSON.parse(config).mcpServers);
function call(name, args) {
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const output = execFileSync(server.command, server.args, {
    env: { ...process.env, ...server.env }, encoding: "utf8",
    input: JSON.stringify(request) + "\\n", timeout: 10000
  });
  const reply = JSON.parse(output);
  if (!reply.result || reply.error || reply.result.isError) process.exit(3);
  return JSON.stringify(reply.result);
}
call("project_memory_capture", { slug: "notes/driver", title: "Driver", content: "Water the orchard", rationale: "" });
if (!call("project_memory_read", { id: "notes/driver" }).includes("Water the orchard")) process.exit(4);
if (!call("list_tasks", {}).includes("Apple")) process.exit(5);
const audit = readFileSync(process.env.HARNESS_ROOT + "/data/state/mcp-audit/" + process.env.HARNESS_RUN_ID + ".jsonl", "utf8");
if (audit.includes(ticket)) process.exit(6);
process.stdout.write("verified");
`;
