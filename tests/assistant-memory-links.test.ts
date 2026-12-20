import { expect, it } from "vitest";
import { oneProposal } from "../src/assistant/personal/decisions.ts";
import { memoryTools as createTools, saveMemory } from "../src/assistant/personal/memory.ts";
import type { PersonalRecord, PersonalProposal, MemoryProposal } from "../src/assistant/personal/contract.ts";

function memoryTools(rows: PersonalRecord[], save: (proposal: PersonalProposal) => void) {
  return createTools(rows, oneProposal(save));
}

const person = { id: "p", name: "Mira" };
const partner = { id: "j", name: "Jules" };
const records = (): PersonalRecord[] => [
  { ref: "one", kind: "fact", at: 1, origin: "chat", text: "Mira and Jules are partners",
    links: [{ subject: person, relation: "partner", object: partner }] },
  { ref: "two", kind: "preference", at: 2, origin: "chat", text: "Mira likes Lisbon",
    links: [{ subject: person, relation: "likes", object: { id: "l", name: "Lisbon" } }] },
  { ref: "three", kind: "fact", at: 3, origin: "chat", text: "Mira works at North Pier",
    links: [{ subject: { id: "other", name: "Mira" }, relation: "architect", object: { id: "n", name: "North Pier" } }] },
];

it("follows a backlink to a preference without combining namesakes", async () => {
  const memory = memoryTools(records(), () => {});
  const read = (input: object) => memory.tools[0]!.execute(input, new AbortController().signal);
  expect(await read({ query: "Jules" })).toMatchObject([{ links: [{ subject: person }] }]);
  expect(await read({ profile: "p" })).toMatchObject([{ ref: "one" }, { ref: "two" }]);
  expect([...memory.consulted]).toEqual(["one", "two"]);
  expect(await read({ profile: "missing" })).toEqual([]);
});

it("retires outdated links on correction while retaining independent facts", () => {
  const rows = records();
  expect(saveMemory(rows, { ref: "review", kind: "fact", text: "Mira lives alone",
    replace: "one", previous: rows[0]!.text }, "chat", 5)).toBe(true);
  expect(rows[0]?.links).toBeUndefined();
  expect(rows[1]?.links?.[0]?.subject).toEqual(person);
});

it("offers surviving identity ids to the organizer without disclosing retired names", async () => {
  const { organizeMemory } = await import("../src/assistant/personal/memory-organizer.ts");
  const rows = records().slice(0, 1);
  saveMemory(rows, { ref: "review", kind: "fact", text: "Mira runs Atlas",
    replace: "one", previous: rows[0]!.text }, "chat", 5);
  const links = await organizeMemory(rows, async ({ text, tools }) => {
    expect(text).not.toContain("Jules");
    expect(JSON.parse(text).pending[0].identities).toEqual([person]);
    await tools[0]!.execute({ ref: rows[0]!.ref, links: [
      { subject: person, relation: "runs", object: { id: "new:1", name: "Atlas" } },
    ] }, new AbortController().signal);
    return "Done";
  }, new AbortController().signal);
  expect(links.get(rows[0]!.ref)?.[0]?.subject.id).toBe(person.id);
});

it("excludes stale details and their links from current recall, with explicit review available", async () => {
  const rows = records();
  rows[0]!.review = "expired";
  const memory = memoryTools(rows, () => {});
  const read = (input: object) => memory.tools[0]!.execute(input, new AbortController().signal);
  expect(await read({ profile: "p" })).toMatchObject([{ ref: "two" }]);
  expect(await read({ review: "pending" })).toMatchObject([{ ref: "one", review: "expired" }]);
  saveMemory(rows, { ref: "review", kind: "fact", text: "Mira lives alone",
    replace: "one", previous: rows[0]!.text }, "chat", 5);
  expect(rows[0]?.review).toBeUndefined();
});

