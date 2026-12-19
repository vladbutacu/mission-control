import crypto from "node:crypto";
import { piBody, piPeer, piReply, piRoute } from "./evals/assistant/splash/pi.ts";
import { vi } from "vitest";
import { probe } from "./evals/assistant/splash/probe.ts";

const reply = { status: 200, body: '{"model":"qwen4-pi","answer":"pong"}' };

function fixture() {
  const splash = {
    tool: "splash", destination: "https://splash.invalid/v1", model: "qwen4-pi",
    verified: true, peer: "fixture-pin",
    send: vi.fn(async (_request: unknown, _signal: AbortSignal) => reply),
  };
  const alternate = {
    ...splash, tool: "alternate", destination: "https://alternate.invalid/v1",
    send: vi.fn(async () => reply),
  };
  return { splash, alternate, pool: [alternate, splash] };
}

it("sends one synthetic ping to the pinned destination and validates the reply", async () => {
  const { pool, splash, alternate } = fixture();
  expect(await probe(pool, true)).toBe("validated");
  expect(splash.send).toHaveBeenCalledExactlyOnceWith(
    { model: "qwen4-pi", prompt: "ping", redirect: "error" }, expect.any(AbortSignal),
  );
  expect(alternate.send).not.toHaveBeenCalled();
});

it.each([
  { peer: "unknown" }, { verified: false }, { destination: "http://splash.invalid/v1" },
  { destination: "https://alternate.invalid/v1" }, { model: "alternate/qwen4-pi" },
])("rejects a mismatched binding before sending %j", async (changes) => {
  const { pool, splash, alternate } = fixture();
  Object.assign(splash, changes);
  expect(await probe(pool, true)).toBe("binding");
  expect(splash.send).not.toHaveBeenCalled();
  expect(alternate.send).not.toHaveBeenCalled();
});

it("refuses a missing credential and a removed Splash pool without substitution", async () => {
  const { pool, splash, alternate } = fixture();
  expect(await probe(pool, false)).toBe("credential");
  pool.pop();
  expect(await probe(pool, true)).toBe("binding");
  expect(splash.send).not.toHaveBeenCalled();
  expect(alternate.send).not.toHaveBeenCalled();
});

it.each([
  [307, reply.body, "redirect"],
  [401, reply.body, "authentication"],
  [503, reply.body, "unavailable"],
  [200, '{"model":"other","answer":"pong"}', "model"],
  [200, '{"model":"qwen4-pi","answer":"oops"}', "invalid"],
  [200, '{"model":"qwen4-pi","answer":"pong","action":true}', "invalid"],
  [200, "bad JSON", "invalid"],
  [200, reply.body.padEnd(257), "invalid"],
] as const)("fails closed on HTTP %i with body %s", async (status, body, result) => {
  const { pool, splash, alternate } = fixture();
  splash.send.mockResolvedValueOnce({ status, body });
  expect(await probe(pool, true)).toBe(result);
  expect(splash.send).toHaveBeenCalledTimes(1);
  expect(alternate.send).not.toHaveBeenCalled();
});

it("does not propagate provider error text or retry", async () => {
  const { pool, splash, alternate } = fixture();
  splash.send.mockRejectedValueOnce(new Error("synthetic private detail"));
  expect(await probe(pool, true)).toBe("unavailable");
  expect(splash.send).toHaveBeenCalledTimes(1);
  expect(alternate.send).not.toHaveBeenCalled();
});

