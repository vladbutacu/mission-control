import { expect, it } from "vitest";
import {
  createMemory, memoryAt, reviseMemory, type MemoryAssertion, type MemoryEvent, type MemoryRevision,
} from "../src/assistant/memory-revisions.ts";

const scope = { owner: "owner", account: "calendar-a", generation: 1 };

function event(expectedRevision: number, assertion: MemoryAssertion): MemoryEvent {
  return { requestId: "request-" + expectedRevision, expectedRevision, scope,
    subject: "move", from: 0, until: null, assertion };
}

function fixture() {
  let history = createMemory(scope);
  const rows: MemoryRevision[] = [];
  const noOps: { event: MemoryEvent; receivedAt: number }[] = [];
  const expected = { schema: 1, scope, revisions: rows, noOps };
  function apply(input: MemoryEvent, now: number, accept = true) {
    const before = structuredClone(expected);
    const next = reviseMemory(history, scope, input, now);
    expect(history).toStrictEqual(before);
    if (accept) rows.push({ ...structuredClone(input), learnedAt: now, revision: rows.length + 1 });
    else if (!rows.some(row => row.requestId === input.requestId)) {
      noOps.push({ event: structuredClone(input), receivedAt: now });
    }
    expect(next).toStrictEqual(expected);
    history = JSON.parse(JSON.stringify(next));
  }
  function inspect(knownAt: number, effectiveAt: number, revisions: number[]) {
    expect(memoryAt(history, scope, knownAt, effectiveAt)).toStrictEqual(revisions.map(id => rows[id - 1]));
    expect(history).toStrictEqual(expected);
  }
  return { apply, inspect };
}

it("M01 keeps a suggestion and a supplier quote separate from user commitments and approval", () => {
  const { apply, inspect } = fixture();
  apply(event(0, { kind: "tentative", speaker: "user", text: "Perhaps we could move" }), 1);
  inspect(1, 1, [1]);
  apply(event(1, { kind: "quote", speaker: "supplier", text: "I will" }), 2);
  inspect(2, 2, [1, 2]);
});

const recorded = {
  kind: "calendar", occurrence: "series-1", version: "z", order: 2, observedAt: 1, status: "present",
} as const;

it("M02 deduplicates opaque revisions and rejects late resurrection after cancellation", () => {
  const { apply, inspect } = fixture();
  const original = event(0, recorded);
  apply(original, 1);
  inspect(1, 1, [1]);
  apply(original, 2, false);
  inspect(2, 2, [1]);
  apply(event(1, { ...recorded, observedAt: 2 }), 2, false);
  inspect(2, 2, [1]);
  apply({ ...event(1, { ...recorded, version: "a", order: 3, status: "cancelled" }), requestId: "cancel" }, 3);
  inspect(3, 3, [2]);
  apply(event(2, { ...recorded, version: "zz", order: 1, observedAt: 4 }), 4, false);
  inspect(4, 4, [2]);
  apply({ ...event(2, { ...recorded, occurrence: "series-2" }), requestId: "other" }, 5);
  inspect(5, 5, [2, 3]);
});

it("M03 restores a standing preference at the exclusive end of a one-day exception", () => {
  const { apply, inspect } = fixture();
  const day = 86_400_000;
  apply(event(0, { kind: "preference", attribute: "time", value: "morning" }), 1);
  inspect(1, day, [1]);
  apply({ ...event(1, { kind: "preference", attribute: "time", value: "evening" }),
    from: day, until: 2 * day }, 2);
  inspect(2, day - 1, [1]);
  inspect(2, day, [2]);
  inspect(2, 2 * day, [1]);
});

it("M04 attendance cannot cancel a calendar occurrence or imply a commitment or approval", () => {
  const { apply, inspect } = fixture();
  apply(event(0, recorded), 1);
  inspect(1, 1, [1]);
  apply(event(1, { kind: "attendance", occurrence: recorded.occurrence, attending: false }), 2);
  inspect(2, 2, [1, 2]);
  apply(event(2, { kind: "commitment", owner: "user", status: "open" }), 3);
  inspect(3, 3, [1, 2, 3]);
  apply(event(3, { kind: "approval", proposal: "date", decision: "accepted" }), 4);
  inspect(4, 4, [1, 2, 3, 4]);
});

it("M05 uses a late correction only after it becomes known", () => {
  const { apply, inspect } = fixture();
  apply(event(0, { kind: "fact", attribute: "room", value: "A" }), 1);
  inspect(1, 1, [1]);
  apply({ ...event(1, { kind: "fact", attribute: "room", value: "B" }), from: 2 }, 9);
  inspect(8, 8, [1]);
  inspect(9, 1, [1]);
  inspect(9, 8, [2]);
});

