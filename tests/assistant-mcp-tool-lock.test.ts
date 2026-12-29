import { expect, it, vi } from "vitest";
import { lockAfterSourceRead } from "../src/assistant/personal/source-tool-lock.ts";

it.each(["read_mcp_source", "read_drive_document"])("stops every later tool call after %s and records source use", async name => {
  const later = vi.fn(async () => ({ proposed: true }));
  const read = vi.fn(async () => ({ items: [] }));
  const onRead = vi.fn();
  const tools = lockAfterSourceRead([
    { name, description: "", parameters: {}, execute: read },
    { name: "write_proposal", description: "", parameters: {}, execute: later },
  ], onRead);
  await tools[0]!.execute({}, new AbortController().signal);
  expect(onRead).toHaveBeenCalledOnce();
  await expect(tools[1]!.execute({}, new AbortController().signal)).resolves.toMatchObject({ state: "blocked" });
  expect(later).not.toHaveBeenCalled();
});

it("keeps the project list usable and locks after reading shared document evidence", async () => {
  const execute = vi.fn(async () => ({ evidence: [{ source: "drive" }] }));
  const [history, proposal] = lockAfterSourceRead(["project_history", "propose"].map(name =>
    ({ name, execute, parameters: {}, description: "" })), vi.fn());
  const signal = new AbortController().signal;
  await history!.execute({}, signal);
  await history!.execute({ projectId: "one", question: "Deploy?" }, signal);
  await expect(proposal!.execute({}, signal)).resolves.toMatchObject({ state: "blocked" });
  expect(execute).toHaveBeenCalledTimes(2);
});
