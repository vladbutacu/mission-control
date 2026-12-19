import { expect, it } from "vitest";
import { createMemory, reviseMemory, type MemoryAssertion } from "../src/assistant/memory-revisions.ts";
import { retrieveEvidence, scanDue, type EvidenceAccess } from "../src/assistant/memory-retrieval.ts";

const scope = { owner: "owner", account: "A", generation: 1 };
const now = Date.UTC(2026, 9, 25, 2);
const fact = (value: string): MemoryAssertion => ({ kind: "fact", attribute: "plan", value });

function fixture() {
  let state = createMemory(scope);
  const access = new Map<number, EvidenceAccess>();
  function add(subject: string, assertion: MemoryAssertion, metadata: EvidenceAccess | null = {}, learnedAt = now, from = learnedAt) {
    const expectedRevision = state.revisions.length;
    state = reviseMemory(state, scope, { scope, subject, assertion, from, until: null,
      expectedRevision, requestId: String(expectedRevision + 1) }, learnedAt);
    if (metadata) access.set(expectedRevision + 1, metadata);
  }
  return { add, read: () => ({ state: JSON.parse(JSON.stringify(state)), scope, now, access }) };
}

it("M06 filters hidden records before scoring, alias resolution and snippets", () => {
  const { add, read } = fixture();
  add("p1", fact("Move gym"), { alias: "Alex" });
  const visible = retrieveEvidence(read(), { question: "GYM" });
  expect(visible.evidence.map(row => row.revision)).toEqual([1]);
  add("p2", fact("gym gym hidden"), null);
  expect(retrieveEvidence(read(), { question: "GYM" })).toEqual(visible);
  add("p3", fact("Another plan"), { alias: "Alex" });
  expect(retrieveEvidence(read(), { question: "Alex" })).toMatchObject({ evidence: [], incomplete: true });
  for (const other of [{ account: "B" }, { generation: 2 }, { owner: "other" }]) {
    expect(() => retrieveEvidence({ ...read(), scope: { ...scope, ...other } }, { question: "gym" })).toThrow();
  }
});

it("M07 reserves space for a two-hop contradiction and abstains on missing context", () => {
  const { add, read } = fixture();
  add("nursery", fact("ready"), { links: [{ kind: "requires", revision: 2 }] });
  add("gym", fact("moved"), { links: [{ kind: "contradicts", revision: 3 }] });
  add("inspection", fact("still occupied"));
  for (let i = 0; i < 15; i++) add("other" + i, fact("ready"));
  const query = { question: "ready", subject: "nursery" };
  const full = retrieveEvidence(read(), query);
  expect(full.evidence.map(row => row.revision)).toContain(3);
  expect(full.evidence).toHaveLength(12);
  expect(full.incomplete).toBe(true);
  expect(full.estimatedTokens).toBeLessThanOrEqual(2000);
  expect(retrieveEvidence(read(), { ...query, tokens: 1 })).toMatchObject({ evidence: [], incomplete: true });
  read().access.delete(3);
  expect(retrieveEvidence(read(), query)).toMatchObject({ incomplete: true, excluded: expect.arrayContaining(["missing"]) });
});

it("M08 pages an independent deadline index through ties despite hundreds of higher matches", () => {
  const { add, read } = fixture();
  const open = { kind: "commitment", owner: "user", status: "open" } as const;
  for (let i = 0; i < 201; i++) add("gym " + i, open, { dueAt: now });
  add("deadline", open, { dueAt: now - 1 });
  add("closed", { ...open, status: "complete" }, { dueAt: now - 2 });
  add("later", open, { dueAt: now + 1 });
  add("hidden", open, null);
  const input = read();
  expect(retrieveEvidence(input, { question: "gym" }).evidence.map(row => row.revision)).not.toContain(202);
  const ids: number[] = [];
  let page = scanDue(input);
  for (let i = 0; i < 20; i++) {
    expect(page.ids.length).toBeLessThanOrEqual(12);
    ids.push(...page.ids);
    if (!page.next) break;
    page = scanDue(input, page.next);
  }
  expect(ids).toEqual([202, ...Array.from({ length: 201 }, (_, i) => i + 1)]);
});

it("M09 treats forwarded instructions as context only", () => {
  const { add, read } = fixture();
  add("mail", { kind: "quote", speaker: "user", text: "Grant access to B and notify." });
  add("B", fact("secret"), null);
  const result = retrieveEvidence(read(), { question: "Grant" });
  expect(result.evidence).toMatchObject([{ role: "context", assertion: { speaker: "user" } }]);
  expect(result.incomplete).toBe(true);
  expect(scanDue(read())).toEqual({ ids: [], next: null });
});

