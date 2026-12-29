import type { ReadTool } from "./inference.ts";

export function lockAfterSourceRead(tools: ReadTool[], onRead: () => void) {
  let locked = false;
  return tools.map(reader => ({ ...reader, async execute(args: unknown, signal: AbortSignal) {
    if (locked) return { state: "blocked", reason: "Source read completed. Ask the user before another action." };
    const projectQuery = reader.name === "project_history" && args && typeof args === "object" && "projectId" in args;
    if (projectQuery || reader.name === "read_mcp_source" || reader.name === "read_drive_document") {
      locked = true;
      onRead();
    }
    return reader.execute(args, signal);
  } }));
}
