import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect } from "vitest";
import { withProjectNotes, type ProjectStore } from "../../src/memory/project-store.ts";
import type { JsonRpcResponse, McpToolDefinition } from "../../src/mcp/types.ts";

export async function enroll(root: string, project: string) {
  const store: ProjectStore = {
    path: join(root, project + ".db"), key: randomBytes(32), create: true, deletionGeneration: 1,
    scope: { domain: "project", store: "store-" + project, project, generation: 1 }
  };
  await withProjectNotes(store, notes => notes.setMetadata("project-evidence", JSON.stringify([
    { id: "sample", sourceType: "task", title: project, content: "canary " + project }
  ])));
  return { ...store, create: false };
}

type Reply = JsonRpcResponse & {
  result: { tools: McpToolDefinition[]; serverInfo: { name: string }; content: [{ text: string }] };
};
export type Request = (method: string, params?: object) => Promise<Reply>;

export async function launch(env: Record<string, string>, check: (request: Request) => Promise<void>, args: string[] = []) {
  const proc = spawn(process.execPath, ["--import", "tsx", "src/mcp/mission-control-server.ts", ...args], {
    env: { HOME: env["HARNESS_ROOT"], PATH: process.env["PATH"], ...env }
  });
  const exit = once(proc, "close");
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const timer = setTimeout(() => proc.kill(), 15000);
  try {
    await check(async (method, params = {}) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const line = await lines.next();
      if (line.done) throw Error("MCP server closed before replying");
      const response: Reply = JSON.parse(line.value);
      expect(response.id).toBe(id);
      return response;
    });
  } finally {
    proc.stdin.end();
    const status = await exit;
    clearTimeout(timer);
    expect(status).toEqual([0, null]);
  }
}
