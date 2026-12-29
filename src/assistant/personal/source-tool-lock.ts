import type { ReadTool } from "./inference.ts";

export function lockAfterSourceRead(tools: ReadTool[], onRead: () => void) {
  let locked = false;
  return tools.map(reader => ({ ...reader, async execute(args: unknown, signal: AbortSignal) {
    if (locked) return { state: "blocked", reason: "Source read completed. Ask the user before another action." };
    if (reader.name === "read_mcp_source") {
      locked = true;
      onRead();
    }
    return reader.execute(args, signal);
  } }));
}
