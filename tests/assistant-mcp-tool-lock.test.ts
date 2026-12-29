import { expect, it, vi } from "vitest";
import { lockAfterSourceRead } from "../src/assistant/personal/source-tool-lock.ts";

it("stops every later tool call after an MCP read and records source use", async () => {
  const later = vi.fn(async () => ({ proposed: true }));
  const read = vi.fn(async () => ({ items: [] }));
  const onRead = vi.fn();
  const tools = lockAfterSourceRead([
    { name: "read_mcp_source", description: "", parameters: {}, execute: read },
    { name: "write_proposal", description: "", parameters: {}, execute: later },
  ], onRead);
  await tools[0]!.execute({}, new AbortController().signal);
  expect(onRead).toHaveBeenCalledOnce();
  await expect(tools[1]!.execute({}, new AbortController().signal)).resolves.toMatchObject({ state: "blocked" });
  expect(later).not.toHaveBeenCalled();
});
