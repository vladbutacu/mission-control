import { createConnection } from "node:net";
import { projectEndpoint, readMessage, unavailable, type ProjectRequest } from "./project-protocol.ts";
import type { McpToolContext } from "./types.ts";

export function projectSessionHint(root: string, runId: string, projectId: string | undefined) {
  const hints = [root, runId, projectId];
  if (!projectId || process.argv.slice(2, 5).some((arg, index) => arg !== hints[index])) return;
  return process.env["HARNESS_PROJECT_SESSION"];
}

export async function callProjectHost(ctx: McpToolContext, name: string, args: Record<string, unknown>) {
  const { root, runId, projectId, projectSession: ticket } = ctx;
  if (!ticket || !projectId) throw Error(unavailable);
  const socket = createConnection(projectEndpoint(ticket));
  try {
    const reply = readMessage(socket);
    const input: ProjectRequest = { root, runId, projectId, ticket, name, args };
    socket.write(JSON.stringify(input) + "\n");
    const result = await reply;
    if (!result || typeof result !== "object" || !("value" in result)) throw Error(unavailable);
    return result.value;
  } catch {
    throw Error(unavailable);
  } finally {
    socket.destroy();
  }
}
