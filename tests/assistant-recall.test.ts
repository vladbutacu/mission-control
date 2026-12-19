import { expect, it, vi } from "vitest";
import { createRecall } from "../src/assistant/recall.ts";
import { reasoningInstructions } from "../src/assistant/reasoning.ts";

const record = {
  id: "original", source: "mail", observedAt: "2027-03-27T20:00:00Z", occurredAt: "2027-03-28T07:00:00Z",
  text: "A".repeat(9000), author: "Editor", conversationId: "thread", privateField: "hidden",
} as const;
const request = {
  question: "Which review?", currentTime: "2027-03-28T06:00:00Z", zone: "Europe/Amsterdam",
  records: [record, { ...record, id: "later", observedAt: "2027-03-28T06:01:00Z" }, { ...record, id: "revoked" }],
};

it("separates the user clock, observed time and scheduled event across a clock change", async () => {
  const session = createRecall(request, id => id !== "revoked", vi.fn(), new AbortController().signal);
  expect(session.instructions).toContain(reasoningInstructions);
  expect(session.instructions).toContain("in English");
  expect(session.input).toEqual({ question: request.question, current_time: "2027-03-28T08:00:00+02:00", zone: request.zone });
  expect(await session.execute("list_records", {})).toEqual([
    { id: "original", source_type: "mail", observed_at: "2027-03-27T21:00:00+01:00",
      occurred_at: "2027-03-28T09:00:00+02:00", author: "Editor", conversation_id: "thread" },
  ]);
  expect(await session.execute("read_record", { id: "original" })).toMatchObject({ text: record.text });
  for (const id of ["revoked", "later", "unknown"]) {
    expect(await session.execute("read_record", { id })).toEqual({ error: "Record unavailable" });
  }
});

it("waits for the user's own reply, without adding permissions or inferring missing metadata", async () => {
  const clarify = vi.fn(async () => "The earlier one");
  const item = { id: "note", source: "conversation", text: "Two reviews", observedAt: request.currentTime };
  const session = createRecall({ ...request, records: [item] }, () => true, clarify, new AbortController().signal);
  expect(await session.execute("list_records", {})).toEqual([
    { id: "note", source_type: "conversation", observed_at: "2027-03-28T08:00:00+02:00" },
  ]);
  expect(await session.execute("clarify", { question: "Which review?" })).toEqual({ user_reply: "The earlier one" });
  expect(clarify).toHaveBeenCalledOnce();
  await expect(session.execute("send", {})).rejects.toThrow();
  expect(session.tools.map(t => t.name)).toEqual(["list_records", "read_record", "clarify"]);
});

it("blocks stale context after revocation while the user is answering", async () => {
  let granted = true;
  const session = createRecall(request, () => granted, async () => {
    granted = false;
    return "Yes";
  }, new AbortController().signal);
  await session.execute("read_record", { id: "original" });
  await expect(session.execute("clarify", { question: "Continue?" })).rejects.toThrow(/access/);
  expect(() => session.check()).toThrow(/access/);
});

it("rejects ambiguous record IDs, empty answers and cancellation", async () => {
  const controller = new AbortController();
  expect(() => createRecall({ ...request, records: [record, record] }, () => true, vi.fn(), controller.signal)).toThrow();
  const session = createRecall(request, () => true, async () => " ", controller.signal);
  await expect(session.execute("clarify", { question: "Which?" })).rejects.toThrow();
  controller.abort();
  await expect(session.execute("list_records", {})).rejects.toThrow();
});
