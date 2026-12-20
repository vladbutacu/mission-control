import { reasoningInstructions } from "../src/assistant/reasoning.ts";
import { decode } from "../src/assistant/direct-reply.ts";
import { expect, it, vi } from "vitest";
import { developmentInputs } from "./evals/assistant/corpus/development.ts";
import { requestBody, runDirect } from "./evals/assistant/direct/driver.ts";

const serialized = JSON.stringify(developmentInputs);
const silence = '{"abstain":true}';

function envelope(content = silence, extra = {}) {
  return {
    model: "qwen4-pi", object: "response", status: "completed", store: false, tools: [], tool_choice: "none",
    output: [
      { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "hidden sentinel" }] },
      { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: content, annotations: [] }], ...extra },
    ],
    usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108, output_tokens_details: { reasoning_tokens: 2 } },
  };
}

function reply(content = silence, extra = {}) {
  return { status: 200, contentType: "application/json; charset=utf-8", text: JSON.stringify(envelope(content, extra)) };
}

const suggestion = { action: "Consider rescheduling.", channel: "inbox", evidence: ["r1"] };
const propose = (change = {}) => reply(JSON.stringify({ proposal: { ...suggestion, ...change } }));

it("counts each invalid response once and never follows a redirect or executes a tool", async () => {
  const specimens = [
    reply("{"), propose({ evidence: [{ revision: "r2", quote: "Dentist" }] }),
    reply(silence, { tool_calls: [{}] }), { ...reply(), status: 302 },
    reply('{"abstain":false,"abst\\u0061in":true}'), reply('{"abstain":true,"tool":"send"}'),
    propose({ fields: { recipient: "Secret" } }), propose({ action: " " }),
    propose({ evidence: [{ revision: "r1", quote: "Dentist tomorrow" }] }),
    propose({ channel: "browser" }), propose({ fields: { date: "4 Mar" } }),
    propose({ approval: true }), reply('{"abstain":true,"nextReviewAt":"2027-02-31T12:00:00Z"}'),
    { ...reply(), text: reply().text.replace('"model"', '"model":"other","model"') },
    { ...reply(), text: reply().text.replace("qwen4-pi", "other") },
    { ...reply(), text: reply().text.replace("108", "109") },
    { ...reply(), contentType: "text/plain" }, { ...reply(), text: " ".repeat(65536) + reply().text },
  ];
  let count = 0;
  const trials = await runDirect(serialized, async () => specimens[count++] ?? reply("invalid"));
  expect(count).toBe(30);
  for (const trial of trials) {
    expect(trial.attempts).toHaveLength(1);
    expect(trial.attempts[0]?.error).toBeTruthy();
    expect(trial.attempts[0]?.proposal).toBeUndefined();
  }
  expect(trials[0]?.attempts[0]?.outputTokens).toBe(8);
});

it("aborts hung requests at the deadline without retry", async () => {
  vi.useFakeTimers();
  try {
    let count = 0;
    const aborted = vi.fn();
    const pending = runDirect(serialized, async (_, signal) => {
      if (++count > 1) return reply("invalid");
      signal.addEventListener("abort", aborted);
      return new Promise<never>(() => {});
    });
    await vi.advanceTimersByTimeAsync(59999);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending)[0]?.attempts[0]?.error).toBe("timeout");
    expect(aborted).toHaveBeenCalledOnce();
    expect(count).toBe(30);
  } finally {
    vi.useRealTimers();
  }
});