it("requires a consulted source and confirmation for a directed link and rejects stale reviews", async () => {
  const rows = records().slice(0, 2);
  rows[1]!.links = [];
  const offers: PersonalProposal[] = [];
  const memory = memoryTools(rows, draft => offers.push(draft));
  const run = (name: string, args: object) => memory.tools.find(t => t.name === name)!.execute(args, new AbortController().signal);
  const input = { ref: "two", action: "add", subject: "p", relation: "likes", object: "Lisbon" };
  expect(await run("propose_memory_link", input)).toHaveProperty("error");
  expect(await run("read_memory", { query: "Lisbon" })).toMatchObject([{ links: [] }]);
  await run("read_memory", { query: "Jules" });
  expect(await run("propose_memory_link", { ...input, object: "Paris" })).toHaveProperty("error");
  await run("propose_memory_link", input);
  expect(rows[1]!.links).toEqual([]);
  expect(await run("propose_memory", { kind: "fact", text: "Something else" })).toHaveProperty("error");
  expect(offers).toHaveLength(1);
  const draft = offers[0] as MemoryProposal;
  const changed = structuredClone(rows);
  changed[1]!.text = "No longer current";
  expect(saveMemory(changed, draft, "chat", 5)).toBe(false);
  expect(saveMemory(rows, draft, "chat", 5)).toBe(true);
  expect(rows[1]!.links).toMatchObject([{ subject: person, relation: "likes", object: { name: "Lisbon" } }]);
  expect(saveMemory(rows, draft, "chat", 5)).toBe(false);
  expect(rows[1]!.ref).toBe("two");
});

it("removes only the selected source link and refuses duplicates and unknown endpoints", async () => {
  const rows = records();
  const offers: PersonalProposal[] = [];
  const memory = memoryTools(rows, draft => offers.push(draft));
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  const run = (args: object) => memory.tools.find(t => t.name === "propose_memory_link")!.execute(args, signal);
  const input = { ref: "one", subject: "p", relation: "partner", object: "j" };
  expect(await run({ ...input, action: "add" })).toHaveProperty("error");
  expect(await run({ ...input, action: "remove", subject: "other" })).toHaveProperty("error");
  await run({ ...input, action: "remove" });
  expect(saveMemory(rows, offers[0] as MemoryProposal, "chat", 5)).toBe(true);
  expect(rows[0]!.links).toEqual([]);
  expect(rows[1]!.links).toHaveLength(1);
});

it("reuses a qualified place by consulted ID and never matches part of another name", async () => {
  const rows = records();
  rows[1]!.links![0]!.object.name = "Lisbon (home)";
  rows[1]!.text = "Mira likes Lisbon (home)";
  rows.push({ ...rows[1]!, ref: "home", text: "Jules lives in Lisbon", links: [] });
  const offers: PersonalProposal[] = [];
  const memory = memoryTools(rows, draft => offers.push(draft));
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  const input = { ref: "home", action: "add", subject: "j", relation: "lives in", object: "l" };
  const propose = memory.tools.find(t => t.name === "propose_memory_link")!;
  expect(await propose.execute({ ...input, object: "Lis" }, signal)).toHaveProperty("error");
  await propose.execute(input, signal);
  expect(offers[0]).toMatchObject({ connection: { link: { object: { id: "l", name: "Lisbon (home)" } } } });
});

it("binds a correction to the links the user saw and identifies namesakes in the preview", async () => {
  const rows = records();
  rows[1]!.text = "Mira travels with Jules and likes Lisbon";
  rows[1]!.links = [{ subject: person, relation: "likes", object: { id: "l", name: "Lisbon" } }];
  const offers: PersonalProposal[] = [];
  const signal = new AbortController().signal;
  const turn = async () => {
    const memory = memoryTools(rows, draft => offers.push(draft));
    await memory.tools[0]!.execute({}, signal);
    return memory.tools;
  };
  await (await turn())[1]!.execute({ kind: "preference", text: "Mira likes Lisbon in spring", replace: "two" }, signal);
  await (await turn())[2]!.execute({ ref: "two", action: "add", subject: "p", object: "j", relation: "travels with" }, signal);
  expect(offers[1]).toMatchObject({ connection: { context: [{ name: "Mira", text: rows[0]!.text }] } });
  const changed = structuredClone(rows);
  changed[0]!.links!.push(...changed[2]!.links!);
  expect(saveMemory(changed, offers[1] as MemoryProposal, "c", 1)).toBe(false);
  expect(saveMemory(rows, offers[1] as MemoryProposal, "c", 1)).toBe(true);
  expect(saveMemory(rows, offers[0] as MemoryProposal, "c", 2)).toBe(false);
  expect(rows[1]!.links).toHaveLength(2);
});