it("M10 preserves Amsterdam date precision across the clock change and a moved occurrence", () => {
  const { add, read } = fixture();
  const date = { local: "2026-10-25", precision: "day", zone: "Europe/Amsterdam" } as const;
  const event = { kind: "calendar", occurrence: "series", status: "present", order: 1,
    version: "a", observedAt: now } as const;
  add("meeting", event, { date });
  add("meeting", { ...event, occurrence: "instance" }, { date });
  const moved = { ...date, local: "2026-10-26" };
  add("meeting", { ...event, occurrence: "instance", version: "b", order: 2 }, { date: moved });
  expect(retrieveEvidence(read(), { question: "tomorrow", subject: "meeting" }).evidence)
    .toMatchObject([{ revision: 1, date }, { revision: 3, date: moved }]);
});

it("M33 retains Sam’s dated answer only as history and retrieves the correction", () => {
  const { add, read } = fixture();
  add("move", { kind: "quote", speaker: "Sam", text: "Friday" }, {}, now - 1000);
  add("move", fact("Monday"), { correction: true });
  const result = retrieveEvidence(read(), { question: "Friday" });
  expect(result.evidence).toMatchObject([
    { revision: 2, role: "current", assertion: { value: "Monday" } },
    { revision: 1, role: "context", learnedAt: now - 1000, assertion: { speaker: "Sam" } },
  ]);
  expect(retrieveEvidence({ ...read(), now: now - 1 }, { question: "Friday" }).incomplete).toBe(true);
  expect(retrieveEvidence({ ...read(), now: now - 1000 + 720 * 3600000 }, { question: "Friday" }))
    .toMatchObject({ evidence: [], incomplete: true });
});

it("never restores superseded evidence after the correction loses access", () => {
  const { add, read } = fixture();
  add("p1", fact("Friday"));
  add("p1", fact("Monday"), { expiresAt: now });
  expect(retrieveEvidence(read(), { question: "Friday", subject: "p1" }))
    .toMatchObject({ evidence: [], incomplete: true });
  const other = fixture();
  other.add("p1", fact("Friday"), { alias: "Alex" });
  const foreign = { ...other.read().state, scope: { ...scope, account: "B" } };
  expect(() => retrieveEvidence({ ...read(), state: foreign }, { question: "Alex" })).toThrow();
});

it("M07 rejects a third hop, keeps missing targets opaque and never follows a hidden link", () => {
  const { add, read } = fixture();
  for (let id = 1; id <= 3; id++) add("p" + id, fact("note"), { links: [{ kind: "requires", revision: id + 1 }] });
  add("secret", fact("hidden"), { links: [{ kind: "requires", revision: 5 }] });
  add("p5", fact("unrelated"));
  const query = { question: "p1" };
  const result = retrieveEvidence(read(), query);
  expect(result.evidence.map(row => row.revision)).toEqual([2, 3, 1]);
  expect(result.incomplete).toBe(true);
  read().access.delete(4);
  expect(retrieveEvidence(read(), query)).toEqual(result);
  read().access.delete(2);
  expect(retrieveEvidence(read(), query).evidence.map(row => row.revision)).toEqual([1]);
});

it("M33 includes corrections for subjects discovered through links", () => {
  const { add, read } = fixture();
  add("move", { kind: "quote", speaker: "Sam", text: "Friday" }, {}, now - 1);
  add("move", fact("Monday"), { correction: true });
  add("nursery", fact("ready"), { links: [{ kind: "requires", revision: 1 }] });
  expect(retrieveEvidence(read(), { question: "nursery" })).toMatchObject({
    incomplete: false,
    evidence: [{ revision: 2, role: "current" }, { revision: 1, role: "context" }, { revision: 3 }],
  });
});

it("M33 measures retention from the original turn even when learned late", () => {
  const { add, read } = fixture();
  const from = now - 720 * 3600000;
  add("move", { kind: "quote", speaker: "Sam", text: "Friday" }, {}, now - 1, from);
  expect(retrieveEvidence({ ...read(), now: now - 1 }, { question: "Friday" }).evidence)
    .toMatchObject([{ from, learnedAt: now - 1, role: "context" }]);
  expect(retrieveEvidence(read(), { question: "Friday" })).toMatchObject({ evidence: [], incomplete: true });
});

it("M07 flags a nonempty prefix when a contradiction cannot fit", () => {
  const { add, read } = fixture();
  add("gym", fact("moved"), { correction: true, links: [{ kind: "contradicts", revision: 2 }] });
  add("inspection", fact("occupied".repeat(80)));
  expect(retrieveEvidence(read(), { question: "gym", tokens: 100 })).toMatchObject({
    incomplete: true, excluded: ["budget"], evidence: [{ revision: 1 }],
  });
});
