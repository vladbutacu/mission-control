import { expect, it, vi } from "vitest";
import { memoryMaintenance, reviewDay } from "../src/assistant/personal/memory-maintenance.ts";
import type { PersonalState, PersonalStore } from "../src/assistant/personal/store.ts";

it.each([true, false])("catches up after sleep without reattaching removed links or crossing grants (unlinked %s)", async unlinked => {
  vi.useFakeTimers();
  const record = { ref: "a", text: "Releases need review", at: Date.now(), kind: "fact" as const,
    origin: "chat" as const, unlinked, reviewedLinks: !unlinked, links: [], nextCheck: Date.now() + reviewDay };
  const state: PersonalState = { feeds: [], spaces: [
    { grants: ["first"], records: [record] },
    { grants: ["other"], records: [{ ...record, text: "Private" }] },
  ] };
  const store = {
    read: async () => structuredClone(state),
    update: async (change: (data: PersonalState) => void) => { change(state); return state; },
  } as PersonalStore;
  const refresh = vi.fn();
  const work = memoryMaintenance(store, async ({text, tools}, signal) => {
    expect(text).not.toContain("Private");
    await tools[0]!.execute({ ref: "a", links: [{subject:{id:"new:1",name:"Releases"}, relation:"need",
      object:{id:"new:2",name:"review"}}] }, signal);
    return "Done";
  }, undefined, async () => ["first"], refresh, "UTC");
  try {
    work.schedule();
    await vi.advanceTimersByTimeAsync(2000);
    expect(refresh).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + reviewDay);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(record.links).toEqual([]);
    expect(record.nextCheck).toBeGreaterThan(Date.now());
  } finally {
    await work.close();
    vi.useRealTimers();
  }
});

it("discards a batch when an already reviewed source changes links during inference", async () => {
  vi.useFakeTimers();
  const state: PersonalState = { feeds: [], spaces: [{ grants: [], records: [
    { ref: "a", text: "A needs B", kind: "fact", at: 1, origin: "chat", reviewedLinks: true, links: [] },
  ] }] };
  const row = state.spaces![0]!.records[0]!;
  const store = {
    read: async () => structuredClone(state),
    update: async (change: (data: PersonalState) => void) => { change(state); return state; },
  } as PersonalStore;
  const work = memoryMaintenance(store, async ({tools}, signal) => {
    row.links = [{ subject: { id: "a", name: "A" }, relation: "needs", object: { id: "b", name: "B" } }];
    await tools[0]!.execute({ ref: "a", review: "expired", links: [] }, signal);
    return "Done";
  }, undefined, async () => [], vi.fn(), "UTC");
  try {
    work.schedule();
    await vi.advanceTimersByTimeAsync(2000);
    expect(row.review).toBeUndefined();
    expect(row.links).toHaveLength(1);
  } finally {
    await work.close();
    vi.useRealTimers();
  }
});

it("expires stalled indexing and retries without publishing the stalled batch", async () => {
  vi.useFakeTimers();
  const state: PersonalState = { feeds: [], spaces: [{ grants: [], records: [
    { ref: "a", text: "Keep it", kind: "fact", at: 1, origin: "chat" },
  ] }] };
  const store = {
    read: async () => structuredClone(state),
    update: async (change: (data: PersonalState) => void) => { change(state); return state; },
  } as PersonalStore;
  const refresh = vi.fn();
  let calls = 0;
  const work = memoryMaintenance(store, async ({ tools }, signal) => {
    if (++calls === 1) return new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await tools[0]!.execute({ ref: "a", links: [] }, signal);
    return "Done";
  }, undefined, async () => [], refresh, "UTC");
  try {
    work.schedule();
    await vi.advanceTimersByTimeAsync(155_000);
    expect(calls).toBe(2);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    await work.close();
    vi.useRealTimers();
  }
});

it("isolates oversized memories so later reviews can finish without overwriting existing links", async () => {
  const { ContextExceeded } = await import("../src/assistant/personal/provider.ts");
  vi.useFakeTimers();
  const state: PersonalState = { feeds: [], spaces: [{ grants: [], records: ["large", "small"].map(ref =>
    ({ ref, text: ref, kind: "fact", at: 1, origin: "chat" })) }] };
  const store = {
    read: async () => structuredClone(state),
    update: async (change: (data: PersonalState) => void) => { change(state); return state; },
  } as PersonalStore;
  const links = [{ subject: { id: "a", name: "A" }, relation: "knows", object: { id: "b", name: "B" } }];
  state.spaces![0]!.records[1]!.links = links;
  const batches: string[][] = [];
  const work = memoryMaintenance(store, async ({ text, tools }, signal) => {
    const refs = JSON.parse(text).pending.map((row: { ref: string }) => row.ref);
    batches.push(refs);
    if (refs.includes("large")) throw new ContextExceeded();
    await tools[0]!.execute({ ref: "small", links: [] }, signal);
    return "Done";
  }, undefined, async () => [], vi.fn(), "UTC");
  try {
    work.schedule();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(batches).toEqual([["large", "small"], ["large"], ["small"]]);
    expect(state.spaces![0]!.records[0]?.links).toBeUndefined();
    expect(state.spaces![0]!.records[1]?.links).toEqual(links);
    expect(state.spaces![0]!.records[1]?.nextCheck).toBeGreaterThan(Date.now());
  } finally {
    await work.close();
    vi.useRealTimers();
  }
});