it("refuses either namesake when the saved source does not identify one", async () => {
  const rows = records();
  rows[1]!.links = [];
  const memory = memoryTools(rows, () => { throw Error("Unexpected proposal"); });
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  for (const subject of ["p", "other"]) {
    expect(await memory.tools[2]!.execute({ ref: "two", action: "add", subject, object: "Lisbon", relation: "likes" }, signal))
      .toHaveProperty("error");
  }
});

it("rejects ambiguous short labels at preview and again at confirmation", async () => {
  const rows = records();
  rows[1]!.links![0]!.object.name = "Lisbon (home)";
  rows.push({ ...rows[1]!, ref: "home", text: "Jules lives in Lisbon", links: [] });
  const offers: PersonalProposal[] = [];
  const signal = new AbortController().signal;
  async function propose(object: string) {
    const memory = memoryTools(rows, draft => offers.push(draft));
    await memory.tools[0]!.execute({}, signal);
    return memory.tools[2]!.execute({ ref: "home", action: "add", subject: "j", relation: "lives in", object }, signal);
  }
  await propose("l");
  expect(offers).toHaveLength(1);
  rows[2]!.links![0]!.object = { id: "n", name: "Lisbon (work)" };
  expect(saveMemory(rows, offers[0] as MemoryProposal, "c", 1)).toBe(false);
  for (const id of ["l", "n", "Lisbon"]) expect(await propose(id)).toHaveProperty("error");
});

it("finds all terms across one saved fact or one directed link without combining unrelated sources", async () => {
  const rows = records();
  rows.push({ ...rows[0]!, ref: "home", text: "Jules’s parents live in Hillford.", links: [] });
  const memory = memoryTools(rows, () => {});
  const search = (query: string) => memory.tools[0]!.execute({ query }, new AbortController().signal);
  expect(await search("Jules Hillford")).toMatchObject([{ ref: "home" }]);
  expect(await search("parents Jules")).toMatchObject([{ ref: "home" }]);
  expect(await search("Lisbon Mira")).toMatchObject([{ ref: "two" }]);
  expect(await search("Jules Lisbon")).toEqual([]);
  expect(await search("Mira Hill")).toEqual([]);
  expect(await search("North Pier")).toMatchObject([{ ref: "three" }]);
});

it("prepares a direct connection from a possessive source and reuses the same IDs for removal", async () => {
  const rows = records().slice(0, 2);
  rows.push({ ...rows[0]!, ref: "home", text: "Jules’s parents live in Lisbon.", links: [] });
  const offers: PersonalProposal[] = [];
  const signal = new AbortController().signal;
  const memory = memoryTools(rows, draft => offers.push(draft));
  const add = await memory.direct("Please connect Jules to Lisbon in my memory graph using the saved fact about where Jules's parents live. Reuse the existing profiles.", signal);
  expect(add).toHaveProperty("status");
  expect(memory.consulted.has("home")).toBe(true);
  expect(offers).toMatchObject([{ connection: { action: "add", source: "home", created: [], link: {
    subject: partner, relation: "parents live in", object: { id: "l", name: "Lisbon" },
  } } }]);
  expect(saveMemory(rows, offers[0] as MemoryProposal, "c", 1)).toBe(true);
  const next = memoryTools(rows, draft => offers.push(draft));
  const remove = await next.direct("Remove only the graph connection between Lisbon and Jules. Keep the saved memory.", signal);
  expect(remove).toHaveProperty("status");
  expect(offers[1]).toMatchObject({ connection: { action: "remove", source: "home", link: { relation: "parents live in" } } });
  expect(saveMemory(rows, offers[1] as MemoryProposal, "c", 2)).toBe(true);
  expect(rows[2]).toMatchObject({ text: "Jules’s parents live in Lisbon.", links: [] });
});

it("does not bind an edit from ambiguous names, unclear requests, or multiple relationships", async () => {
  const rows = records();
  const memory = memoryTools(rows, () => { throw Error("Unexpected proposal"); });
  const signal = new AbortController().signal;
  expect(await memory.direct("Remove the link between Mira and Jules", signal)).toBeUndefined();
  rows[0]!.links!.push({ subject: person, relation: "knows", object: partner });
  const known = memoryTools(rows.slice(0, 2), () => { throw Error("Unexpected proposal"); });
  for (const text of ["Remove the link between Mira and Jules", "Do not connect Mira to Jules", "How do I remove the link between Mira and Jules?"]) {
    expect(await known.direct(text, signal)).toBeUndefined();
  }
});

