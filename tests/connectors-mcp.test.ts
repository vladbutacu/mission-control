import { expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { lookup } from "../src/connectors/mcp/client.ts";
import { conflicts } from "../src/connectors/mcp/consumer.ts";
import { bindingDigest, toolSchema, type Binding } from "../src/connectors/mcp/contract.ts";
import { serve } from "./helpers/appointments-server.ts";

const binding = { server: "demo", version: "1", account: "private", enrollment: "one",
  generation: 1, resource: "work", kind: "appointment", chat: "lookup", monitor: "snapshot",
  start: "2026-03-01T00:00:00.000Z", end: "2026-03-02T00:00:00.000Z" } as const;

function run(mode = "normal", intent: "chat" | "monitor" = "monitor", approved = true,
  config: Binding = binding, names?: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const trace: string[] = [];
  const digest = bindingDigest(mode === "unapproved" ? binding : config);
  serve(output, input, toolSchema(config), mode, trace, () => { approved = false; }, names);
  return lookup({ input, output, server: "demo", account: "private" }, config, intent,
    () => approved ? digest : null, new AbortController().signal).then(result => ({ result, trace }));
}

it("negotiates a structured read", async () => {
  const { result, trace } = await run();
  expect(trace).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call:snapshot"]);
  expect(result).toMatchObject({ state: "complete", items: [{ id: "event" }] });
});


it.each(["wrong", "old", "drift", "interrupt", "loop", "huge", "instruction", "text", "late", "revoke"])("blocks %s", async mode => {
  const { result, trace } = await run(mode);
  expect(result.state).toBe("blocked");
  if (mode === "late") expect(result).toEqual({ state: "blocked", reason: "denied" });
  if (mode === "late") expect(trace.filter(m => m.startsWith("tools/call"))).toHaveLength(2);
  if (mode === "drift") expect(trace).not.toContain("tools/call:snapshot");
});

it("checks the grant before discovery and refuses a substituted write", async () => {
  expect((await run("normal", "chat", false)).trace).toEqual([]);
  expect((await run("unapproved", "chat", true, { ...binding, chat: "write" })).trace).toEqual([]);
  expect((await run("normal", "chat", true, { ...binding, chat: "unknown" })).result.state).toBe("blocked");
});

it("uses configured names for scheduled tasks", async () => {
  const { result, trace } = await run("normal", "monitor", true,
    { ...binding, kind: "task", chat: "find", monitor: "all" }, ["find", "all"]);
  expect(trace.at(-1)).toBe("tools/call:all");
  expect(result).toMatchObject({ state: "complete", kind: "task" });
});

it("discovers withdrawal and recovers by fresh snapshot without a notification", async () => {
  expect((await run()).result.state).toBe("complete");
  expect((await run("withdraw")).result).toEqual({ state: "blocked", reason: "unsupported" });
  expect((await run("withdraw", "chat")).result.state).toBe("complete");
  expect((await run("missed")).result).toMatchObject({ state: "complete", items: [{ revision: "r2" }] });
});

it("reconciles one scoped decision and preserves it across incomplete reads", async () => {
  const digest = bindingDigest(binding);
  const consumer = conflicts(binding, () => digest, binding.start, binding.end);
  const { result } = await run();
  if (result.state !== "complete") throw Error("missing snapshot");
  const item = result.items[0]!;
  expect(consumer.apply(result)).toBe(true);
  expect(consumer.active()).toHaveLength(1);
  const next = { ...result, through: "2026-03-01T13:00:00.000Z", checkpoint: "v2" };
  expect(consumer.apply({ ...next, state: "partial", items: [] })).toBe(false);
  expect(consumer.apply({ ...next, scope: "other", items: [] })).toBe(false);
  expect(consumer.apply({ ...next, intent: "chat", items: [] })).toBe(false);
  expect(consumer.active()).toHaveLength(1);
  const moved = { ...item, revision: "r2", start: "2026-03-01T10:30:00.000Z" };
  expect(consumer.apply({ ...next, items: [moved] })).toBe(true);
  expect(consumer.active()).toEqual([moved]);
  expect(consumer.apply(result)).toBe(false);
  expect(consumer.apply({ ...next, through: "2026-03-01T14:00:00.000Z", checkpoint: "v3",
    items: [{ ...moved, revision: "r3", status: "cancelled" }] })).toBe(true);
  expect(consumer.active()).toEqual([]);
});

it("stages a full snapshot before returning both pages", async () => {
  const { result } = await run("paged");
  expect(result).toMatchObject({ state: "complete", items: [{ id: "event" }, { id: "second" }] });
  expect((await run("partial")).result.state).toBe("partial");
});

function monitor() {
  return conflicts(binding, () => bindingDigest(binding), binding.start, binding.end);
}

it("publishes the missed revision after withdrawal", async () => {
  const view = monitor();
  expect(view.apply((await run()).result)).toBe(true);
  expect(view.apply((await run("withdraw")).result)).toBe(false);
  expect(view.apply((await run("missed")).result)).toBe(true);
  expect(view.active()).toMatchObject([{ revision: "r2" }]);
  expect(view.coverage()).toBe("current");
});

it.each(["cancellation", "omission"])("rejects retired revisions after %s", async mode => {
  const view = monitor();
  const { result } = await run();
  if (result.state !== "complete") throw Error("missing snapshot");
  const item = result.items[0]!;
  expect(view.apply(result)).toBe(true);
  expect(view.apply({ ...result, checkpoint: "v2", through: "2026-03-01T13:00:00.000Z",
    items: mode === "omission" ? [] : [{ ...item, revision: "r2", status: "cancelled" }] })).toBe(true);
  expect(view.active()).toEqual([]);
  const replay = { ...result, through: "2026-03-01T14:00:00.000Z", checkpoint: "v3" };
  expect(view.apply(replay)).toBe(false);
  expect(view.active()).toEqual([]);
  expect(view.coverage()).toBe("stale");
  expect(view.apply({ ...replay, items: [{ ...item, id: "another" }] })).toBe(true);
  expect(view.active()).toMatchObject([{ id: "another" }]);
});

it("distinguishes unknown and stale coverage and isolates resources", async () => {
  const view = monitor();
  expect(view.coverage()).toBe("unknown");
  view.apply((await run("withdraw")).result);
  expect(view.coverage()).toBe("unknown");
  const { result } = await run();
  if (result.state !== "complete") throw Error("missing snapshot");
  view.apply(result);
  expect(view.coverage()).toBe("current");
  for (const change of [{ resource: "home" }, { generation: 2 }, { enrollment: "two" }]) {
    expect(view.apply({ ...result, scope: bindingDigest({ ...binding, ...change }), items: [] })).toBe(false);
    expect(view.coverage()).toBe("current");
  }
  for (const mode of ["partial", "withdraw", "interrupt"]) {
    expect(view.apply((await run(mode)).result)).toBe(false);
    expect(view.coverage()).toBe("stale");
    expect(view.active()).toEqual(result.items);
    expect(view.apply(result)).toBe(true);
    expect(view.coverage()).toBe("current");
  }
});
