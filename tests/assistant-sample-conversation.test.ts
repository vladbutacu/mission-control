import { vi } from "vitest";
import { sampleConversation, type PiLoop } from "../src/assistant/sample-chat.ts";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const now = Date.UTC(2027, 0, 4, 8, 5);
const event = {
  title: "Print pickup", start: "2027-01-07T08:30:00.000Z", end: "2027-01-07T09:00:00.000Z",
  timeZone: "Europe/Amsterdam" as const, allDay: false,
};
const snapshot: ViewerSnapshot = {
  health: { protocol: 1, epoch: "worker-private", lastSuccess: now, mode: "ready", coverage: "synthetic" },
  items: [{
    id: "private-id", revision: 1, title: "Check opening hours", note: "The studio opens later.", text: "Ask for a later pickup.",
    decision: {
      ref: "private-review", account: "private-account", priority: "routine", expiresAt: now + 86400000,
      mail: { revision: "mail-revision", excerpt: "We open at ten.", received: "2027-01-04T08:00:00.000Z" },
      event: { ...event, revision: "private-revision", resource: "primary" },
      draft: { recipient: "art@example.invalid", body: "Can I collect at eleven?" },
    },
  }],
  agenda: [{ ...event, reference: "private-reference" }],
};
const signal = new AbortController().signal;
const question = { text: "How do I get there?", topic: { id: "private-id", revision: 1 } };
const turns = [{ text: "When can I collect my prints?", answer: "After ten." }];
const input = { message: question, snapshot, turns };
const message = { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Use the side door." }] };
const result = {
  object: "response", status: "completed", model: "qwen4-pi", store: false,
  output: [{ type: "reasoning", summary: "Private reasoning" }, message],
  usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
};

const loop: PiLoop = async (prompts, context, config, _emit, stop, stream) => {
  expect(stop).toBe(signal);
  expect(context.tools).toEqual([]);
  expect(config).toMatchObject({ model: { id: "qwen4-pi", provider: "splash" }, reasoning: "high" });
  const reply = await stream(config.model, { messages: config.convertToLlm([...context.messages, ...prompts]) });
  const answer = await reply.result();
  for await (const event of reply) expect(event).toEqual({ type: "done", message: answer, reason: "stop" });
  return [...prompts, answer];
};

function fixture(response: unknown = result) {
  const send = vi.fn(async (_body: string, _signal: AbortSignal) =>
    ({ status: 200, contentType: "application/json", text: JSON.stringify(response) }));
  const facts = vi.fn(async () => [{ subject: "Workshop", attribute: "Entrance", value: "Side door" }]);
  const reply = sampleConversation({ runAgentLoop: loop, send, now, facts });
  return { send, reply, facts };
}

it("sends a sample question and history through Pi and returns only the assistant’s visible words", async () => {
  const { send, reply } = fixture();
  expect(send).not.toHaveBeenCalled();
  expect(await reply(input, signal)).toBe("Use the side door.");
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), signal);
  const body = send.mock.calls[0]![0];
  const request = JSON.parse(body);
  expect(request).toMatchObject({
    instructions: expect.stringContaining("in English"),
    model: "qwen4-pi", stream: false, store: false, reasoning: { effort: "high" }, max_output_tokens: 32768,
  });
  expect(request.tools ?? []).toEqual([]);
  expect(request.previous_response_id).toBeUndefined();
  expect(request.input.map((row: { role: string }) => row.role)).toEqual(["user", "assistant", "user"]);
  for (const data of [turns[0]!.text, turns[0]!.answer, question.text, "Side door", "We open at ten.",
    "art@example.invalid", "Can I collect at eleven?", "2027-01-07T09:30:00.000+01:00", "2027-01-04T09:05:00.000+01:00"]) {
    expect(body).toContain(data);
  }
  expect(body).not.toMatch(/private-|mail-revision|Private reasoning/);
});

