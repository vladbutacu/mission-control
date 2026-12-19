import { projectOperations } from "../../memory/project-operations.ts";
import { callProjectHost } from "../project-client.ts";
import { asText, type McpToolHandler, type McpToolModule } from "../types.ts";

const handlers: Record<string, McpToolHandler> = {};
for (const { name } of projectOperations) {
  handlers[name] = async (ctx, args) => asText(await callProjectHost(ctx, name, args));
}

export const memoryTools: McpToolModule = { definitions: projectOperations, handlers };