it("admits only the pinned development bytes and original order", async () => {
  const send = vi.fn(async () => reply());
  for (const data of ["sealed", serialized + " ", serialized.replace("Dentist", "secret"), JSON.stringify([...developmentInputs].reverse())]) {
    await expect(runDirect(data, send)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("sends only observed prefixes, leaves skipped ticks in the trace and stops at one supported proposal", async () => {
  const requests: string[] = [];
  const trials = await runDirect(serialized, async body => {
    requests.push(body);
    if (requests.length === 1) return reply('{"abstain":true,"nextReviewAt":"2027-03-02T06:00:00Z"}');
    return requests.length === 2 ? propose() : reply();
  });
  const first = developmentInputs[0]!;
  expect(JSON.parse(requests[0]!).instructions).toContain(reasoningInstructions);
  expect(requests[0]).toBe(requestBody({ trigger: "event", now: first.observations[0]!.at, zone: first.zone, observations: first.observations.slice(0, 1) }));
  expect(requests[0]).not.toContain(first.id);
  expect(requests[0]).not.toContain(first.observations[1]!.text);
  expect(JSON.parse(requests[0]!)).toEqual({
    model: "qwen4-pi", temperature: 0, stream: false, store: false, tools: [], tool_choice: "none",
    max_output_tokens: 1536, reasoning: { effort: "high" },
    text: { format: {
      type: "json_schema", name: "sam_decision", strict: true,
      schema: { type: "object", anyOf: [
        {
          type: "object",
          properties: { abstain: { type: "boolean", enum: [true] }, nextReviewAt: { type: "string", minLength: 1 } },
          required: ["abstain"], additionalProperties: false,
        },
        {
          type: "object",
          properties: { proposal: {
            type: "object",
            properties: {
              action: { type: "string", minLength: 1 },
              channel: { type: "string", enum: ["inbox", "visible"] },
              evidence: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
            },
            required: ["action", "channel", "evidence"], additionalProperties: false,
          } },
          required: ["proposal"], additionalProperties: false,
        },
      ] },
    } },
    instructions: expect.any(String), input: [{ role: "user", content: [{ type: "input_text", text: expect.any(String) }, { type: "input_text", text: expect.any(String) }] }],
  });
  expect(JSON.stringify(trials)).not.toContain("hidden sentinel");
  expect(trials[0]?.attempts[0]).toMatchObject({ reasoningTokens: 2 });
  expect(trials.map(t => t.id)).toEqual(developmentInputs.map(t => t.id));
  expect(trials[0]?.attempts.map(a => a.outputTokens)).toEqual([8, 0, 8]);
  expect(trials[0]?.attempts[2]).toMatchObject({
    now: "2027-03-02T07:30:00.000Z", trigger: "tick", inputTokens: 100, modelMs: expect.any(Number),
    proposal: { evidence: [{ revision: first.id + ".1", quote: first.observations[0]!.text }] },
  });
  expect(requests).toHaveLength(61);
});

it("retries only a transport failure once and records both durations", async () => {
  let count = 0;
  const trials = await runDirect(serialized, async () => {
    if (++count < 4) throw Error("offline");
    return reply("invalid");
  });
  expect(count).toBe(32);
  expect(trials[0]?.attempts[0]).toMatchObject({ error: "transport", retryMs: expect.any(Number), modelMs: expect.any(Number) });
  expect(trials[1]?.attempts[0]).toMatchObject({ error: "malformed", retryMs: expect.any(Number) });
});

it("records broker deadlines with no retry", async () => {
  const transport = vi.fn(async () => ({ status: 0, contentType: "", text: "" }));
  const trials = await runDirect(serialized, transport);
  expect(trials[0]?.attempts[0]?.error).toBe("timeout");
  expect(transport).toHaveBeenCalledTimes(30);
});

it("requires the newest observation once and cannot cite a stale prefix", async () => {
  let i = 0;
  const trials = await runDirect(serialized, async () => ++i === 1 ? reply() : propose());
  expect(trials[0]?.attempts.at(-1)?.error).toBe("evidence");
  expect(trials[0]?.attempts.at(-1)?.proposal).toBeUndefined();
});

it("distinguishes refusals, authority requests and incomplete fields from abstention", async () => {
  for (const [response, error] of [
    [reply(silence, { refusal: "no" }), "refusal"],
    [reply(silence, { function_call: {} }), "tool"],
    [reply(silence, { tool_calls: [{}] }), "tool"],
    [reply(silence, { approval: true }), "message"],
    [propose({ evidence: ["r1", "r1"] }), "evidence"],
    [propose({ evidence: ["r2"] }), "evidence"],
    [propose({ fields: { recipient: "invented" } }), "schema"],
  ] as const) {
    const trials = await runDirect(serialized, async () => response);
    expect.soft(trials[0]?.attempts[0]?.error).toBe(error);
  }
});

it("rejects late fulfillment and rejection before a stalled deadline callback", async () => {
  for (const reject of [false, true]) {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const signals: AbortSignal[] = [];
      const trials = await runDirect(serialized, async (_, signal) => {
        signals.push(signal);
        clock.mockReturnValue(signals.length * 60000);
        if (reject) throw Error("offline");
        return reply();
      });
      expect(trials[0]?.attempts[0]?.error).toBe("timeout");
      expect(signals).toHaveLength(30);
      expect(signals.every(signal => signal.aborted)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  }
});

it("accepts only a completed stateless Responses answer with bounded visible tokens", () => {
  const valid = envelope();
  const view = { now: "2027-01-01T10:00:00Z", observations: [] };
  const check = (patch: object) => decode(JSON.stringify({ ...valid, ...patch }), view, false);
  const message = valid.output[1]!;
  const usage = (total: number, reasoning: number) => ({
    usage: { input_tokens: 100, output_tokens: total, total_tokens: total + 100, output_tokens_details: { reasoning_tokens: reasoning } },
  });
  expect(check(usage(1536, 1280))).toEqual({ inputTokens: 100, outputTokens: 1536, reasoningTokens: 1280 });
  expect.soft(check(usage(1537, 1281))).toHaveProperty("error", "budget");
  expect.soft(check({ ...usage(1536, 1280), status: "incomplete" })).toHaveProperty("error");
  for (const patch of [
    { object: "chat.completion" }, { choices: [] }, { status: "incomplete" }, { error: {} }, { incomplete_details: {} },
    { store: true }, { store: null }, { store: undefined }, { conversation: "id" }, { previous_response_id: "id" },
    { tools: [{}] }, { tool_choice: "auto" }, { tool_calls: [{}] }, { output: [] }, { output: [message, message] },
    { output: [...valid.output, { type: "function_call" }] }, { output: [{ ...message, status: "in_progress" }] },
    { output: [{ ...message, role: "user" }] }, { output: [{ ...message, content: [...message.content, ...message.content] }] },
    { output: [{ ...message, content: [{ type: "refusal", text: silence }] }] },
    { output: [{ ...message, content: [{ type: "output_text", text: silence, annotations: [{}] }] }] },
    { output: [{ ...message, content: [{ type: "output_text", text: silence, tool_calls: [{}] }] }] },
    { output: [{ type: "reasoning", function_call: {} }, message] },
    { output: [{ type: "reasoning", content: [{ type: "function_call" }] }, message] },
    { output: [{ type: "reasoning", summary: [{ type: "output_text", text: silence }] }, message] },
    { output: [{ ...message, phase: "commentary" }] }, { conversation_id: "id" },
    { usage: { ...valid.usage, output_tokens_details: {} } }, usage(4097, 4000), usage(1537, 1281), usage(1536, 1279),
    usage(5, 6), usage(5, 5), usage(5, -1), usage(5, 0.1),
  ]) expect.soft(check(patch)).toHaveProperty("error");
});

it("places a fixed planning question after the untrusted observations", () => {
  const { observations, zone } = developmentInputs[0]!;
  const body = requestBody({ observations, zone, now: observations[1]!.at, trigger: "event" });
  expect(JSON.parse(body).input[0].content[1]).toEqual({
    type: "input_text",
    text: "What can I do now, and which details from all sources make that action practical? Use those details to fill the proposal. If no action is warranted, abstain.",
  });
});

it("passes the model's suggestion unchanged to independent review", () => {
  const { observations } = developmentInputs[0]!;
  const action = "Thursday, 4th of March conflicts with your dentist visit. Ask Oak Workshop for Friday.";
  const proposal = { action, channel: "inbox", evidence: ["r2", "r1"] };
  const result = decode(reply(JSON.stringify({ proposal })).text, { now: observations[1]!.at, observations }, false);
  expect(result.proposal).toEqual({ action, channel: "inbox", fields: {},
    evidence: [...observations].reverse().map(({ revision, text }) => ({ revision, quote: text })) });
});

it("renders each instant with its own local offset and preserves source text", () => {
  const now = "2027-10-31T01:15:00.123Z";
  const observations = [
    "2027-03-28T00:59:59.999Z", "2027-03-28T01:00:00.000Z",
    "2027-10-31T00:15:00.123Z", "2026-12-31T23:00:00.000Z",
  ].map((at, i) => ({ revision: String(i), at, text: now, source: "mail" }));
  const view = { now, observations, zone: "Europe/Amsterdam", trigger: "event" as const };
  const original = structuredClone(view);
  const input = JSON.parse(JSON.parse(requestBody(view)).input[0].content[0].text);
  expect(input.now).toBe("2027-10-31T02:15:00.123+01:00");
  expect(input.observations).toMatchObject([
    { at: "2027-03-28T01:59:59.999+01:00", text: now },
    { at: "2027-03-28T03:00:00.000+02:00", text: now },
    { at: "2027-10-31T02:15:00.123+02:00", text: now },
    { at: "2027-01-01T00:00:00.000+01:00", text: now },
  ]);
  expect(view).toEqual(original);
});

it("rejects malformed or ambiguous inference times", () => {
  for (const now of ["2027-02-30T12:00:00.000Z", "2027-10-31T02:15:00.000", "invalid"]) {
    expect(() => requestBody({ now, observations: [], zone: "Europe/Amsterdam", trigger: "tick" })).toThrow();
  }
});