it("rejects a proposal that assigns a relative's location to the owner", async () => {
  const rows = records().slice(0, 2);
  rows.push({ ...rows[0]!, ref: "home", text: "Jules's parents live in Lisbon.", links: [] });
  const offers: PersonalProposal[] = [];
  const memory = memoryTools(rows, draft => offers.push(draft));
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  const result = await memory.tools[2]!.execute({ action: "add", ref: "home", subject: "j", relation: "lives in", object: "l" }, signal);
  expect(result).toHaveProperty("error");
  expect(offers).toEqual([]);
});

it("never substitutes a different link for a named relationship or a multi-action request", async () => {
  const rows = records().slice(0, 2);
  const memory = memoryTools(rows, () => { throw Error("Unexpected proposal"); });
  for (const text of [
    "Remove Mira's work connection to Lisbon",
    "Remove the graph connection between Mira and Lisbon and remind me tomorrow",
    "Remove the connection between Mira and Lisbon if I approved it",
    "Add the direct connection Jules → lives in → Lisbon",
  ]) {
    expect(await memory.direct(text, new AbortController().signal)).toBeUndefined();
  }
});

it("checks direction and the actual owner even with a place qualifier", async () => {
  const rows = records().slice(0, 2);
  rows.push({ ...rows[0]!, ref: "home", text: "Jules’s parents live in Lisbon, Portugal.", links: [] });
  const memory = memoryTools(rows, () => { throw Error("Unexpected proposal"); });
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  for (const [subject, object] of [["j", "l"], ["l", "j"]]) {
    expect(await memory.tools[2]!.execute({ action: "add", ref: "home", subject, relation: "lives in", object }, signal))
      .toHaveProperty("error");
  }
});

it("matches a requested owner to the source even with parenthesized locations", async () => {
  const rows = records().slice(0, 2);
  rows.push({ ...rows[0]!, ref: "home", text: "Jules’s parents live in Lisbon (Portugal).", links: [] });
  const offers: PersonalProposal[] = [];
  const memory = memoryTools(rows, draft => offers.push(draft));
  const signal = new AbortController().signal;
  await memory.tools[0]!.execute({}, signal);
  expect(await memory.tools[2]!.execute({ action: "add", ref: "home", subject: "j", relation: "lives in", object: "l" }, signal))
    .toHaveProperty("error");
  const prefix = "Connect Jules to Lisbon using the saved fact about where ";
  rows[2]!.text = "Jules’s parents live in Lisbon.";
  expect(await memory.direct(prefix + "Jules lives", signal)).toBeUndefined();
  expect(await memory.direct(prefix + "Jules’s parents live", signal)).toHaveProperty("status");
  expect(offers).toHaveLength(1);
});

it("does not discard trailing qualifiers when selecting an automatic review", async () => {
  const rows = records().slice(0, 2);
  rows.push({ ...rows[0]!, ref: "home", text: "Jules lives in Lisbon (not anymore).", links: [] });
  const memory = memoryTools(rows, () => { throw Error("Unexpected proposal"); });
  expect(await memory.direct("Connect Jules to Lisbon", new AbortController().signal)).toBeUndefined();
});

it("asks for narrower filters before a broad browse exhausts the model window", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    ...records()[0]!, ref: String(i), text: "item" + i + " " + "x".repeat(900),
  }));
  const memory = memoryTools(rows, () => {});
  const read = (input: object) => memory.tools[0]!.execute(input, new AbortController().signal);
  expect(await read({})).toMatchObject({ error: expect.stringMatching(/narrow/i) });
  expect(memory.consulted.size).toBe(0);
  expect(await read({ query: "item99" })).toMatchObject([{ ref: "99" }]);
});

it("does not mark an oversized single memory as read", async () => {
  const memory = createTools(records(), oneProposal(() => {}), 100);
  const result = await memory.tools[0]!.execute({ query: "Jules" }, new AbortController().signal);
  expect(result).toHaveProperty("error");
  expect(memory.consulted.size).toBe(0);
});
