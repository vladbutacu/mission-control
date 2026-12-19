import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lookup } from "../src/connectors/mcp/client.ts";
import { conflicts } from "../src/connectors/mcp/consumer.ts";
import { bindingDigest, type Binding } from "../src/connectors/mcp/contract.ts";
import { studio, type Snapshot } from "./helpers/second-source.ts";

const [booking, task]: [Binding, Binding] = JSON.parse(
  readFileSync(new URL("./fixtures/assistant-source.json", import.meta.url), "utf8"));
const original = { id: "slot-47", revision: "v1", status: "active", zone: "Europe/Amsterdam",
  start: "2026-04-07T09:00:00.000Z", end: "2026-04-07T09:30:00.000Z" };

function connect(binding: Binding) {
  let grant: string | null = bindingDigest(binding);
  const current = () => grant;
  const consumer = conflicts(binding, current, "2026-04-07T09:00:00.000Z", "2026-04-07T10:00:00.000Z");
  const calls: string[] = [];
  function read(snapshot: Snapshot, intent: "chat" | "monitor" = "monitor") {
    return lookup(studio(snapshot, calls), binding, intent, current, new AbortController().signal);
  }
  return { consumer, read, calls, remove: () => { grant = null; } };
}

it("tracks exactly one conflict through a move and cancellation", async () => {
  const { consumer, read } = connect(booking);
  const moved = { ...original, revision: "v2", start: "2026-04-07T09:20:00.000Z", end: "2026-04-07T09:50:00.000Z" };
  for (const [phase, expected] of [["initial", [original]], ["moved", [moved]], ["cancelled", []]] as const) {
    const batch = await read({ phase });
    expect(batch.state).toBe("complete");
    if (phase === "cancelled") {
      expect(batch).toMatchObject({ items: expect.arrayContaining([
        { ...moved, revision: "v3", status: "cancelled" },
      ]) });
    }
    expect(consumer.apply(batch)).toBe(true);
    expect(consumer.coverage()).toBe("current");
    expect(consumer.active()).toEqual(expected);
  }
});

it.each([
  [booking, "find_slots", "snapshot_slots", "slot-47", "appointment"],
  [task, "find_tasks", "snapshot_tasks", "task-47", "task"],
] as const)("limits %s reads to the advertised capability", async (binding, find, monitor, id, kind) => {
  const { consumer, read, calls } = connect(binding);
  const expected = { ...original, id };
  const chat = await read({ phase: "initial" }, "chat");
  expect(chat).toMatchObject({ state: "complete", kind, intent: "chat", items: [expect.anything(), expected] });
  expect(consumer.apply(chat)).toBe(false);
  expect(consumer.coverage()).toBe("unknown");
  expect(consumer.apply(await read({ phase: "initial" }))).toBe(true);
  expect(consumer.coverage()).toBe("current");
  expect(consumer.active()).toEqual([expected]);

  const reduced = { phase: "initial", lookupOnly: true } as const;
  const blocked = await read(reduced);
  expect(blocked).toEqual({ state: "blocked", reason: "unsupported" });
  expect(consumer.apply(blocked)).toBe(false);
  expect(consumer.coverage()).toBe("stale");
  expect(await read(reduced, "chat")).toEqual(chat);
  expect(calls).toEqual([find, find, monitor, monitor, find, find]);
});

function assertRetained(records: unknown[]) {
  expect(records, "phantom removal of slot-47").toEqual([original]);
}

it.each([false, true])("checks missing records against independent inventory, false completeness %s", async misreport => {
  const { consumer, read } = connect(booking);
  expect(consumer.apply(await read({ phase: "initial" }))).toBe(true);
  expect(consumer.coverage()).toBe("current");
  assertRetained(consumer.active());
  const missing = await read({ phase: "missing", misreport });
  expect(missing).toMatchObject({ items: [expect.objectContaining({ id: "slot-23" })] });
  const accepted = consumer.apply(missing);
  if (misreport) {
    expect(accepted).toBe(true);
    expect(consumer.coverage()).toBe("current");
    expect(consumer.active()).toEqual([]);
    expect(() => assertRetained(consumer.active())).toThrow("phantom removal of slot-47");
  } else {
    const coverage = consumer.coverage();
    assertRetained(consumer.active());
    expect(coverage).toBe("stale");
    expect(accepted).toBe(false);
  }
});

it("revokes a pending second page and withdraws access to the prior decision", async () => {
  const { consumer, read, remove, calls } = connect(booking);
  expect(consumer.apply(await read({ phase: "initial" }))).toBe(true);
  expect(consumer.coverage()).toBe("current");
  assertRetained(consumer.active());
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { arrived = resolve; });
  const result = read({ phase: "moved", pending: () => { arrived(); return held; } });
  await pending;
  remove();
  release();
  const blocked = await result;
  expect(blocked).toEqual({ state: "blocked", reason: "denied" });
  expect(consumer.apply(blocked)).toBe(false);
  expect(consumer.coverage()).toBe("unknown");
  expect(consumer.active()).toEqual([]);
  expect(await read({ phase: "initial" }, "chat")).toEqual(blocked);
  expect(calls).toEqual(Array(4).fill("snapshot_slots"));
});

it("removes the task enrollment without changing appointment reads", async () => {
  const appointments = connect(booking);
  const work = connect(task);
  const before = await appointments.read({ phase: "initial" });
  expect(before.state).toBe("complete");
  expect((await work.read({ phase: "initial" })).state).toBe("complete");
  work.remove();
  for (const intent of ["chat", "monitor"] as const) {
    expect(await work.read({ phase: "initial" }, intent)).toEqual({ state: "blocked", reason: "denied" });
  }
  expect(work.calls).toEqual(["snapshot_tasks", "snapshot_tasks"]);
  expect(await appointments.read({ phase: "initial" })).toEqual(before);
});