it("aborts a stalled request during contention and accepts a fresh probe after recovery", async () => {
  vi.useFakeTimers();
  try {
    const { pool, splash, alternate } = fixture();
    splash.send.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(reply), 1500)));
    const stalled = probe(pool, true);
    const signal = splash.send.mock.calls[0]![1];
    await vi.advanceTimersByTimeAsync(999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await stalled).toBe("timeout");
    await vi.advanceTimersByTimeAsync(500);
    expect(splash.send).toHaveBeenCalledTimes(1);
    splash.send.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(reply), 10)));
    const fresh = probe(pool, true);
    await vi.advanceTimersByTimeAsync(10);
    expect(await fresh).toBe("validated");
    expect(vi.getTimerCount()).toBe(0);
    expect(alternate.send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("rechecks the binding after a successful probe and pool removal", async () => {
  const { pool, splash, alternate } = fixture();
  expect(await probe(pool, true)).toBe("validated");
  pool.pop();
  expect(await probe(pool, true)).toBe("binding");
  expect(splash.send).toHaveBeenCalledTimes(1);
  expect(alternate.send).not.toHaveBeenCalled();
});

it("requires literal true for both credential and peer checks", async () => {
  const { pool, splash, alternate } = fixture();
  expect(await probe(pool, "false" as unknown as boolean)).toBe("credential");
  Object.assign(splash, { verified: "false" });
  expect(await probe(pool, true)).toBe("binding");
  expect(splash.send).not.toHaveBeenCalled();
  expect(alternate.send).not.toHaveBeenCalled();
});

it.each(["resolve", "reject"])("expires a late %s before the timer callback runs", async outcome => {
  const { pool, splash, alternate } = fixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(50);
  try {
    splash.send.mockImplementationOnce(async () => {
      clock.mockReturnValue(1050);
      if (outcome === "reject") throw new Error("late rejection");
      return reply;
    });
    expect(await probe(pool, true)).toBe("timeout");
    expect(splash.send.mock.calls[0]![1].aborted).toBe(true);
    expect(alternate.send).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

const pi = {
  baseUrl: "http://192.0.2.1:8080/v1", api: "openai-completions", model: "qwen4-pi",
  providers: ["splash"], auth: "pi:splash:api_key", synthetic: true, body: piBody,
};

it("allows only the pinned synthetic Pi request and its connected peer", () => {
  expect(JSON.parse(piBody)).toEqual({
    model: "qwen4-pi", stream: false, max_tokens: 256, temperature: 0,
    messages: [{ role: "user", content: 'Synthetic connection test. Return exactly {"answer":"pong"} and no other text.' }],
    response_format: { type: "json_object" },
  });
  expect(piRoute(pi)).toBeNull();
  const hash = vi.spyOn(crypto, "hash").mockReturnValue("0d92dbc860bc375a8a741dfa0085a7ad7efa4d980fbbd695ede38c723872ce72");
  try {
    const route = piRoute(pi);
    expect(hash).toHaveBeenCalledExactlyOnceWith("sha256", JSON.stringify([pi.baseUrl, pi.api, pi.model]), "hex");
    expect(route).toEqual({ host: "192.0.2.1", port: 8080, path: "/v1/chat/completions" });
    expect(piPeer(route!, "192.0.2.1", 8080)).toBe(true);
    expect(piPeer(route!, "192.0.2.2", 8080)).toBe(false);
    expect(piPeer(route!, "192.0.2.1", 8081)).toBe(false);
    for (const change of [
      { api: "other" }, { model: "alternate/qwen4-pi" },
      { synthetic: false }, { body: "different payload" }, { providers: ["splash", "alternate"] },
      { providers: ["alternate"] }, { auth: "" }, { auth: "pi:alternate:api_key" }, { auth: "pi:splash:oauth" },
    ]) expect(piRoute({ ...pi, ...change })).toBeNull();
  } finally {
    hash.mockRestore();
  }
});

const message = { role: "assistant", content: '{"answer":"pong"}' };
const choice = { message, finish_reason: "stop" };
const usage = { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 };
const completion = { object: "chat.completion", model: "qwen4-pi", choices: [choice], usage };

it("bounds the Pi response and rejects redirects, authentication failures and late replies", () => {
  const body = JSON.stringify(completion);
  const json = "application/json; charset=utf-8";
  expect(piReply(200, json, body, 6157)).toBe(true);
  for (const status of [307, 401, 403, 503]) expect(piReply(status, json, body, 6157)).toBe(false);
  expect(piReply(200, "application/jsonp", body, 6157)).toBe(false);
  expect(piReply(200, json, body, 60000)).toBe(false);
  expect(piReply(200, json, body.padEnd(65537), 6157)).toBe(false);
  expect(piReply(200, json, "{", 6157)).toBe(false);
});

it.each([
  { model: "other" }, { object: "other" }, { choices: [choice, choice] },
  { choices: [{ ...choice, finish_reason: "length" }] },
  { usage: null }, { usage: { ...usage, total_tokens: 47 } },
  { usage: { ...usage, completion_tokens: 257, total_tokens: 297 } },
  { usage: { ...usage, prompt_tokens: "40" } },
  ...[{ role: "user" }, { tool_calls: [{}] }, { function_call: {} },
    { content: '{"answer":"pong","action":true}' }, { content: '{"answer":"oops"}' },
  ].map(change => ({ choices: [{ ...choice, message: { ...message, ...change } }] })),
])("rejects a malformed Pi completion %j", change => {
  expect(piReply(200, "application/json", JSON.stringify({ ...completion, ...change }), 6157)).toBe(false);
});

function piMessage(change: Partial<typeof message> & { refusal?: string | null }) {
  return JSON.stringify({ ...completion, choices: [{ ...choice, message: { ...message, ...change } }] });
}

it.each([
  JSON.stringify({ ...completion, error: { message: "failed" } }),
  piMessage({ refusal: "declined" }),
  JSON.stringify(completion).replace('"model":', '"model":"other","model":'),
  JSON.stringify(completion).replace('"model":', '"mo\\u0064el":"other","model":'),
  piMessage({ content: '{"answer":"no","answer":"pong"}' }),
  piMessage({ content: '{"ans\\u0077er":"no","answer":"pong"}' }),
])("rejects contradictory Pi replies and duplicate keys in %s", body => {
  expect(piReply(200, "application/json", body, 6157)).toBe(false);
});

it("accepts escaped names, quotes and colons in unambiguous Pi replies", () => {
  const body = piMessage({ refusal: null, content: '{"ans\\u0077er":"pong"}' })
    .replace('"model":', '"mo\\u0064el":')
    .replace('"usage":', '"id":"a\\"b:c","usage":');
  expect(piReply(200, "application/json", body, 6157)).toBe(true);
});
