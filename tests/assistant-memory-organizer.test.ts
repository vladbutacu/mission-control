import { expect, it } from "vitest";
import type { PersonalRecord } from "../src/assistant/personal/contract.ts";
import { organizeMemory } from "../src/assistant/personal/memory-organizer.ts";

const record = (ref: string, text: string): PersonalRecord => ({ ref, text, kind: "fact", at: 1, origin: "chat" });
const mira = { id: "profile", name: "Mira" };
const existing = { subject: mira, relation: "leads", object: { id: "project", name: "Atlas" } };
const linked = { ...record("a", "Mira leads Atlas"), links: [existing] };
const signal = new AbortController().signal;

it("consolidates equivalent links by identity while preserving separate namesakes and source records", async () => {
  const sources = [linked, record("b", "Atlas is led by Mira"), record("c", "Another Mira runs Birch"),
    record("d", "Mira runs Birch"), record("e", "A note")];
  const before = structuredClone(sources);
  const links = await organizeMemory(sources, async ({ tools, text, turns }) => {
    expect(turns).toEqual([]);
    expect(text).toContain("profile");
    expect(tools).toHaveLength(1);
    const call = tools[0]!.execute;
    await call({ ref: "b", links: [existing, existing] }, signal);
    const other = { subject: { id: "new:1", name: "Mira" }, relation: "runs", object: { id: "new:2", name: "Birch" } };
    for (const ref of ["c", "d"]) await call({ ref, links: [other] }, signal);
    await call({ ref: "e", links: [] }, signal);
    return "Done";
  }, signal);
  expect(links.get("b")).toEqual([existing]);
  expect(links.get("c")![0]!.subject.id).not.toBe(mira.id);
  expect(links.get("c")![0]!.subject.id).not.toBe("new:1");
  expect(links.get("d")).toEqual(links.get("c"));
  expect(links.get("e")).toEqual([]);
  expect(links.has("a")).toBe(false);
  expect(sources).toEqual(before);
});

it("keeps historical, completed and unsupported data out of the index and rejects edits to linked records", async () => {
  const sources: PersonalRecord[] = [linked, { ...record("b", "Mira leads Birch"),
    history: [{ text: "Old text", at: 1, kind: "fact" }] }, { ...record("c", "Closed"), completed: 2 }];
  const output = await organizeMemory(sources, async ({ text, tools }) => {
    expect(text).not.toContain("Old text");
    expect(text).not.toContain("Closed");
    const call = tools[0]!.execute;
    for (const ref of ["a", "b", "c"]) await call({ ref, links: [existing] }, signal);
    await call({ ref: "b", links: [{ ...existing, object: { id: "project", name: "Birch" } }] }, signal);
    return "Done";
  }, signal);
  expect(output.size).toBe(0);
});

it("does no work when organized and discards results on cancellation", async () => {
  expect(await organizeMemory([linked], async () => { throw Error("Unexpected inference"); }, signal)).toEqual(new Map());
  const controller = new AbortController();
  await expect(organizeMemory([record("a", "Note")], async ({ tools }) => {
    await tools[0]!.execute({ ref: "a", links: [] }, controller.signal);
    controller.abort();
    return "Done";
  }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("uses the configured window and drains partial batches without sending completed records again", async () => {
  const sources = Array.from({ length: 24 }, (_, i) => record(String(i), "x".repeat(900)));
  const batch = async (window: number) => organizeMemory(sources, async ({ text, tools }) => {
    const { pending } = JSON.parse(text);
    for (const { ref } of pending) await tools[0]!.execute({ ref, links: [] }, signal);
    return "Done";
  }, signal, window);
  expect((await batch(102400)).size).toBe(24);
  const small = await batch(4096);
  expect(small.size).toBeGreaterThan(0);
  expect(small.size).toBeLessThan(24);
  for (const row of sources) if (small.has(row.ref)) row.links = [];
  const rest = await batch(102400);
  expect(rest.size + small.size).toBe(24);
});

it("reviews a time-limited instruction and an unrelated project without a personal name", async () => {
  const rows = [record("a", "Use the temporary entrance only until May 2020"), record("b", "Builds require a signed artifact")];
  const review = new Map();
  const result = await organizeMemory(rows, async ({ text, tools }) => {
    expect(JSON.parse(text).now).toBeTruthy();
    const call = tools[0]!.execute;
    await call({ ref: "a", review: "expired", links: [] }, signal);
    await call({ ref: "b", links: [{subject: {id:"new:a",name:"Builds"}, relation:"require",
      object: {id:"new:b",name:"a signed artifact"}}] }, signal);
    return "Done";
  }, signal, undefined, review);
  expect(review.get("a")).toMatchObject({ review: "expired" });
  expect(result.get("b")?.[0]?.relation).toBe("require");
});

it("does not index a relative's home as the profile owner's home", async () => {
  const source = record("home", "Mira’s parents live in Porto.");
  const output = await organizeMemory([source], async ({ tools }) => {
    const link = { subject: { id: "new:m", name: "Mira" }, object: { id: "new:p", name: "Porto" } };
    expect(await tools[0]!.execute({ ref: "home", links: [{ ...link, relation: "lives in" }] }, signal)).toHaveProperty("error");
    await tools[0]!.execute({ ref: "home", links: [{ ...link, relation: "parents live in" }] }, signal);
    return "Done";
  }, signal);
  expect(output.get("home")).toMatchObject([{ relation: "parents live in" }]);
});