it("rejects future evidence, invented grants, mixed authority and invalid intervals", () => {
  const valid = event(0, recorded);
  for (const change of [
    { assertion: { ...recorded, observedAt: 2 } }, { grant: "send" },
    { assertion: { ...recorded, attending: false } }, { assertion: { kind: "grant" } },
    { assertion: { kind: "commitment", owner: "supplier", status: "open" } },
    { assertion: { kind: "approval", proposal: "date", decision: "accepted", grant: "send" } },
    { until: 0 }, { expectedRevision: 1 }, { scope: { ...scope, generation: 2 } },
  ]) {
    expect(() => reviseMemory(createMemory(scope), scope, { ...valid, ...change } as MemoryEvent, 1)).toThrow();
  }
});

it("rejects stale writes, changed retries, reversed clocks and incompatible owner scopes", () => {
  const input = event(0, recorded);
  const history = reviseMemory(createMemory(scope), scope, input, 2);
  const before = structuredClone(history);
  for (const other of [{ ...scope, owner: "other" }, { ...scope, account: "b" }, { ...scope, generation: 2 }]) {
    expect(() => memoryAt(history, other, 2, 2)).toThrow();
    expect(() => reviseMemory(history, other, { ...input, scope: other }, 2)).toThrow();
  }
  expect(() => reviseMemory(history, scope, { ...input, subject: "changed" }, 2)).toThrow();
  expect(() => reviseMemory(history, scope, { ...input, requestId: "new" }, 2)).toThrow();
  expect(() => reviseMemory(history, scope, event(1, recorded), 1)).toThrow();
  expect(history).toStrictEqual(before);
});

it.each([recorded, { ...recorded, order: 1, version: "older" }])(
  "reserves the request ID for a no-op observation $version after restart", observation => {
    const initial = reviseMemory(createMemory(scope), scope, event(0, recorded), 1);
    const duplicate = event(1, observation);
    const saved = reviseMemory(initial, scope, duplicate, 2);
    const restarted = JSON.parse(JSON.stringify(saved));
    expect(reviseMemory(restarted, scope, duplicate, 3)).toStrictEqual(saved);
    expect(() => reviseMemory(restarted, scope, { ...duplicate, subject: "changed" }, 3)).toThrow();
    expect(restarted).toStrictEqual(saved);
    expect(saved).toStrictEqual({ ...initial, noOps: [{ event: duplicate, receivedAt: 2 }] });
    const another = { ...event(1, { kind: "fact", attribute: "room", value: "A" }), requestId: "another" };
    const later = reviseMemory(restarted, scope, another, 4);
    expect(reviseMemory(later, scope, duplicate, 5)).toStrictEqual(later);
    expect(later.revisions).toStrictEqual([...initial.revisions, { ...another, revision: 2, learnedAt: 4 }]);
  },
);

it("rejects unknown schemas and missing request receipts on reads and writes", () => {
  const valid = createMemory(scope);
  for (const change of [{ schema: 0 }, { schema: 2 }, { schema: undefined }, { noOps: undefined }]) {
    const invalid = { ...valid, ...change } as typeof valid;
    expect(() => memoryAt(invalid, scope, 1, 1)).toThrow();
    expect(() => reviseMemory(invalid, scope, event(0, recorded), 1)).toThrow();
  }
});

it("validates no-op receipts against the exact earlier calendar prefix and its clock", () => {
  const initial = reviseMemory(createMemory(scope), scope, event(0, recorded), 2);
  const duplicate = event(1, recorded);
  const saved = reviseMemory(initial, scope, duplicate, 3);
  const update = { ...event(1, { ...recorded, version: "next", order: 4 }), requestId: "update" };
  const later = reviseMemory(saved, scope, update, 4);
  expect(memoryAt(later, scope, 4, 4)).toStrictEqual([later.revisions[1]]);
  for (const receipt of [
    { event: duplicate, receivedAt: 1 },
    { event: duplicate, receivedAt: 5 },
    { event: { ...duplicate, subject: "unseen" }, receivedAt: 3 },
    { event: event(1, { ...recorded, order: 3, version: "middle" }), receivedAt: 3 },
    { event: event(1, { ...recorded, status: "cancelled" }), receivedAt: 3 },
  ]) {
    const invalid = { ...later, noOps: [receipt] };
    expect(() => memoryAt(invalid, scope, 4, 4)).toThrow();
    expect(() => reviseMemory(invalid, scope, event(2, recorded), 6)).toThrow();
  }
});

it("rejects stale and duplicate calendar revisions injected into restored state", () => {
  const initial = reviseMemory(createMemory(scope), scope, event(0, recorded), 1);
  for (const observation of [recorded, { ...recorded, order: 1, version: "old" }]) {
    const injected = { ...event(1, observation), revision: 2, learnedAt: 2 };
    const invalid = { ...initial, revisions: [...initial.revisions, injected] };
    expect(() => memoryAt(invalid, scope, 2, 2)).toThrow();
    expect(() => reviseMemory(invalid, scope, event(2, recorded), 3)).toThrow();
  }
});