it.each([
  { status: "incomplete" }, { error: "offline" }, { previous_response_id: "other" },
  { store: true }, { model: "alternate" }, { conversation_id: "other" },
  { output: [message, { type: "function_call", name: "send" }] },
  { output: [{ ...message, content: [{ type: "refusal" }] }] },
  { output: [{ type: "reasoning" }] },
])("rejects a response outside the read-only conversation contract (%#)", async patch => {
  const { reply, send } = fixture({ ...result, ...patch });
  await expect(reply(input, signal)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it("does not send after cancellation, account loss or a non-sample read", async () => {
  const { reply, send, facts } = fixture();
  const stopped = AbortSignal.abort();
  await expect(reply(input, stopped)).rejects.toThrow();
  const live = structuredClone(input);
  Object.assign(live.snapshot.health, { coverage: "personal" });
  await expect(reply(live, signal)).rejects.toThrow();
  expect(facts).not.toHaveBeenCalled();
  facts.mockRejectedValueOnce(Error("Access lost"));
  await expect(reply(input, signal)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("keeps all text blocks while omitting internal fields and opaque references", async () => {
  const { send, reply } = fixture({
    ...result,
    output: [{ ...message, content: [...message.content, { type: "output_text", text: "Second paragraph." }] }],
  });
  const clean = { ...input, turns: [], message: { text: "Help me plan." } };
  expect(await reply(clean, signal)).toBe("Use the side door.\nSecond paragraph.");
  expect(send.mock.calls[0]![0]).not.toMatch(/After ten|How do I get there|private-/);
});

it("keeps source records separate from proposed changes in the model input", async () => {
  const { reply, send } = fixture();
  await reply(input, signal);
  const request = JSON.parse(send.mock.calls[0]![0]);
  const context = JSON.parse(request.input.at(-1).content[0].text.split("\n")[1]);
  const item = context.inbox[0];
  expect(item.sources).toMatchObject({
    email: { excerpt: "We open at ten." },
    appointment: { title: "Print pickup" },
  });
  expect(item.suggestion).toEqual({
    title: "Check opening hours", reason: "The studio opens later.", nextStep: "Ask for a later pickup.",
    draft: { recipient: "art@example.invalid", body: "Can I collect at eleven?" },
  });
  expect(item.selected).toBe(true);
  expect(item.sources).not.toHaveProperty("draft");
});

it("passes the selected memory suggestion and evidence without review credentials", async () => {
  const { reply, send } = fixture();
  const topic = { id: "memory-opaque", revision: 3 };
  const proposal = { action: "correct" as const, ref: "approval-opaque", subject: "Workshop",
    assertion: { kind: "fact" as const, attribute: "Entrance", value: "Back door" }, links: [] };
  const citation = { subject: "Workshop", revision: 2, learnedAt: now, links: [],
    assertion: { kind: "fact" as const, attribute: "Entrance", value: "Side door" } };
  const advisory = { ...topic, status: "ready" as const, proposal, subject: "Workshop",
    reason: "The front door is closed.", evidence: [citation] };
  await reply({ ...input, snapshot: { ...snapshot, advisories: [advisory] }, message: { topic, text: "Why this change?" } }, signal);
  const body = send.mock.calls[0]![0];
  expect(body).toContain("The front door is closed.");
  expect(body).toContain("Back door");
  expect(body).not.toContain("opaque");
  const content = JSON.parse(body).input.at(-1).content[0].text;
  expect(JSON.parse(content.split("\n")[1]).selectedMemory).toMatchObject({
    subject: "Workshop", evidence: [{ subject: "Workshop", assertion: citation.assertion }],
    proposal: { action: "correct", assertion: proposal.assertion },
  });
});

it("keeps the most recent complete turns within Pi's configured window without changing the transcript", async () => {
  const { reply, send } = fixture();
  const long = Array.from({ length: 10 }, (_, n) => ({ text: "Ask about plan " + n, answer: "plan ".repeat(12000) }));
  long.push({ text: "Which proposal?", answer: "The last one." });
  const withHistory = { ...input, turns: long };
  await reply(withHistory, signal);
  const body = send.mock.calls[0]![0];
  const rows = JSON.parse(body).input;
  expect(body).not.toContain("Ask about plan 0");
  expect(body).toContain("Ask about plan 9");
  expect(body).toContain("Which proposal?");
  expect(body).toContain(question.text);
  expect(rows.length).toBeGreaterThan(3);
  expect(rows.length % 2).toBe(1);
  expect(rows[0].role).toBe("user");
  expect(withHistory.turns).toHaveLength(11);
});

it("accounts for multibyte transcript text and message framing when including earlier turns", async () => {
  const { reply, send } = fixture();
  const earlier = [{ text: "Distant turn", answer: "你好".repeat(9000) }, { text: "Recent turn", answer: "🌱".repeat(5000) }];
  await reply({ ...input, turns: earlier }, signal);
  const request = JSON.parse(send.mock.calls[0]![0]);
  expect(request.input.map((row: { role: string }) => row.role)).toEqual(["user", "assistant", "user"]);
  expect(request.input[0].content[0].text).toBe("Recent turn");
  expect(Buffer.byteLength(JSON.stringify(request)) + request.max_output_tokens).toBeLessThanOrEqual(102400);
  expect(earlier).toHaveLength(2);
});
